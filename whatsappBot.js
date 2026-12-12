import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import qrcodeTerminal from 'qrcode-terminal';
import QRCode from 'qrcode';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  isJidBroadcast,
  isJidGroup,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';

import {
  addCollectedDocument,
  createCrmOrder,
  getOrCreateSession,
  isUtrUsed,
  logMessage,
  resetSession,
  updateSession
} from './db.js';
import {
  getServiceById,
  getServicesList,
  processTextEnquiry,
  verifyPaymentScreenshot,
  verifyUploadedDocument
} from './geminiService.js';
import { ensurePaymentQr } from './scripts/generate-qr.js';

const AUTH_DIR = path.resolve(process.env.AUTH_DIR || './auth_info');
const UPLOADS_DIR = path.resolve(process.env.UPLOADS_DIR || './uploads');
const MAX_MEDIA_BYTES = 20 * 1024 * 1024; // 20 MB limit

const logger = pino({ level: process.env.LOG_LEVEL || 'silent' });

let activeSock = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let pairingRequested = false;

const botState = {
  status: 'disconnected', // 'connecting' | 'qr_ready' | 'connected' | 'disconnected' | 'logged_out'
  connectedPhone: null,
  qrDataUrl: null,
  pairingCode: null,
  lastError: null,
  updatedAt: new Date().toISOString()
};

// Per-customer sequential queue so rapid multi-photo uploads do not race on session JSON
const customerQueues = new Map();

function enqueueForCustomer(phone, taskFn) {
  const previous = customerQueues.get(phone) || Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(taskFn)
    .finally(() => {
      if (customerQueues.get(phone) === next) {
        customerQueues.delete(phone);
      }
    });
  customerQueues.set(phone, next);
  return next;
}

export function getWhatsAppStatus() {
  return { ...botState };
}

function setBotState(patch) {
  Object.assign(botState, patch, { updatedAt: new Date().toISOString() });
}

function sanitizePhone(jidOrPhone) {
  if (!jidOrPhone) return '';
  return String(jidOrPhone).split('@')[0].split(':')[0].replace(/\D/g, '');
}

function sanitizeFileToken(str, fallback = 'doc') {
  const cleaned = String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return cleaned || fallback;
}

function getExtensionFromMime(mimeType, originalName = '') {
  const extFromName = path.extname(originalName || '').toLowerCase();
  if (extFromName && /^\.[a-z0-9]{2,5}$/.test(extFromName)) {
    return extFromName;
  }
  const map = {
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'application/pdf': '.pdf'
  };
  return map[mimeType] || '.bin';
}

/**
 * Unwraps Baileys message containers (ephemeral, viewOnce, documentWithCaption, etc.).
 */
function unwrapMessageContent(rawMsg) {
  let msg = rawMsg;
  for (let i = 0; i < 5 && msg; i++) {
    if (msg.ephemeralMessage?.message) {
      msg = msg.ephemeralMessage.message;
    } else if (msg.viewOnceMessage?.message) {
      msg = msg.viewOnceMessage.message;
    } else if (msg.viewOnceMessageV2?.message) {
      msg = msg.viewOnceMessageV2.message;
    } else if (msg.viewOnceMessageV2Extension?.message) {
      msg = msg.viewOnceMessageV2Extension.message;
    } else if (msg.documentWithCaptionMessage?.message) {
      msg = msg.documentWithCaptionMessage.message;
    } else {
      break;
    }
  }
  return msg;
}

function extractTextFromMessage(msg) {
  if (!msg) return '';
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.buttonsResponseMessage?.selectedDisplayText ||
    msg.listResponseMessage?.title ||
    msg.templateButtonReplyMessage?.selectedDisplayText ||
    ''
  ).trim();
}

function getRemainingDocs(session) {
  const required = session.required_docs || [];
  const collected = session.collected_docs || [];
  return required.filter((reqDoc) => !collected.some((c) => c.doc_key === reqDoc.key));
}

function formatChecklistMessage(service, remainingDocs, lang = 'mr', isInitial = false) {
  const isEn = lang === 'en';
  const docLines = (isInitial ? service.required_docs : remainingDocs)
    .map((d, idx) => `${idx + 1}. ${isEn ? d.label : d.label_mr}`)
    .join('\n');

  if (isEn) {
    return (
      `✅ *${service.name}* selected!\n` +
      `💰 *Service Fee:* ₹${service.fee}\n` +
      `⏱️ *Est. Time:* ${service.processing_time}\n\n` +
      `📄 *${isInitial ? 'Required Documents' : 'Remaining Documents'}:*\n${docLines}\n\n` +
      `Please send clear photos or PDFs of the above documents one by one here.`
    );
  }

  return (
    `✅ *${service.name_mr}* सेवा निवडली आहे!\n` +
    `💰 *सेवा शुल्क:* ₹${service.fee}\n` +
    `⏱️ *अंदाजे कालावधी:* ${service.processing_time}\n\n` +
    `📄 *${isInitial ? 'आवश्यक कागदपत्रे' : 'उर्वरित कागदपत्रे'}:*\n${docLines}\n\n` +
    `कृपया वरील कागदपत्रांचे स्पष्ट फोटो किंवा PDF एक-एक करून येथे पाठवा.`
  );
}

function mergeExtractedData(existing = {}, incoming = {}, docKey) {
  const merged = {
    full_name: existing.full_name || incoming.full_name || null,
    id_number: existing.id_number || incoming.id_number || null,
    dob: existing.dob || incoming.dob || null,
    address: existing.address || incoming.address || null,
    by_doc: { ...(existing.by_doc || {}) }
  };
  if (docKey) {
    merged.by_doc[docKey] = incoming;
  }
  return merged;
}

async function safeSendText(sock, jid, text, phoneForLog = null) {
  try {
    await sock.sendMessage(jid, { text });
    if (phoneForLog) {
      logMessage(phoneForLog, 'out', 'text', text);
    }
  } catch (err) {
    console.error(`[WA] Failed sending text to ${jid}:`, err.message);
  }
}

async function sendPaymentQrPrompt(sock, jid, session) {
  const qrPath = await ensurePaymentQr();
  const isEn = session.preferred_lang === 'en';
  const upiId = process.env.UPI_ID || 'abhimexmultiservices@upi';

  const caption = isEn
    ? `🎉 *All required documents verified!*\n\n` +
      `📋 *Service:* ${session.service_name}\n` +
      `💰 *Total Fee:* ₹${session.service_fee}\n` +
      `📲 *UPI ID:* ${upiId}\n\n` +
      `Please scan this QR code via GPay / PhonePe / Paytm and pay *₹${session.service_fee}*.\n` +
      `After payment, *send the payment screenshot* here (showing the 12-digit UTR / UPI Ref No).`
    : `🎉 *तुमची सर्व आवश्यक कागदपत्रे यशस्वीरित्या तपासली आहेत!*\n\n` +
      `📋 *सेवा:* ${session.service_name}\n` +
      `💰 *एकूण शुल्क:* ₹${session.service_fee}\n` +
      `📲 *UPI ID:* ${upiId}\n\n` +
      `कृपया हा QR कोड GPay / PhonePe / Paytm द्वारे स्कॅन करून *₹${session.service_fee}* भरा.\n` +
      `पेमेंट झाल्यावर *पेमेंटचा स्क्रीनशॉट* (१२-अंकी UTR / UPI Ref No दिसणारा) येथे पाठवा.`;

  try {
    const imageBuffer = fs.readFileSync(qrPath);
    await sock.sendMessage(jid, { image: imageBuffer, caption });
    logMessage(session.phone, 'out', 'image', `[PAYMENT_QR] ${caption}`);
  } catch (err) {
    console.error('[WA] Failed sending payment QR image, falling back to text:', err.message);
    await safeSendText(sock, jid, caption, session.phone);
  }
}

async function notifyOwner(sock, order) {
  const ownerPhone = sanitizePhone(process.env.OWNER_PHONE || '918605192561');
  if (!ownerPhone) return;

  const ownerJid = `${ownerPhone}@s.whatsapp.net`;
  const extracted = order.extracted_data || {};

  const alertText =
    `🔔 *NEW CONFIRMED ORDER - Abhimex Multiservices*\n\n` +
    `🆔 *Order ID:* ${order.order_id}\n` +
    `👤 *Customer:* ${order.customer_name}\n` +
    `📞 *Phone:* +${order.phone}\n` +
    `📄 *Service:* ${order.service_name}\n` +
    `💰 *Paid Amount:* ₹${order.amount}\n` +
    `🔢 *UTR Number:* ${order.utr_number} (${order.payment_app || 'UPI'})\n` +
    `📁 *Docs Folder:* ${order.docs_folder_path}\n` +
    `📌 *Status:* ${order.status}\n\n` +
    `*Extracted Details:*\n` +
    `• Name: ${extracted.full_name || 'N/A'}\n` +
    `• ID No: ${extracted.id_number || 'N/A'}\n` +
    `• DOB: ${extracted.dob || 'N/A'}\n` +
    `• Address: ${extracted.address || 'N/A'}`;

  await safeSendText(sock, ownerJid, alertText, ownerPhone);
}

function buildApiErrorReply(err, lang = 'mr') {
  const isMissingKey = err?.code === 'MISSING_API_KEY';
  if (lang === 'en') {
    return isMissingKey
      ? '⚠️ AI system is currently being configured by the admin. Please try again shortly or call Abhimex Multiservices, Dhayari, Pune.'
      : '⚠️ Our AI verification server is temporarily busy. Please try sending your message again in 1 minute.';
  }
  return isMissingKey
    ? '⚠️ प्रणाली सध्या सुरू केली जात आहे. कृपया थोड्या वेळाने पुन्हा प्रयत्न करा किंवा अभिमेक्स मल्टीसर्व्हिसेस, धायरी येथे संपर्क साधा.'
    : '⚠️ सर्व्हर सध्या व्यस्त आहे. कृपया १ मिनिटाने पुन्हा मेसेज किंवा फोटो पाठवा.';
}

async function handleTextMessage(sock, jid, phone, text, pushName) {
  let session = getOrCreateSession(phone, pushName);
  logMessage(phone, 'in', 'text', text);
  updateSession(phone, { last_message: text });

  try {
    const aiResult = await processTextEnquiry({ message: text, session });
    const lang = aiResult.detected_language || session.preferred_lang || 'mr';

    const patch = { preferred_lang: lang };
    if (aiResult.customer_name_if_mentioned) {
      patch.customer_name = aiResult.customer_name_if_mentioned;
    }
    session = updateSession(phone, patch);

    if (aiResult.intent === 'RESET_SESSION') {
      session = resetSession(phone);
      const resetMsg =
        lang === 'en'
          ? '🔄 Your current session has been reset. Tell me which service you need (e.g., Income Certificate, Domicile, PAN Card, Aadhaar Update, Driving Licence, or Rent Agreement).'
          : '🔄 तुमची सध्याची प्रक्रिया रीसेट केली आहे. तुम्हाला कोणती सेवा हवी आहे ते सांगा (उदा. उत्पन्नाचा दाखला, रहिवासी दाखला, पॅन कार्ड, आधार अपडेट, ड्रायव्हिंग लायसन्स किंवा भाडे करार).';
      await safeSendText(sock, jid, resetMsg, phone);
      return;
    }

    if (aiResult.intent === 'SELECT_SERVICE' && aiResult.selected_service_id) {
      const service = getServiceById(aiResult.selected_service_id);
      if (service) {
        session = updateSession(phone, {
          state: 'SERVICE_SELECTED',
          service_id: service.id,
          service_name: service.name,
          service_fee: service.fee,
          required_docs: service.required_docs,
          collected_docs: [],
          extracted_data: {}
        });

        const checklistMsg = formatChecklistMessage(service, service.required_docs, lang, true);
        await safeSendText(sock, jid, checklistMsg, phone);
        return;
      }
    }

    if (aiResult.intent === 'STATUS_CHECK' && session.service_id) {
      if (session.state === 'AWAITING_PAYMENT') {
        await sendPaymentQrPrompt(sock, jid, session);
        return;
      }
      const service = getServiceById(session.service_id);
      const remainingDocs = getRemainingDocs(session);
      if (service && remainingDocs.length > 0) {
        await safeSendText(sock, jid, formatChecklistMessage(service, remainingDocs, lang, false), phone);
        return;
      }
    }

    await safeSendText(sock, jid, aiResult.reply_message, phone);
  } catch (err) {
    console.error(`[AI] Text processing error for ${phone}:`, err.message);
    await safeSendText(sock, jid, buildApiErrorReply(err, session.preferred_lang), phone);
  }
}

async function handleMediaMessage(sock, jid, phone, rawEnvelope, unwrapped, pushName) {
  let session = getOrCreateSession(phone, pushName);

  const isImage = Boolean(unwrapped.imageMessage);
  const isDoc = Boolean(unwrapped.documentMessage);
  const mimeType = isImage
    ? unwrapped.imageMessage.mimetype || 'image/jpeg'
    : unwrapped.documentMessage?.mimetype || '';
  const originalName = isDoc ? unwrapped.documentMessage.fileName || 'document.pdf' : '';
  const caption = isImage
    ? unwrapped.imageMessage.caption || ''
    : unwrapped.documentMessage?.caption || '';
  const fileLength = Number(
    (isImage ? unwrapped.imageMessage.fileLength : unwrapped.documentMessage?.fileLength) || 0
  );

  const lang = session.preferred_lang || 'mr';

  // Reject non-PDF documents (e.g. docx, zip, exe) and non-image/non-pdf media cleanly
  const isSupportedImage = isImage && mimeType.startsWith('image/');
  const isSupportedPdf =
    isDoc && (mimeType === 'application/pdf' || originalName.toLowerCase().endsWith('.pdf'));

  if (!isSupportedImage && !isSupportedPdf) {
    logMessage(phone, 'in', 'media_unsupported', `mime=${mimeType}`);
    const msg =
      lang === 'en'
        ? '⚠️ Please send only a clear *Photo (JPG/PNG)* or *PDF file* of your document or payment screenshot.'
        : '⚠️ कृपया फक्त स्पष्ट *फोटो (JPG/PNG)* किंवा *PDF फाईल* पाठवा.';
    await safeSendText(sock, jid, msg, phone);
    return;
  }

  if (fileLength > MAX_MEDIA_BYTES) {
    const msg =
      lang === 'en'
        ? '⚠️ File is too large (max 20 MB). Please compress or send a clear photo under 20 MB.'
        : '⚠️ फाईल खूप मोठी आहे (२० MB पेक्षा कमी असावी). कृपया स्पष्ट फोटो किंवा लहान PDF पाठवा.';
    await safeSendText(sock, jid, msg, phone);
    return;
  }

  if (session.state === 'IDLE' || !session.service_id) {
    logMessage(phone, 'in', isSupportedPdf ? 'document' : 'image', `[IDLE_MEDIA] ${originalName || 'photo'}`);
    const services = getServicesList();
    const listText = services
      .map((s, i) => `${i + 1}. *${lang === 'en' ? s.name : s.name_mr}* — ₹${s.fee}`)
      .join('\n');
    const msg =
      lang === 'en'
        ? `🙏 Welcome to *Abhimex Multiservices* (Dhayari, Pune)!\nBefore sending documents, please tell me which service you want:\n\n${listText}`
        : `🙏 *अभिमेक्स मल्टीसर्व्हिसेस* (धायरी, पुणे) मध्ये आपले स्वागत आहे!\nकागदपत्रे पाठवण्यापूर्वी कृपया तुम्हाला कोणती सेवा हवी आहे ते सांगा:\n\n${listText}`;
    await safeSendText(sock, jid, msg, phone);
    return;
  }

  // Download media safely
  let buffer;
  try {
    buffer = await downloadMediaMessage(
      rawEnvelope,
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    );
  } catch (err) {
    console.error(`[WA] Media download error for ${phone}:`, err.message);
    const msg =
      lang === 'en'
        ? '⚠️ Could not download that file from WhatsApp. Please resend the photo or PDF.'
        : '⚠️ फाईल डाउनलोड करताना तांत्रिक अडचण आली. कृपया पुन्हा फोटो किंवा PDF पाठवा.';
    await safeSendText(sock, jid, msg, phone);
    return;
  }

  if (!buffer || buffer.length === 0) {
    const msg =
      lang === 'en'
        ? '⚠️ Received an empty file. Please resend a clear photo or PDF.'
        : '⚠️ रिकामी फाईल प्राप्त झाली. कृपया स्पष्ट फोटो किंवा PDF पुन्हा पाठवा.';
    await safeSendText(sock, jid, msg, phone);
    return;
  }

  const customerUploadDir = path.join(UPLOADS_DIR, phone);
  fs.mkdirSync(customerUploadDir, { recursive: true });

  const normalizedMime = isSupportedPdf ? 'application/pdf' : mimeType;
  const ext = getExtensionFromMime(normalizedMime, originalName);
  const timestamp = Date.now();
  const initialBase = originalName
    ? sanitizeFileToken(path.basename(originalName, path.extname(originalName)), 'document')
    : session.state === 'AWAITING_PAYMENT'
      ? 'payment_receipt'
      : 'upload';
  let fileName = `${timestamp}_${initialBase}${ext}`;
  let filePath = path.join(customerUploadDir, fileName);
  fs.writeFileSync(filePath, buffer);

  logMessage(phone, 'in', isSupportedPdf ? 'document' : 'image', filePath);

  // Branch 1: Payment Screenshot Verification
  if (session.state === 'AWAITING_PAYMENT') {
    try {
      const paymentResult = await verifyPaymentScreenshot({
        filePath,
        mimeType: normalizedMime,
        expectedAmount: session.service_fee,
        session
      });

      const cleanUtr = paymentResult.utr_number
        ? String(paymentResult.utr_number).replace(/\D/g, '')
        : '';

      if (!paymentResult.is_valid_upi_receipt || paymentResult.payment_status !== 'SUCCESS') {
        await safeSendText(sock, jid, paymentResult.reply_message, phone);
        return;
      }

      if (!paymentResult.amount_matches || Number(paymentResult.paid_amount || 0) < session.service_fee) {
        const mismatchMsg =
          lang === 'en'
            ? `⚠️ Payment amount mismatch. Expected *₹${session.service_fee}*, but receipt shows *₹${paymentResult.paid_amount ?? 'unknown'}*. Please pay the full fee and send a valid screenshot.`
            : `⚠️ पेमेंटची रक्कम जुळत नाही. *₹${session.service_fee}* अपेक्षित आहेत, पण पावतीवर *₹${paymentResult.paid_amount ?? 'अस्पष्ट'}* दिसत आहेत. कृपया पूर्ण रक्कम भरून स्क्रीनशॉट पाठवा.`;
        await safeSendText(sock, jid, mismatchMsg, phone);
        return;
      }

      if (cleanUtr.length !== 12) {
        const utrMissingMsg =
          lang === 'en'
            ? '⚠️ Payment screenshot is missing a clear 12-digit *UTR / UPI Ref Number*. Please open transaction details in your UPI app and send a screenshot showing the 12-digit UTR.'
            : '⚠️ स्क्रीनशॉटमध्ये १२-अंकी *UTR / UPI Ref Number* स्पष्ट दिसत नाही. कृपया पेमेंट डिटेल्स उघडून १२-अंकी UTR नंबर दिसणारा स्क्रीनशॉट पाठवा.';
        await safeSendText(sock, jid, utrMissingMsg, phone);
        return;
      }

      const duplicate = isUtrUsed(cleanUtr);
      if (duplicate) {
        const dupMsg =
          lang === 'en'
            ? `🚫 This UTR number (*${cleanUtr}*) has already been used for order *${duplicate.order_id}*. Duplicate receipts are not accepted. Please send a fresh payment receipt.`
            : `🚫 हा UTR नंबर (*${cleanUtr}*) आधीच ऑर्डर *${duplicate.order_id}* साठी वापरलेला आहे. कृपया नवीन पेमेंट करून त्याचा स्क्रीनशॉट पाठवा.`;
        await safeSendText(sock, jid, dupMsg, phone);
        return;
      }

      // Rename receipt file clearly with UTR
      const paymentFileName = `${timestamp}_payment_utr_${cleanUtr}${ext}`;
      const renamedPaymentPath = path.join(customerUploadDir, paymentFileName);
      fs.renameSync(filePath, renamedPaymentPath);
      fileName = paymentFileName;
      filePath = renamedPaymentPath;

      const customerName =
        session.extracted_data?.full_name || session.customer_name || pushName || `Customer ${phone}`;

      const order = createCrmOrder({
        customer_name: customerName,
        phone,
        service_id: session.service_id,
        service_name: session.service_name,
        amount: session.service_fee,
        utr_number: cleanUtr,
        payment_app: paymentResult.payment_app || 'UPI',
        extracted_data: session.extracted_data || {},
        docs_folder_path: customerUploadDir
      });

      await notifyOwner(sock, order);

      const receiptMsg =
        lang === 'en'
          ? `✅ *Payment Verified & Order Confirmed!*\n\n` +
            `🆔 *Order ID:* ${order.order_id}\n` +
            `👤 *Name:* ${order.customer_name}\n` +
            `📄 *Service:* ${order.service_name}\n` +
            `💰 *Amount Paid:* ₹${order.amount}\n` +
            `🔢 *UTR Number:* ${order.utr_number} (${order.payment_app})\n` +
            `📌 *Status:* ${order.status}\n\n` +
            `Our team at *Abhimex Multiservices (Dhayari, Pune)* has received your documents and will begin processing immediately.\n` +
            `Your session is now closed — message anytime to apply for another service! 🙏`
          : `✅ *पेमेंट यशस्वीरित्या तपासले आणि ऑर्डर कन्फर्म झाली आहे!*\n\n` +
            `🆔 *ऑर्डर आयडी:* ${order.order_id}\n` +
            `👤 *नाव:* ${order.customer_name}\n` +
            `📄 *सेवा:* ${order.service_name}\n` +
            `💰 *भरलेले शुल्क:* ₹${order.amount}\n` +
            `🔢 *UTR नंबर:* ${order.utr_number} (${order.payment_app})\n` +
            `📌 *स्थिती:* ${order.status}\n\n` +
            `*अभिमेक्स मल्टीसर्व्हिसेस (धायरी, पुणे)* कडे तुमची कागदपत्रे पोहोचली आहेत. लवकरच फॉर्मची प्रक्रिया सुरू केली जाईल.\n` +
            `नवीन सेवेसाठी तुम्ही कधीही पुन्हा मेसेज करू शकता! 🙏`;

      await safeSendText(sock, jid, receiptMsg, phone);
      return;
    } catch (err) {
      console.error(`[AI] Payment verification error for ${phone}:`, err.message);
      await safeSendText(sock, jid, buildApiErrorReply(err, lang), phone);
      return;
    }
  }

  // Branch 2: Document Collection & Vision Verification
  const service = getServiceById(session.service_id);
  const remainingDocs = getRemainingDocs(session);

  try {
    const docResult = await verifyUploadedDocument({
      filePath,
      mimeType: normalizedMime,
      caption,
      session,
      remainingDocs
    });

    // Rename file cleanly to include detected doc type if original was generic
    if (!originalName) {
      const typeSlug = sanitizeFileToken(
        docResult.matched_doc_key || docResult.detected_doc_type,
        'document'
      );
      const renamedName = `${timestamp}_${typeSlug}${ext}`;
      const renamedPath = path.join(customerUploadDir, renamedName);
      fs.renameSync(filePath, renamedPath);
      fileName = renamedName;
      filePath = renamedPath;
    }

    if (docResult.is_payment_screenshot && remainingDocs.length > 0) {
      addCollectedDocument({
        phone,
        service_id: session.service_id,
        doc_key: null,
        detected_doc_type: docResult.detected_doc_type || 'Payment Screenshot (Early)',
        file_name: fileName,
        file_path: filePath,
        mime_type: normalizedMime,
        is_clear: docResult.is_clear,
        is_valid: false,
        rejection_reason: 'Sent payment screenshot before completing required documents',
        extracted_data: {}
      });

      const warnMsg =
        lang === 'en'
          ? `ℹ️ Please complete uploading the remaining required documents first before paying:\n\n` +
            remainingDocs.map((d, i) => `${i + 1}. ${d.label}`).join('\n')
          : `ℹ️ कृपया पेमेंट करण्यापूर्वी उर्वरित आवश्यक कागदपत्रे पाठवा:\n\n` +
            remainingDocs.map((d, i) => `${i + 1}. ${d.label_mr}`).join('\n');
      await safeSendText(sock, jid, warnMsg, phone);
      return;
    }

    if (!docResult.is_clear) {
      addCollectedDocument({
        phone,
        service_id: session.service_id,
        doc_key: null,
        detected_doc_type: docResult.detected_doc_type || 'Unclear Document',
        file_name: fileName,
        file_path: filePath,
        mime_type: normalizedMime,
        is_clear: false,
        is_valid: false,
        rejection_reason: docResult.quality_issue || 'Blurry or cropped image',
        extracted_data: docResult.extracted_fields || {}
      });

      await safeSendText(sock, jid, docResult.reply_message, phone);
      return;
    }

    const validKey = remainingDocs.find((d) => d.key === docResult.matched_doc_key)?.key || null;
    if (!validKey) {
      addCollectedDocument({
        phone,
        service_id: session.service_id,
        doc_key: null,
        detected_doc_type: docResult.detected_doc_type || 'Unmatched Document',
        file_name: fileName,
        file_path: filePath,
        mime_type: normalizedMime,
        is_clear: true,
        is_valid: false,
        rejection_reason: 'Does not match any remaining required document',
        extracted_data: docResult.extracted_fields || {}
      });

      const unmatchedMsg =
        lang === 'en'
          ? `⚠️ This looks like *${docResult.detected_doc_type}*, which doesn't match the remaining required documents for *${session.service_name}*.\n\n` +
            `*Still needed:*\n` +
            remainingDocs.map((d, i) => `${i + 1}. ${d.label}`).join('\n')
          : `⚠️ हे कागदपत्र *${docResult.detected_doc_type}* दिसत आहे, जे *${session.service_name}* साठी लागणाऱ्या उर्वरित कागदपत्रांशी जुळत नाही.\n\n` +
            `*आवश्यक उर्वरित कागदपत्रे:*\n` +
            remainingDocs.map((d, i) => `${i + 1}. ${d.label_mr}`).join('\n');
      await safeSendText(sock, jid, unmatchedMsg, phone);
      return;
    }

    // Valid & matched document!
    addCollectedDocument({
      phone,
      service_id: session.service_id,
      doc_key: validKey,
      detected_doc_type: docResult.detected_doc_type,
      file_name: fileName,
      file_path: filePath,
      mime_type: normalizedMime,
      is_clear: true,
      is_valid: true,
      rejection_reason: null,
      extracted_data: docResult.extracted_fields || {}
    });

    const matchedReq = remainingDocs.find((d) => d.key === validKey);
    const updatedCollected = [
      ...(session.collected_docs || []),
      {
        doc_key: validKey,
        label: matchedReq?.label || docResult.detected_doc_type,
        detected_doc_type: docResult.detected_doc_type,
        file_name: fileName,
        file_path: filePath,
        verified_at: new Date().toISOString()
      }
    ];

    const updatedExtracted = mergeExtractedData(
      session.extracted_data,
      docResult.extracted_fields || {},
      validKey
    );

    const nextRemaining = (session.required_docs || []).filter(
      (reqDoc) => !updatedCollected.some((c) => c.doc_key === reqDoc.key)
    );

    const nextCustomerName = updatedExtracted.full_name || session.customer_name || pushName;

    session = updateSession(phone, {
      state: nextRemaining.length === 0 ? 'AWAITING_PAYMENT' : 'COLLECTING_DOCS',
      customer_name: nextCustomerName,
      collected_docs: updatedCollected,
      extracted_data: updatedExtracted
    });

    if (nextRemaining.length > 0 && service) {
      const nextList = nextRemaining
        .map((d, i) => `${i + 1}. ${lang === 'en' ? d.label : d.label_mr}`)
        .join('\n');
      const ackMsg =
        lang === 'en'
          ? `✅ *${matchedReq?.label || docResult.detected_doc_type}* verified!\n\n📄 *Remaining Documents:*\n${nextList}\n\nPlease send the next document.`
          : `✅ *${matchedReq?.label_mr || docResult.detected_doc_type}* तपासले आहे!\n\n📄 *उर्वरित कागदपत्रे:*\n${nextList}\n\nकृपया पुढील कागदपत्र पाठवा.`;
      await safeSendText(sock, jid, ackMsg, phone);
    } else {
      await sendPaymentQrPrompt(sock, jid, session);
    }
  } catch (err) {
    console.error(`[AI] Document verification error for ${phone}:`, err.message);
    await safeSendText(sock, jid, buildApiErrorReply(err, lang), phone);
  }
}

async function handleIncomingMessage(sock, envelope) {
  const remoteJid = envelope?.key?.remoteJid;
  if (!remoteJid) return;
  if (envelope.key.fromMe) return;
  if (isJidGroup(remoteJid) || isJidBroadcast(remoteJid) || remoteJid === 'status@broadcast') return;

  // Prefer remoteJidAlt when WhatsApp sends an LID JID so phone folder stays human-readable
  const phoneSourceJid =
    remoteJid.endsWith('@lid') && envelope.key.remoteJidAlt
      ? envelope.key.remoteJidAlt
      : remoteJid;
  const phone = sanitizePhone(phoneSourceJid);
  if (!phone) return;

  const unwrapped = unwrapMessageContent(envelope.message);
  if (!unwrapped) return;

  const pushName = envelope.pushName || null;
  const hasMedia = Boolean(unwrapped.imageMessage || unwrapped.documentMessage);
  const text = extractTextFromMessage(unwrapped);

  if (!hasMedia && !text) {
    // Handle unsupported non-text messages like audio/video/stickers politely
    if (unwrapped.audioMessage || unwrapped.videoMessage || unwrapped.stickerMessage) {
      await enqueueForCustomer(phone, async () => {
        const session = getOrCreateSession(phone, pushName);
        const msg =
          session.preferred_lang === 'en'
            ? '🙏 Please send text messages or clear *Document Photos / PDFs* (voice notes, videos, and stickers cannot be processed).'
            : '🙏 कृपया फक्त टेक्स्ट मेसेज किंवा स्पष्ट *कागदपत्रांचे फोटो / PDF* पाठवा (ऑडिओ, व्हिडिओ किंवा स्टिकर्स तपासता येत नाहीत).';
        await safeSendText(sock, remoteJid, msg, phone);
      });
    }
    return;
  }

  await enqueueForCustomer(phone, async () => {
    if (hasMedia) {
      await handleMediaMessage(sock, remoteJid, phone, envelope, unwrapped, pushName);
    } else {
      await handleTextMessage(sock, remoteJid, phone, text, pushName);
    }
  });
}

/**
 * Starts the Baileys WhatsApp connection with persistent auth_info, QR/Pairing support,
 * and automatic reconnection.
 */
export async function startWhatsAppBot() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  fs.mkdirSync(AUTH_DIR, { recursive: true });
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  await ensurePaymentQr();

  setBotState({ status: 'connecting', lastError: null });

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    browser: Browsers.windows('Desktop'),
    syncFullHistory: false,
    markOnlineOnConnect: false
  });

  activeSock = sock;
  pairingRequested = false;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    const pairingPhone = sanitizePhone(process.env.PAIRING_PHONE || '');

    if (qr) {
      if (pairingPhone && !state.creds.registered && !pairingRequested) {
        pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(pairingPhone);
          const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
          setBotState({ status: 'qr_ready', pairingCode: formatted, qrDataUrl: null });
          console.log(`\n[WA] Pairing Code for +${pairingPhone}: ${formatted}`);
          console.log('[WA] Enter this code on your phone: WhatsApp -> Linked Devices -> Link with phone number.\n');
        } catch (err) {
          console.error('[WA] Pairing code request failed, falling back to QR:', err.message);
        }
      }

      if (!pairingPhone) {
        console.log('\n[WA] Scan this QR code with WhatsApp (Linked Devices):');
        qrcodeTerminal.generate(qr, { small: true });
      }

      try {
        const dataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
        setBotState({ status: 'qr_ready', qrDataUrl: dataUrl });
      } catch {
        setBotState({ status: 'qr_ready', qrDataUrl: null });
      }
    }

    if (connection === 'open') {
      reconnectAttempts = 0;
      const myPhone = sanitizePhone(sock.user?.id || '');
      setBotState({
        status: 'connected',
        connectedPhone: myPhone || null,
        qrDataUrl: null,
        pairingCode: null,
        lastError: null
      });
      console.log(`[WA] Connected as +${myPhone || 'unknown'}`);
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errMsg = lastDisconnect?.error?.message || `Disconnect code ${statusCode || 'unknown'}`;
      console.warn(`[WA] Connection closed: ${errMsg}`);

      if (statusCode === DisconnectReason.loggedOut) {
        setBotState({
          status: 'logged_out',
          connectedPhone: null,
          qrDataUrl: null,
          lastError: 'Session logged out. Delete auth_info folder and restart to re-link.'
        });
        console.error('[WA] Logged out from WhatsApp. Delete ./auth_info and restart to scan QR again.');
        return;
      }

      reconnectAttempts += 1;
      const delayMs = Math.min(2000 * Math.pow(1.5, reconnectAttempts - 1), 15000);
      setBotState({ status: 'disconnected', connectedPhone: null, lastError: errMsg });
      console.log(`[WA] Reconnecting in ${Math.round(delayMs / 1000)}s (attempt ${reconnectAttempts})...`);
      reconnectTimer = setTimeout(() => {
        startWhatsAppBot().catch((err) => {
          console.error('[WA] Reconnect error:', err.message);
        });
      }, delayMs);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      try {
        await handleIncomingMessage(sock, msg);
      } catch (err) {
        console.error('[WA] Unhandled message error:', err);
      }
    }
  });

  return sock;
}

export function getActiveSocket() {
  return activeSock;
}
