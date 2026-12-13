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
  generateDailyOrdersExcel,
  getBotMeta,
  getMenuServices,
  getOrCreateSession,
  getOrdersByPhoneOrQuery,
  isUtrUsed,
  logMessage,
  resetSession,
  setBotMeta,
  updateSession
} from './db.js';
import {
  getConfiguredMerchantInfo,
  getServiceById,
  getServicesList,
  getTodayIstDate,
  isQuotaExceededError,
  processTextEnquiry,
  setQuotaAlertHandler,
  verifyMerchantReceiver,
  verifyPaymentScreenshot,
  verifyUploadedDocument
} from './geminiService.js';
export { verifyMerchantReceiver };
import { ensurePaymentQr } from './scripts/generate-qr.js';

const AUTH_DIR = path.resolve(process.env.AUTH_DIR || './auth_info');
const UPLOADS_DIR = path.resolve(process.env.UPLOADS_DIR || './uploads');
const MAX_MEDIA_BYTES = 20 * 1024 * 1024; // 20 MB limit
export const DEBOUNCE_MS = 3500; // 3.5-second per-customer batch debounce window

const RENT_ADDON_FEE = 300;
const RENT_EXTRA_DOCS = [
  {
    key: 'house_owner_aadhaar',
    label: "House Owner's Aadhaar Card",
    label_mr: 'घरमालकाचे आधार कार्ड',
    hints: ['House owner Aadhaar card', 'Landlord Aadhaar', 'Owner Aadhaar']
  },
  {
    key: 'house_owner_photo',
    label: "House Owner's Passport Photo",
    label_mr: 'घरमालकाचा पासपोर्ट फोटो',
    hints: ['House owner passport photo', 'Landlord photo', 'Passport size photo']
  }
];

const logger = pino({ level: process.env.LOG_LEVEL || 'silent' });

let activeSock = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let pairingRequested = false;
let currentSocketGen = 0;
let pendingPairingPhone = '';

const botState = {
  status: 'disconnected', // 'connecting' | 'qr_ready' | 'pairing_ready' | 'connected' | 'disconnected' | 'logged_out'
  connectedPhone: null,
  connectedName: null,
  qrDataUrl: null,
  pairingCode: null,
  lastError: null,
  updatedAt: new Date().toISOString()
};

// Per-customer sequential execution queue (post-debounce)
const customerQueues = new Map();
// Per-customer 3.5s debounce buffer
const pendingBatches = new Map();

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

export function computeRemainingRequirements(session) {
  const rules = session?.doc_rules || {
    mandatory: session?.required_docs || [],
    any_of: [],
    optional: [],
    required_text_fields: []
  };
  const collected = session?.collected_docs || [];
  const collectedKeys = new Set(collected.map((c) => c.doc_key).filter(Boolean));
  const textFields = session?.extracted_data?.text_fields || {};

  const missingMandatory = (rules.mandatory || []).filter((d) => !collectedKeys.has(d.key));

  const missingAnyOfGroups = [];
  const satisfiedAnyOfDocs = [];
  for (const group of rules.any_of || []) {
    const matched = (group || []).find((d) => collectedKeys.has(d.key));
    if (matched) {
      satisfiedAnyOfDocs.push(matched);
    } else if (group && group.length > 0) {
      missingAnyOfGroups.push(group);
    }
  }

  const optionalDocs = (rules.optional || []).filter((d) => !collectedKeys.has(d.key));

  const missingTextFields = (rules.required_text_fields || []).filter((tf) => {
    const val = textFields[tf.key];
    return !val || !String(val).trim();
  });

  const matchableDocs = [
    ...missingMandatory.map((d) => ({ ...d, isOptional: false })),
    ...missingAnyOfGroups.flat().map((d) => ({ ...d, isOptional: false })),
    ...optionalDocs.map((d) => ({ ...d, isOptional: true }))
  ];

  const isComplete =
    missingMandatory.length === 0 &&
    missingAnyOfGroups.length === 0 &&
    missingTextFields.length === 0;

  return {
    missingMandatory,
    missingAnyOfGroups,
    satisfiedAnyOfDocs,
    optionalDocs,
    missingTextFields,
    matchableDocs,
    isComplete
  };
}

function getRemainingDocs(session) {
  return computeRemainingRequirements(session).matchableDocs;
}

export function isOptionalDeclineMessage(text) {
  const clean = String(text || '').trim();
  if (!clean) return false;
  if (
    /^(nahi|nahi\s*a+he|naahi|nasel|not\s*available|no|dont\s*have|don't\s*have|skip|available\s*nahi|नाही|नाहीये|नसेल|उपलब्ध\s*नाही)\.?$/i.test(
      clean
    )
  ) {
    return true;
  }
  return /(old\s*pan|marriage\s*cert|lagn\s*patrika|company\s*letter|जुने\s*पॅन|लग्न\s*पत्रिका|मॅरेज|कंपनी\s*लेटर).{0,35}(nahi|naahi|nasel|not\s*available|no|skip|नाही|नसेल)/i.test(
    clean
  );
}

function getEffectiveFee(session) {
  const base = Number(session.base_fee || session.service_fee || 0);
  const extra = Number(session.extra_fee || 0);
  return base + extra;
}

function formatFeeSummary(session, lang = 'mr') {
  const base = Number(session.base_fee || session.service_fee || 0);
  const extra = Number(session.extra_fee || 0);
  const total = base + extra;
  if (extra > 0) {
    return lang === 'en'
      ? `₹${total} (Base ₹${base} + ₹${extra} Sahamati Patra / Rent Add-on)`
      : `₹${total} (मूळ शुल्क ₹${base} + ₹${extra} सहमती पत्र / भाडे करार शुल्क)`;
  }
  return `₹${total}`;
}

function formatServiceTitle(service) {
  const name = String(service.name || '').trim();
  let mr = String(service.name_mr || '').trim();
  if (!mr || mr.toLowerCase() === name.toLowerCase()) {
    return `*${name}*`;
  }
  const parenSuffix = `(${name})`;
  if (mr.endsWith(parenSuffix)) {
    mr = mr.slice(0, -parenSuffix.length).trim();
  }
  return `*${name} (${mr})*`;
}

function numberToKeycap(num) {
  const map = ['0️⃣', '1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
  return map[num] || `${num}.`;
}

export const TOP_9_SERVICE_KEYS = [
  'income_certificate',
  'domicile_certificate',
  'caste_certificate',
  'non_creamy_layer',
  'gazette_name_change',
  'new_pan_card',
  'driving_licence',
  'rent_agreement',
  'birth_death_certificate'
];

export function formatWelcomeMenuMessage(lang = 'mr') {
  if (lang === 'en') {
    return (
      `Namaskar! Welcome to *Abhimex Multiservices*. 🙏\n` +
      `Please choose one option below (reply with 1, 2, or 3):\n\n` +
      `1️⃣ *New Service Enquiry / Apply*\n` +
      `2️⃣ *Track Application Status*\n` +
      `3️⃣ *Other Work / Office Contact*`
    );
  }
  return (
    `नमस्कार! *Abhimex Multiservices* मध्ये आपले स्वागत आहे. 🙏\n` +
    `कृपया खालीलपैकी एक पर्याय निवडा (1, 2 किंवा 3 पाठवा):\n\n` +
    `1️⃣ *नवीन सेवा माहिती / अर्ज (New Service Enquiry)*\n` +
    `2️⃣ *अर्जाचे स्टेटस पहा (Track Status)*\n` +
    `3️⃣ *इतर कामे / ऑफिस संपर्क (Other Work)*`
  );
}

export function formatOtherWorkEscalationMessage(lang = 'mr') {
  if (lang === 'en') {
    return (
      `For any special work or personal guidance, please contact our office directly:\n` +
      `📞 *8605192561 / 9075192561*\n` +
      `📍 *Abhimex Multiservices, Benkar Wasti, Dhayari, Pune*\n` +
      `⏰ Timing: 10:00 AM to 8:00 PM`
    );
  }
  return (
    `इतर कोणत्याही विशेष कामासाठी किंवा मार्गदर्शनासाठी कृपया आमच्या ऑफिसशी थेट संपर्क साधा:\n` +
    `📞 *8605192561 / 9075192561*\n` +
    `📍 *Abhimex Multiservices, Benkar Wasti, Dhayari, Pune*\n` +
    `⏰ वेळ: सकाळी १०:०० ते संध्याकाळी ८:००`
  );
}

export function formatUnlistedServiceMessage(lang = 'mr') {
  if (lang === 'en') {
    return (
      `This service is currently not in our automated list. Please call our office number for exact fees and required documents:\n` +
      `📞 *8605192561 / 9075192561*`
    );
  }
  return (
    `ही सेवा सध्या आमच्या ऑटोमॅटिक यादीत उपलब्ध नाही. या कामाच्या अचूक फी आणि कागदपत्रांच्या माहितीसाठी कृपया आमच्या ऑफिस नंबरवर कॉल करा:\n` +
    `📞 *8605192561 / 9075192561*`
  );
}

export function formatServiceMenuMessage(menuServices = [], lang = 'mr', customIntro = '') {
  const isEn = lang === 'en';
  const list = (Array.isArray(menuServices) ? menuServices : []).slice(0, 9);
  const header =
    customIntro ||
    (isEn
      ? `Please reply with the number or name of the service you need:`
      : `कृपया खालीलपैकी कोणती सेवा हवी आहे ते नंबर किंवा नाव पाठवा:`);

  const lines = list.map((svc, idx) => {
    const name = String(svc.name || '').trim();
    let mr = String(svc.name_mr || '').trim();
    const parenSuffix = `(${name})`;
    if (mr.endsWith(parenSuffix)) {
      mr = mr.slice(0, -parenSuffix.length).trim();
    }
    const mrPart = mr && mr.toLowerCase() !== name.toLowerCase() ? ` (${mr})` : '';
    return `${idx + 1}. ${name}${mrPart}`;
  });

  const otherNum = list.length + 1;
  lines.push(
    isEn
      ? `${otherNum}. Other Service (Please type the service name)`
      : `${otherNum}. इतर सेवा (Other Service — कृपया सेवेचे नाव टाईप करा)`
  );

  return `${header}\n\n${lines.join('\n')}`;
}

function formatRequirementLines(reqState, lang = 'mr', includeOptional = false) {
  const isEn = lang === 'en';
  const lines = [];
  let idx = 1;

  for (const doc of reqState.missingMandatory || []) {
    lines.push(`   ${idx++}. ${isEn ? doc.label : doc.label_mr || doc.label}`);
  }

  for (const group of reqState.missingAnyOfGroups || []) {
    const joined = group
      .map((d) => (isEn ? d.label : d.label_mr || d.label))
      .join(isEn ? ' OR ' : ' किंवा ');
    lines.push(`   ${idx++}. ${joined} ${isEn ? '*(Any 1)*' : '*(कोणतेही एक)*'}`);
  }

  let body = lines.join('\n');

  if (reqState.missingTextFields?.length > 0) {
    const tfHeader = isEn ? '📝 *Required Details (Send in Text):*' : '📝 *खालील माहिती मेसेजमध्ये पाठवा:*';
    const tfLines = reqState.missingTextFields
      .map((tf) => `   • ${isEn ? tf.label : tf.label_mr || tf.label}`)
      .join('\n');
    body = body ? `${body}\n\n${tfHeader}\n${tfLines}` : `${tfHeader}\n${tfLines}`;
  }

  if (includeOptional && reqState.optionalDocs?.length > 0) {
    const optHeader = isEn
      ? '📎 *Optional (If available):*'
      : '📎 *अतिरिक्त कागदपत्रे (असल्यास पाठवा):*';
    const optLines = reqState.optionalDocs
      .map((d) => `   • ${isEn ? d.label : d.label_mr || d.label}`)
      .join('\n');
    body = body ? `${body}\n\n${optHeader}\n${optLines}` : `${optHeader}\n${optLines}`;
  }

  return body;
}

function formatChecklistMessage(service, session, _unusedRemaining, lang = 'mr', isInitial = false) {
  const isEn = lang === 'en';
  const targetSession = isInitial
    ? {
        doc_rules: session?.doc_rules || service?.doc_rules,
        required_docs: session?.required_docs || service?.required_docs,
        collected_docs: [],
        extracted_data: {}
      }
    : session;
  const reqState = computeRemainingRequirements(targetSession);
  const docBody = formatRequirementLines(reqState, lang, isInitial);
  const duration = service?.duration || service?.processing_time || '7-10 working days';
  const feeText = formatFeeSummary(session, lang);
  const title = formatServiceTitle(service || { name: session?.service_name || 'Service' });

  if (isEn) {
    return (
      `✅ ${title} selected!\n\n` +
      `💰 *Fee:* ${feeText}\n` +
      `⏳ *Processing Time:* ${duration}\n\n` +
      `📄 *${isInitial ? 'Required Documents' : 'Remaining Documents'}:*\n${docBody}\n\n` +
      `📸 Please send clear photos or PDFs of these documents here.`
    );
  }

  return (
    `✅ ${title} सेवा निवडली आहे!\n\n` +
    `💰 *सेवा शुल्क:* ${feeText}\n` +
    `⏳ *कालावधी:* ${duration}\n\n` +
    `📄 *${isInitial ? 'आवश्यक कागदपत्रे' : 'उर्वरित कागदपत्रे'}:*\n${docBody}\n\n` +
    `📸 कृपया वरील कागदपत्रांचे स्पष्ट फोटो किंवा PDF येथे पाठवा.`
  );
}

/**
 * Applies the ₹300 Sahamati Patra / Rent Agreement add-on to a customer session idempotently
 * and appends House Owner's Aadhaar Card & Passport Photo to doc_rules.mandatory.
 */
function applyRentAddon(session) {
  if (Number(session.extra_fee || 0) >= RENT_ADDON_FEE) {
    return session;
  }

  const collectedKeys = new Set((session.collected_docs || []).map((c) => c.doc_key));
  const addressProofKeys = new Set(['address_proof', 'supporting_proof', 'electricity_bill', 'rent_agreement']);
  const currentRules = session.doc_rules || {
    mandatory: session.required_docs || [],
    any_of: [],
    optional: [],
    required_text_fields: []
  };

  // Remove uncollected address-proof / lightbill slots since Sahamati Patra covers them
  const nextMandatory = (currentRules.mandatory || []).filter(
    (d) => !(addressProofKeys.has(d.key) && !collectedKeys.has(d.key))
  );
  const nextAnyOf = (currentRules.any_of || []).filter((group) => {
    const hasCollected = group.some((d) => collectedKeys.has(d.key));
    if (hasCollected) return true;
    return !group.some((d) => addressProofKeys.has(d.key));
  });

  const existingKeys = new Set(nextMandatory.map((d) => d.key));
  for (const extraDoc of RENT_EXTRA_DOCS) {
    if (!existingKeys.has(extraDoc.key)) {
      nextMandatory.push(extraDoc);
    }
  }

  const baseFee = Number(session.base_fee || session.service_fee || 0);
  return updateSession(session.phone, {
    base_fee: baseFee,
    extra_fee: RENT_ADDON_FEE,
    extra_reason: 'Sahamati Patra / Rent Agreement Add-on',
    service_fee: baseFee + RENT_ADDON_FEE,
    doc_rules: {
      ...currentRules,
      mandatory: nextMandatory,
      any_of: nextAnyOf
    }
  });
}

function mergeExtractedData(existing = {}, incoming = {}, docKey) {
  const merged = {
    full_name: existing.full_name || incoming.full_name || null,
    id_number: existing.id_number || incoming.id_number || null,
    dob: existing.dob || incoming.dob || null,
    address: existing.address || incoming.address || null,
    text_fields: { ...(existing.text_fields || {}) },
    by_doc: { ...(existing.by_doc || {}) }
  };
  if (docKey) {
    merged.by_doc[docKey] = incoming;
  }
  return merged;
}

function mergeTextFields(existing = {}, incomingTextFields = {}) {
  const prev = existing?.text_fields || {};
  const nextTextFields = { ...prev };
  let changed = false;

  for (const k of ['shop_name', 'shop_address', 'business_details']) {
    const val = incomingTextFields?.[k];
    if (val && String(val).trim()) {
      nextTextFields[k] = String(val).trim();
      changed = true;
    }
  }

  return {
    changed,
    extracted_data: {
      ...existing,
      text_fields: nextTextFields
    }
  };
}

/**
 * Triggers the Two-Step Sequential Document Verification confirmation + 2s delay + Payment QR dispatch.
 */
async function triggerTwoStepVerificationAndQr(sock, jid, phone, session, pushName) {
  const lang = session.preferred_lang || 'mr';
  if (session.state !== 'AWAITING_PAYMENT') {
    session = updateSession(phone, { state: 'AWAITING_PAYMENT' });
  }

  const verifiedName =
    session.extracted_data?.full_name || session.customer_name || pushName || 'ग्राहक';
  const verifiedMsg =
    lang === 'en'
      ? `✅ *Documents Verified Successfully!*\n` +
        `👤 *Name:* ${verifiedName}\n` +
        `📄 *Service:* ${session.service_name}\n` +
        `All required documents are complete.`
      : `✅ *कागदपत्रे यशस्वीरित्या तपासली गेली आहेत (Documents Verified)!*\n` +
        `👤 *नाव:* ${verifiedName}\n` +
        `📄 *सेवा:* ${session.service_name}\n` +
        `सर्व आवश्यक कागदपत्रे पूर्ण आहेत.`;

  await safeSendText(sock, jid, verifiedMsg, phone);
  await new Promise((r) => setTimeout(r, 2000));
  await sendPaymentQrPrompt(sock, jid, session);
  return session;
}

function isAskingForPaymentQr(text, textAiResult) {
  if (textAiResult?.wants_payment_qr) return true;
  if (textAiResult?.intent === 'STATUS_CHECK') return true;
  return /\b(qr|scanner|bar\s*code|payment\s*link|upi|pay|link|pathva|pathav|bharaycha|send\s*qr)\b/i.test(
    String(text || '')
  );
}

/**
 * Deterministic check that payment_date is today in IST (or within midnight rollover <= 4 hours).
 */
export function verifyPaymentDateIst(paymentDate, paymentTime = null) {
  const todayIst = getTodayIstDate();
  if (!paymentDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(paymentDate).trim())) {
    return { ok: false, todayIst, reason: 'Payment date missing or unreadable on receipt' };
  }

  const cleanDate = String(paymentDate).trim();
  if (cleanDate === todayIst) {
    return { ok: true, todayIst };
  }

  // Allow late-night rollover across midnight IST (e.g. 23:45 yesterday submitted at 00:05 today)
  const nowParts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(new Date());
  const nowHour = Number(nowParts.find((p) => p.type === 'hour')?.value ?? 12);

  const yesterdayIst = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(Date.now() - 24 * 60 * 60 * 1000));

  if (cleanDate === yesterdayIst && nowHour < 2 && paymentTime) {
    const payHour = Number(String(paymentTime).split(':')[0]);
    if (Number.isFinite(payHour) && payHour >= 22) {
      return { ok: true, todayIst };
    }
  }

  return {
    ok: false,
    todayIst,
    reason: `Old payment date "${cleanDate}" (expected today ${todayIst})`
  };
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

async function sendPaymentQrPrompt(sock, jid, session, prefixLine = '') {
  const qrPath = await ensurePaymentQr();
  const isEn = session.preferred_lang === 'en';
  const { merchantName, merchantUpi, bankDetails } = getConfiguredMerchantInfo();
  const totalFee = getEffectiveFee(session);
  const feeText = formatFeeSummary(session, session.preferred_lang || 'mr');

  const upiLine = merchantUpi
    ? `📲 *UPI ID:* ${merchantUpi}\n`
    : '';
  const bankLine = bankDetails
    ? `🏦 *Bank Details:* ${bankDetails}\n`
    : '';
  const primaryMerchant = merchantName.split(',')[0].trim();

  const body = isEn
    ? `${prefixLine ? '' : '🎉 *All required documents verified!*\n\n'}` +
      `📋 *Service:* ${session.service_name}\n` +
      `💰 *Total Fee:* ${feeText}\n` +
      `🏪 *Pay To:* ${primaryMerchant}\n` +
      upiLine +
      bankLine +
      `\nPlease scan this QR code via GPay / PhonePe / Paytm and pay *₹${totalFee}*.\n` +
      `After payment, *send today's payment screenshot* here (showing Receiver Name, Date & 12-digit UTR).`
    : `${prefixLine ? '' : '🎉 *तुमची सर्व आवश्यक कागदपत्रे यशस्वीरित्या तपासली आहेत!*\n\n'}` +
      `📋 *सेवा:* ${session.service_name}\n` +
      `💰 *एकूण शुल्क:* ${feeText}\n` +
      `🏪 *पेमेंट नाव:* ${primaryMerchant}\n` +
      upiLine +
      bankLine +
      `\nकृपया हा QR कोड GPay / PhonePe / Paytm द्वारे स्कॅन करून *₹${totalFee}* भरा.\n` +
      `पेमेंट झाल्यावर *आजच्या पेमेंटचा स्क्रीनशॉट* (नाव, तारीख व १२-अंकी UTR नंबर दिसणारा) येथे पाठवा.`;

  const caption = prefixLine ? `${prefixLine}\n\n${body}` : body;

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

  const receiptLine = order.main_crm_receipt_no
    ? `🧾 *CRM Receipt No:* #${order.main_crm_receipt_no}\n`
    : '';

  const alertText =
    `🔔 *NEW CONFIRMED ORDER - Abhimex Multiservices*\n\n` +
    receiptLine +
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
  if (isQuotaExceededError(err)) {
    return lang === 'en'
      ? `⚠️ Our automated AI assistant has reached its temporary limit. Please call our office directly for immediate assistance:\n📞 *8605192561 / 9075192561*\n📍 *Abhimex Multiservices, Benkar Wasti, Dhayari, Pune*`
      : `⚠️ सध्या आमची ऑटोमॅटिक सेवा तात्पुरती मर्यादेवर आली आहे. कृपया त्वरित मदतीसाठी थेट आमच्या ऑफिस नंबरवर कॉल करा:\n📞 *8605192561 / 9075192561*\n📍 *Abhimex Multiservices, Benkar Wasti, Dhayari, Pune*`;
  }
  const isMissingKey = err?.code === 'MISSING_API_KEY';
  if (lang === 'en') {
    return isMissingKey
      ? '⚠️ AI system is currently being configured by the admin. Please try again shortly or call Abhimex Multiservices: 8605192561 / 9075192561.'
      : '⚠️ Our AI verification server is temporarily busy. Please try sending your message again in 1 minute, or call 8605192561 / 9075192561.';
  }
  return isMissingKey
    ? '⚠️ प्रणाली सध्या सुरू केली जात आहे. कृपया थोड्या वेळाने पुन्हा प्रयत्न करा किंवा संपर्क साधा: 8605192561 / 9075192561.'
    : '⚠️ सर्व्हर सध्या व्यस्त आहे. कृपया १ मिनिटाने पुन्हा मेसेज किंवा फोटो पाठवा, किंवा कॉल करा: 8605192561 / 9075192561.';
}

async function notifyOwnerQuotaExceeded() {
  if (!activeSock || botState.status !== 'connected') return;
  const ownerPhone = sanitizePhone(process.env.OWNER_PHONE || '918605192561');
  if (!ownerPhone) return;
  const ownerJid = `${ownerPhone}@s.whatsapp.net`;
  const alertMsg =
    `⚠️ *Abhimex Bot Alert: Gemini API Daily Limit Reached (429)!*\n` +
    `कृपया Google AI Studio मध्ये API Quota किंवा Billing तपासा. तोपर्यंत ग्राहकांना ऑफिस नंबरवर कॉल करण्याचा मेसेज जात आहे.`;
  await safeSendText(activeSock, ownerJid, alertMsg, ownerPhone);
}

setQuotaAlertHandler(notifyOwnerQuotaExceeded);

export function isStaffPhone(phone) {
  const sender10 = sanitizePhone(phone).slice(-10);
  if (sender10.length !== 10) return false;
  const staffList = String(process.env.STAFF_PHONES || '')
    .split(',')
    .map((p) => sanitizePhone(p).slice(-10))
    .filter((p) => p.length === 10);
  return staffList.includes(sender10);
}

export function formatOrderStatusReply(orders, lang = 'mr', lookupQuery = null, isStaff = false) {
  const isEn = lang === 'en';
  if (!orders || orders.length === 0) {
    if (isStaff && !lookupQuery) {
      return '🔐 *Abhimex Office CRM Lookup:*\nKrupaya customer cha *10-digit Mobile Number*, *Receipt No*, *Token No*, kiva *Customer Name* pathva.';
    }
    if (isStaff && lookupQuery) {
      return `🔍 *${lookupQuery}* साठी Abhimex CRM मध्ये कोणतीही नोंद आढळली नाही.\nकृपया बरोबर *10-digit Mobile Number*, *Receipt No*, *Token No*, किंवा *Customer Name* तपासून पुन्हा पाठवा.`;
    }
    if (lookupQuery) {
      return isEn
        ? `🔍 No application found for *${lookupQuery}*.\n\nPlease double-check and send the exact *10-digit mobile number*, *Receipt No*, or *Token No* used during registration.`
        : `🔍 *${lookupQuery}* साठी कोणतीही नोंद सापडली नाही.\n\nकृपया नोंदणी वेळी दिलेला बरोबर *१०-अंकी मोबाईल नंबर*, *Receipt No*, किंवा *Token No* पाठवा.`;
    }
    return isEn
      ? `🔍 No application was found on your WhatsApp number.\n\nPlease reply with the *10-digit mobile number*, *Receipt No*, or *Token No* used during registration.`
      : `🔍 तुमच्या WhatsApp नंबरवर कोणतीही नोंद आढळली नाही.\n\nकृपया फॉर्म भरताना दिलेला *१०-अंकी मोबाईल नंबर*, *Receipt No*, किंवा *Token No* पाठवा.`;
  }

  const blocks = orders.slice(0, 5).map((o) => {
    const totalFee = Number(o.total_amount ?? o.amount ?? 0);
    const paidAmt = Number(o.paid_amount ?? o.amount ?? 0);
    const balanceDue = Number(o.balance_due ?? Math.max(0, totalFee - paidAmt));
    const remarksText = o.remarks && String(o.remarks).trim() ? String(o.remarks).trim() : '—';
    const rawReceipt = o.receipt_no || o.order_id || '—';
    const receiptLabel =
      String(rawReceipt).startsWith('#') || String(rawReceipt).startsWith('ABX-')
        ? String(rawReceipt)
        : `#${rawReceipt}`;
    const tokenPart = o.token && String(o.token).trim() ? ` | 🎫 *Token:* ${String(o.token).trim()}` : '';
    const datePart = o.date && String(o.date).trim() ? ` (${String(o.date).trim()})` : '';
    const mobileDisplay = o.phone ? ` (${o.phone})` : '';

    return (
      `🧾 *Receipt No:* ${receiptLabel}${tokenPart}\n` +
      `👤 *Customer:* ${o.customer_name || 'Customer'}${mobileDisplay}\n` +
      `📄 *Service:* ${o.service_name}${datePart}\n` +
      `📌 *Status:* ${o.status}\n` +
      `💰 *Fee:* Total ₹${totalFee} | Paid ₹${paidAmt} | *Balance ₹${balanceDue}*\n` +
      `📝 *Notes:* ${remarksText}`
    );
  });

  const header = isEn
    ? `📋 *Abhimex CRM Status (${orders.length} found):*`
    : `📋 *अभिमेक्स CRM अर्ज स्थिती (${orders.length} नोंद आढळली):*`;

  return `${header}\n\n${blocks.join('\n\n──────────\n\n')}`;
}

/**
 * Sends a proactive WhatsApp update to the customer when admin changes order status
 * to `Approved - Ready to Collect` or `Completed`.
 */
export async function sendOrderStatusNotification(order) {
  if (!order?.phone) {
    return { sent: false, reason: 'Order has no customer phone number' };
  }
  if (!activeSock || botState.status !== 'connected') {
    return { sent: false, reason: 'WhatsApp bot is not connected' };
  }

  const cleanPhone = sanitizePhone(order.phone);
  if (!cleanPhone) {
    return { sent: false, reason: 'Invalid customer phone number' };
  }

  const jid = `${cleanPhone}@s.whatsapp.net`;
  const remarksLine =
    order.remarks && String(order.remarks).trim()
      ? `\n📝 *शेरा / सूचना:* ${String(order.remarks).trim()}`
      : '';

  let msg;
  if (order.status === 'Approved - Ready to Collect') {
    msg =
      `🎉 *अभिनंदन ${order.customer_name || ''}! तुमचे काम पूर्ण होऊन तयार आहे!*\n\n` +
      `🆔 *Order ID:* ${order.order_id}\n` +
      `📄 *सेवा:* ${order.service_name}\n` +
      `📌 *स्थिती:* ${order.status}${remarksLine}\n\n` +
      `📍 कृपया *अभिमेक्स मल्टीसर्व्हिसेस, धायरी, पुणे* येथे येऊन तुमचे कागदपत्रे / प्रमाणपत्र घेऊन जा. 🙏`;
  } else {
    msg =
      `✅ *ऑर्डर अपडेट — अभिमेक्स मल्टीसर्व्हिसेस*\n\n` +
      `🆔 *Order ID:* ${order.order_id}\n` +
      `📄 *सेवा:* ${order.service_name}\n` +
      `📌 *स्थिती:* ${order.status}${remarksLine}\n\n` +
      `अभिमेक्स मल्टीसर्व्हिसेस (धायरी, पुणे) निवडल्याबद्दल धन्यवाद! 🙏`;
  }

  try {
    await activeSock.sendMessage(jid, { text: msg });
    logMessage(cleanPhone, 'out', 'text', msg);
    return { sent: true };
  } catch (err) {
    console.error(`[WA] Failed sending status notification to ${cleanPhone}:`, err.message);
    return { sent: false, reason: err.message };
  }
}

async function downloadAndSaveMedia(sock, phone, item, sessionState) {
  const { envelope, unwrapped } = item;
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

  const isSupportedImage = isImage && mimeType.startsWith('image/');
  const isSupportedPdf =
    isDoc && (mimeType === 'application/pdf' || originalName.toLowerCase().endsWith('.pdf'));

  if (!isSupportedImage && !isSupportedPdf) {
    return { errorType: 'UNSUPPORTED' };
  }
  if (fileLength > MAX_MEDIA_BYTES) {
    return { errorType: 'TOO_LARGE' };
  }

  let buffer;
  try {
    buffer = await downloadMediaMessage(
      envelope,
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    );
  } catch (err) {
    console.error(`[WA] Media download error for ${phone}:`, err.message);
    return { errorType: 'DOWNLOAD_FAILED' };
  }

  if (!buffer || buffer.length === 0) {
    return { errorType: 'EMPTY' };
  }

  const customerUploadDir = path.join(UPLOADS_DIR, phone);
  fs.mkdirSync(customerUploadDir, { recursive: true });

  const normalizedMime = isSupportedPdf ? 'application/pdf' : mimeType;
  const ext = getExtensionFromMime(normalizedMime, originalName);
  const timestamp = Date.now();
  const initialBase = originalName
    ? sanitizeFileToken(path.basename(originalName, path.extname(originalName)), 'document')
    : sessionState === 'AWAITING_PAYMENT'
      ? 'payment_receipt'
      : 'upload';
  const fileName = `${timestamp}_${initialBase}${ext}`;
  const filePath = path.join(customerUploadDir, fileName);
  fs.writeFileSync(filePath, buffer);

  logMessage(phone, 'in', isSupportedPdf ? 'document' : 'image', filePath);

  return {
    ok: true,
    filePath,
    fileName,
    originalName,
    caption,
    normalizedMime,
    ext,
    timestamp,
    customerUploadDir
  };
}

/**
 * Verifies a single uploaded payment receipt with strict amount, receiver name/UPI, today's date, and UTR uniqueness.
 */
async function processPaymentReceiptFile(sock, jid, phone, session, saved, pushName) {
  const lang = session.preferred_lang || 'mr';
  const expectedFee = getEffectiveFee(session);

  const paymentResult = await verifyPaymentScreenshot({
    filePath: saved.filePath,
    mimeType: saved.normalizedMime,
    expectedAmount: expectedFee,
    session
  });

  if (!paymentResult.is_valid_upi_receipt || paymentResult.payment_status !== 'SUCCESS') {
    return { ok: false, message: paymentResult.reply_message };
  }

  // 1. Strict Receiver Name & UPI ID check
  const receiverCheck = verifyMerchantReceiver(paymentResult.receiver_name, paymentResult.receiver_upi);
  if (!receiverCheck.ok) {
    const allowedDisplay = process.env.MERCHANT_NAME || 'Abhimex Multiservices / Gaikwad Abhishek';
    const msg =
      lang === 'en'
        ? `🚫 *Wrong Payment Account Detected!*\n` +
          `Receipt shows payment to: *${paymentResult.receiver_name || paymentResult.receiver_upi || 'Unknown'}*.\n` +
          `Please pay strictly to *${allowedDisplay}* and send the correct screenshot.`
        : `🚫 *चुकीच्या खात्यावर पेमेंट केलेले दिसत आहे!*\n` +
          `पावतीवर नाव: *${paymentResult.receiver_name || paymentResult.receiver_upi || 'अस्पष्ट'}* दिसत आहे.\n` +
          `कृपया फक्त *${allowedDisplay}* यांच्या QR कोडवरच पेमेंट करून स्क्रीनशॉट पाठवा.`;
    return { ok: false, message: msg };
  }

  // 2. Strict Today's Date / <24h check
  const dateCheck = verifyPaymentDateIst(paymentResult.payment_date, paymentResult.payment_time);
  if (!dateCheck.ok) {
    const msg =
      lang === 'en'
        ? `🚫 *Old or Missing Payment Date!*\n` +
          `Receipt date: *${paymentResult.payment_date || 'Not visible'}*. Only today's (*${dateCheck.todayIst}*) payment screenshot is accepted.`
        : `🚫 *जुना किंवा तारीख नसलेला स्क्रीनशॉट!*\n` +
          `पावतीवरील तारीख: *${paymentResult.payment_date || 'दिसत नाही'}*. कृपया फक्त आजच्या (*${dateCheck.todayIst}*) पेमेंटचा पूर्ण स्क्रीनशॉट पाठवा.`;
    return { ok: false, message: msg };
  }

  // 3. Amount check (base_fee + extra_fee)
  if (!paymentResult.amount_matches || Number(paymentResult.paid_amount || 0) < expectedFee) {
    const msg =
      lang === 'en'
        ? `⚠️ Payment amount mismatch. Required fee is *₹${expectedFee}*, but receipt shows *₹${paymentResult.paid_amount ?? 'unknown'}*.`
        : `⚠️ पेमेंटची रक्कम अपुरी आहे. एकूण शुल्क *₹${expectedFee}* आहे, पण पावतीवर *₹${paymentResult.paid_amount ?? 'अस्पष्ट'}* दिसत आहेत.`;
    return { ok: false, message: msg };
  }

  // 4. 12-digit UTR & duplicate check
  const cleanUtr = paymentResult.utr_number ? String(paymentResult.utr_number).replace(/\D/g, '') : '';
  if (cleanUtr.length !== 12) {
    const msg =
      lang === 'en'
        ? '⚠️ Payment screenshot is missing a clear 12-digit *UTR / UPI Ref Number*. Please open transaction details and send the screenshot showing the 12-digit UTR.'
        : '⚠️ स्क्रीनशॉटमध्ये १२-अंकी *UTR / UPI Ref Number* स्पष्ट दिसत नाही. कृपया पेमेंट डिटेल्स उघडून १२-अंकी UTR नंबर दिसणारा स्क्रीनशॉट पाठवा.';
    return { ok: false, message: msg };
  }

  const duplicate = isUtrUsed(cleanUtr);
  if (duplicate) {
    const msg =
      lang === 'en'
        ? `🚫 This UTR number (*${cleanUtr}*) was already used for order *${duplicate.order_id}*. Please send a fresh payment receipt.`
        : `🚫 हा UTR नंबर (*${cleanUtr}*) आधीच ऑर्डर *${duplicate.order_id}* साठी वापरलेला आहे. कृपया नवीन पेमेंट करून स्क्रीनशॉट पाठवा.`;
    return { ok: false, message: msg };
  }

  // All payment checks passed — create CRM order & notify owner!
  const paymentFileName = `${saved.timestamp}_payment_utr_${cleanUtr}${saved.ext}`;
  const renamedPaymentPath = path.join(saved.customerUploadDir, paymentFileName);
  fs.renameSync(saved.filePath, renamedPaymentPath);

  const customerName =
    session.extracted_data?.full_name || session.customer_name || pushName || 'WhatsApp Customer';
  const baseFee = Number(session.base_fee || expectedFee);
  const extraFee = Number(session.extra_fee || 0);
  const paidAmt = Number(paymentResult.paid_amount ?? expectedFee);

  const order = createCrmOrder({
    customer_name: customerName,
    phone,
    service_id: session.service_id,
    service_name: session.service_name,
    amount: expectedFee,
    base_fee: baseFee,
    extra_fee: extraFee,
    extra_reason: session.extra_reason || null,
    paid_amount: paidAmt,
    utr_number: cleanUtr,
    payment_app: paymentResult.payment_app || 'UPI',
    extracted_data: session.extracted_data || {},
    docs_folder_path: saved.customerUploadDir
  });

  await notifyOwner(sock, order);

  const crmReceiptLineEn = order.main_crm_receipt_no
    ? `🧾 *CRM Receipt No:* #${order.main_crm_receipt_no}\n`
    : '';
  const crmReceiptLineMr = order.main_crm_receipt_no
    ? `🧾 *CRM पावती क्रमांक:* #${order.main_crm_receipt_no}\n`
    : '';

  const receiptMsg =
    lang === 'en'
      ? `✅ *Payment Verified & Order Confirmed!*\n\n` +
        crmReceiptLineEn +
        `🆔 *Order ID:* ${order.order_id}\n` +
        `👤 *Name:* ${order.customer_name}\n` +
        `📄 *Service:* ${order.service_name}\n` +
        `💰 *Amount Paid:* ₹${order.amount}\n` +
        `🔢 *UTR Number:* ${order.utr_number} (${order.payment_app})\n` +
        `📌 *Status:* ${order.status}\n\n` +
        `Our team at *Abhimex Multiservices (Dhayari, Pune)* has received your documents and will begin processing immediately.\n` +
        `Your session is now closed — message anytime to apply for another service! 🙏`
      : `✅ *पेमेंट यशस्वीरित्या तपासले आणि ऑर्डर कन्फर्म झाली आहे!*\n\n` +
        crmReceiptLineMr +
        `🆔 *ऑर्डर आयडी:* ${order.order_id}\n` +
        `👤 *नाव:* ${order.customer_name}\n` +
        `📄 *सेवा:* ${order.service_name}\n` +
        `💰 *भरलेले शुल्क:* ₹${order.amount}\n` +
        `🔢 *UTR नंबर:* ${order.utr_number} (${order.payment_app})\n` +
        `📌 *स्थिती:* ${order.status}\n\n` +
        `*अभिमेक्स मल्टीसर्व्हिसेस (धायरी, पुणे)* कडे तुमची कागदपत्रे पोहोचली आहेत. लवकरच फॉर्मची प्रक्रिया सुरू केली जाईल.\n` +
        `नवीन सेवेसाठी तुम्ही कधीही पुन्हा मेसेज करू शकता! 🙏`;

  await safeSendText(sock, jid, receiptMsg, phone);
  return { ok: true, order };
}

/**
 * Processes a debounced 3.5s batch of messages (text, images, PDFs) for one customer,
 * sending at most ONE consolidated reply for the entire batch.
 */
export async function processCustomerBatch(sock, jid, phone, items, pushName) {
  let session = getOrCreateSession(phone, pushName);

  const textParts = items.filter((i) => i.text).map((i) => i.text);
  const mediaItems = items.filter((i) => i.hasMedia);
  const unsupportedCount = items.filter((i) => i.isUnsupportedMedia).length;
  const combinedText = textParts.join('\n').trim();

  // Step 1: Process text first (if any) to update language, menu step, service selection, or rent add-on
  let textAiResult = null;
  if (combinedText) {
    logMessage(phone, 'in', 'text', combinedText);
    session = updateSession(phone, { last_message: combinedText });
    const staffSender = isStaffPhone(phone);

    // Follow-up Office CRM Lookup mode: staff replied after "Status check" prompt with mobile/name/receipt/token
    if (staffSender && session.awaiting_staff_lookup && mediaItems.length === 0) {
      session = updateSession(phone, { awaiting_staff_lookup: false, menu_step: 'NONE' });
      if (/^(cancel|exit|reset|band kara|नको)$/i.test(combinedText)) {
        await safeSendText(sock, jid, '✅ Office CRM lookup closed.', phone);
        return;
      }
      const orders = await getOrdersByPhoneOrQuery(combinedText, null);
      await safeSendText(
        sock,
        jid,
        formatOrderStatusReply(orders, session.preferred_lang || 'mr', combinedText, true),
        phone
      );
      return;
    }

    // Fast deterministic QR resend when already AWAITING_PAYMENT and customer asks for QR/UPI/payment link
    if (session.state === 'AWAITING_PAYMENT' && mediaItems.length === 0 && isAskingForPaymentQr(combinedText, null)) {
      await sendPaymentQrPrompt(sock, jid, session);
      return;
    }

    // Fast deterministic status lookup if customer sends a bare Order ID (ABX-...)
    // or if staff in IDLE sends a bare 10/12-digit phone or Receipt No (#1005 / 1005)
    if (
      mediaItems.length === 0 &&
      (/^ABX-\d{6,10}-\d{3,6}$/i.test(combinedText) ||
        (staffSender &&
          session.state === 'IDLE' &&
          session.menu_step === 'NONE' &&
          (/^\d{10,12}$/.test(combinedText.replace(/\s+/g, '')) || /^#?\d{3,6}$/.test(combinedText))))
    ) {
      const cleanQuery = combinedText.replace(/\s+/g, '');
      const orders = await getOrdersByPhoneOrQuery(cleanQuery, null);
      await safeSendText(
        sock,
        jid,
        formatOrderStatusReply(orders, session.preferred_lang || 'mr', cleanQuery, staffSender),
        phone
      );
      return;
    }

    // Fast deterministic 3-Option Main Menu & Top-9 Service Menu navigation when IDLE
    if ((session.state === 'IDLE' || !session.service_id) && mediaItems.length === 0) {
      const langNow = session.preferred_lang || 'mr';

      // Fast greeting detection ("hi", "hello", "namaskar", "menu", "start")
      if (/^(hi+|hello+|hey+|namaskar|नमस्कार|menu|start)$/i.test(combinedText)) {
        session = updateSession(phone, { menu_step: 'MAIN_MENU', awaiting_staff_lookup: false });
        await safeSendText(sock, jid, formatWelcomeMenuMessage(langNow), phone);
        return;
      }

      // Main Menu (1, 2, 3)
      if (session.menu_step === 'MAIN_MENU' && /^[123]$/.test(combinedText)) {
        if (combinedText === '1') {
          const menuServices = getMenuServices();
          session = updateSession(phone, {
            menu_step: 'SERVICE_MENU',
            menu_service_keys: menuServices.map((s) => s.service_key)
          });
          await safeSendText(sock, jid, formatServiceMenuMessage(menuServices, langNow), phone);
          return;
        }
        if (combinedText === '2') {
          session = updateSession(phone, { menu_step: 'NONE' });
          if (staffSender) {
            session = updateSession(phone, { awaiting_staff_lookup: true });
            await safeSendText(sock, jid, formatOrderStatusReply([], langNow, null, true), phone);
            return;
          }
          const orders = await getOrdersByPhoneOrQuery('', phone);
          await safeSendText(sock, jid, formatOrderStatusReply(orders, langNow, null, false), phone);
          return;
        }
        if (combinedText === '3') {
          session = updateSession(phone, { menu_step: 'NONE' });
          await safeSendText(sock, jid, formatOtherWorkEscalationMessage(langNow), phone);
          return;
        }
      }

      // Dynamic Service Menu (1..N selected services, N+1 Other Service)
      if (session.menu_step === 'SERVICE_MENU' && /^\d{1,2}$/.test(combinedText)) {
        const choice = Number(combinedText);
        const liveMenu = getMenuServices();
        const shownKeys =
          Array.isArray(session.menu_service_keys) && session.menu_service_keys.length > 0
            ? session.menu_service_keys
            : liveMenu.map((s) => s.service_key);
        const otherNum = shownKeys.length + 1;

        if (choice >= 1 && choice <= shownKeys.length) {
          const pickedKey = shownKeys[choice - 1];
          const picked = getServiceById(pickedKey);
          if (picked) {
            session = updateSession(phone, {
              state: 'SERVICE_SELECTED',
              menu_step: 'NONE',
              menu_service_keys: [],
              service_id: picked.service_key,
              service_name: picked.name,
              base_fee: picked.fee,
              extra_fee: 0,
              extra_reason: null,
              service_fee: picked.fee,
              doc_rules: picked.doc_rules,
              collected_docs: [],
              extracted_data: {}
            });
            await safeSendText(
              sock,
              jid,
              formatChecklistMessage(picked, session, null, langNow, true),
              phone
            );
            return;
          }
          // If the chosen service was recently deactivated, show refreshed menu
          session = updateSession(phone, {
            menu_step: 'SERVICE_MENU',
            menu_service_keys: liveMenu.map((s) => s.service_key)
          });
          await safeSendText(sock, jid, formatServiceMenuMessage(liveMenu, langNow), phone);
          return;
        }
        if (choice === otherNum) {
          session = updateSession(phone, {
            menu_step: 'OTHER_SERVICE_PROMPT',
            menu_service_keys: []
          });
          const askOther =
            langNow === 'en'
              ? '✍️ Please type the name of the service you need (e.g., Aadhaar Address Change, Food Licence, Passport):'
              : '✍️ कृपया तुम्हाला हव्या असलेल्या सेवेचे नाव टाईप करा (उदा. आधार पत्ता बदल, फूड लायसन्स, पासपोर्ट):';
          await safeSendText(sock, jid, askOther, phone);
          return;
        }
      }
    }

    // Fast deterministic handling when customer declines an optional doc ("nahi" / "not available" / "skip")
    if (
      session.service_id &&
      (session.state === 'SERVICE_SELECTED' || session.state === 'COLLECTING_DOCS') &&
      mediaItems.length === 0 &&
      isOptionalDeclineMessage(combinedText)
    ) {
      const langNow = session.preferred_lang || 'mr';
      const reqState = computeRemainingRequirements(session);
      if (reqState.isComplete) {
        const ackMsg =
          langNow === 'en'
            ? '👍 No problem! We can proceed without the optional document.'
            : '👍 काही हरकत नाही! वैकल्पिक कागदपत्राशिवाय आम्ही प्रक्रिया पुढे नेत आहोत.';
        await safeSendText(sock, jid, ackMsg, phone);
        await triggerTwoStepVerificationAndQr(sock, jid, phone, session, pushName);
        return;
      }
      const ackPrefix =
        langNow === 'en'
          ? '👍 No problem! That optional document is not required.\n\n'
          : '👍 काही हरकत नाही! ते वैकल्पिक कागदपत्र आवश्यक नाही.\n\n';
      const remainingBody = formatRequirementLines(reqState, langNow, false);
      const stillNeededMsg =
        langNow === 'en'
          ? `${ackPrefix}📄 *Still Needed (${session.service_name}):*\n${remainingBody}`
          : `${ackPrefix}📄 *उर्वरित आवश्यक बाबी (${session.service_name}):*\n${remainingBody}`;
      await safeSendText(sock, jid, stillNeededMsg, phone);
      return;
    }

    try {
      textAiResult = await processTextEnquiry({ message: combinedText, session, isStaff: staffSender });
      const lang = textAiResult.detected_language || session.preferred_lang || 'mr';
      const patch = { preferred_lang: lang };
      if (textAiResult.customer_name_if_mentioned) {
        patch.customer_name = textAiResult.customer_name_if_mentioned;
      }
      session = updateSession(phone, patch);

      if (textAiResult.intent === 'RESET_SESSION') {
        session = resetSession(phone);
        if (mediaItems.length === 0) {
          session = updateSession(phone, { menu_step: 'MAIN_MENU' });
          await safeSendText(sock, jid, formatWelcomeMenuMessage(lang), phone);
          return;
        }
      }

      if (textAiResult.intent === 'SELECT_SERVICE' && textAiResult.selected_service_id) {
        const service = getServiceById(textAiResult.selected_service_id);
        if (service) {
          session = updateSession(phone, {
            state: 'SERVICE_SELECTED',
            menu_step: 'NONE',
            service_id: service.service_key,
            service_name: service.name,
            base_fee: service.fee,
            extra_fee: 0,
            extra_reason: null,
            service_fee: service.fee,
            doc_rules: service.doc_rules,
            collected_docs: [],
            extracted_data: {}
          });
        }
      }

      // Merge any required business/shop text details extracted by Gemini (Shop Act / Udyam Aadhaar)
      let extractedTextChanged = false;
      if (textAiResult.extracted_text_fields && session.service_id) {
        const mergedTf = mergeTextFields(
          session.extracted_data,
          textAiResult.extracted_text_fields
        );
        extractedTextChanged = mergedTf.changed;
        if (mergedTf.changed) {
          session = updateSession(phone, { extracted_data: mergedTf.extracted_data });
        }
      }

      // Dynamic ₹300 Sahamati Patra / Rent Agreement Add-on
      if (textAiResult.needs_rent_addon && session.service_id) {
        const prevExtra = Number(session.extra_fee || 0);
        session = applyRentAddon(session);
        if (prevExtra === 0 && mediaItems.length === 0) {
          const service = getServiceById(session.service_id);
          const addonHeader =
            lang === 'en'
              ? `🏠 *Rent / Missing Address Proof Add-on Applied:*\nAbhimex Multiservices will prepare a *Sahamati Patra / Rent Agreement* for *+₹${RENT_ADDON_FEE}*.\n`
              : `🏠 *भाडेकरार / सहमती पत्र सेवा जोडली आहे:*\nतुमच्याकडे लाईट बिल किंवा पत्त्याचा पुरावा नसल्यामुळे अभिमेक्स मल्टीसर्व्हिसेस *सहमती पत्र / भाडे करार* तयार करून देईल (अतिरिक्त शुल्क *+₹${RENT_ADDON_FEE}*).\n`;
          const checklist = service
            ? formatChecklistMessage(service, session, null, lang, false)
            : '';
          await safeSendText(sock, jid, `${addonHeader}\n${checklist}`.trim(), phone);
          return;
        }
      }

      // Pure text-only flow (no media in this 3.5s batch)
      if (mediaItems.length === 0) {
        if (session.state === 'AWAITING_PAYMENT' && isAskingForPaymentQr(combinedText, textAiResult)) {
          await sendPaymentQrPrompt(sock, jid, session);
          return;
        }

        // Handle customer saying an optional doc is unavailable via Gemini detection
        if (
          textAiResult.optional_declined &&
          session.service_id &&
          (session.state === 'SERVICE_SELECTED' || session.state === 'COLLECTING_DOCS')
        ) {
          const reqState = computeRemainingRequirements(session);
          if (reqState.isComplete) {
            const ackMsg =
              lang === 'en'
                ? '👍 No problem! We can proceed without the optional document.'
                : '👍 काही हरकत नाही! वैकल्पिक कागदपत्राशिवाय आम्ही प्रक्रिया पुढे नेत आहोत.';
            await safeSendText(sock, jid, ackMsg, phone);
            await triggerTwoStepVerificationAndQr(sock, jid, phone, session, pushName);
            return;
          }
          const ackPrefix =
            lang === 'en'
              ? '👍 No problem! That optional document is not required.\n\n'
              : '👍 काही हरकत नाही! ते वैकल्पिक कागदपत्र आवश्यक नाही.\n\n';
          const remainingBody = formatRequirementLines(reqState, lang, false);
          await safeSendText(
            sock,
            jid,
            lang === 'en'
              ? `${ackPrefix}📄 *Still Needed (${session.service_name}):*\n${remainingBody}`
              : `${ackPrefix}📄 *उर्वरित आवश्यक बाबी (${session.service_name}):*\n${remainingBody}`,
            phone
          );
          return;
        }

        // If text details completed all remaining requirements for an active doc-collection session -> dispatch QR!
        if (
          session.service_id &&
          (session.state === 'SERVICE_SELECTED' || session.state === 'COLLECTING_DOCS') &&
          textAiResult.intent !== 'SELECT_SERVICE' &&
          textAiResult.intent !== 'CHECK_STATUS'
        ) {
          const reqAfterText = computeRemainingRequirements(session);
          if (reqAfterText.isComplete) {
            await triggerTwoStepVerificationAndQr(sock, jid, phone, session, pushName);
            return;
          }
          if (extractedTextChanged) {
            const service = getServiceById(session.service_id, { includeInactive: true });
            const remainingBody = formatRequirementLines(reqAfterText, lang, false);
            const feeText = formatFeeSummary(session, lang);
            const duration = service?.duration || '7-10 working days';
            await safeSendText(
              sock,
              jid,
              lang === 'en'
                ? `✅ Details saved!\n\n📄 *Still Needed (${session.service_name} — ${feeText}, ${duration}):*\n${remainingBody}`
                : `✅ माहिती नोंदवली आहे!\n\n📄 *उर्वरित आवश्यक बाबी (${session.service_name} — ${feeText}, ${duration}):*\n${remainingBody}`,
              phone
            );
            return;
          }
        }

        if (textAiResult.intent === 'UNLISTED_SERVICE' || (session.menu_step === 'OTHER_SERVICE_PROMPT' && textAiResult.intent !== 'SELECT_SERVICE' && textAiResult.intent !== 'CHECK_STATUS')) {
          session = updateSession(phone, { menu_step: 'NONE' });
          await safeSendText(sock, jid, formatUnlistedServiceMessage(lang), phone);
          return;
        }

        if (textAiResult.intent === 'CHECK_STATUS') {
          session = updateSession(phone, { menu_step: 'NONE' });
          const explicitQuery = textAiResult.lookup_query ? String(textAiResult.lookup_query).trim() : '';

          if (staffSender) {
            if (!explicitQuery) {
              session = updateSession(phone, { awaiting_staff_lookup: true });
              await safeSendText(sock, jid, formatOrderStatusReply([], lang, null, true), phone);
              return;
            }
            session = updateSession(phone, { awaiting_staff_lookup: false });
            const orders = await getOrdersByPhoneOrQuery(explicitQuery, null);
            await safeSendText(
              sock,
              jid,
              formatOrderStatusReply(orders, lang, explicitQuery, true),
              phone
            );
            return;
          }

          const orders = await getOrdersByPhoneOrQuery(explicitQuery, explicitQuery ? null : phone);
          await safeSendText(
            sock,
            jid,
            formatOrderStatusReply(orders, lang, explicitQuery || null, false),
            phone
          );
          return;
        }

        if (textAiResult.intent === 'GREETING_OR_INFO' && session.state === 'IDLE') {
          session = updateSession(phone, { menu_step: 'MAIN_MENU' });
          await safeSendText(sock, jid, formatWelcomeMenuMessage(lang), phone);
          return;
        }

        if (textAiResult.intent === 'SELECT_SERVICE' && session.service_id) {
          const service = getServiceById(session.service_id);
          if (service) {
            await safeSendText(
              sock,
              jid,
              formatChecklistMessage(service, session, null, lang, true),
              phone
            );
            return;
          }
        }

        if (textAiResult.intent === 'STATUS_CHECK' && session.service_id) {
          if (session.state === 'AWAITING_PAYMENT') {
            await sendPaymentQrPrompt(sock, jid, session);
            return;
          }
          const service = getServiceById(session.service_id);
          const reqState = computeRemainingRequirements(session);
          if (service && !reqState.isComplete) {
            await safeSendText(
              sock,
              jid,
              formatChecklistMessage(service, session, null, lang, false),
              phone
            );
            return;
          }
        }

        await safeSendText(sock, jid, textAiResult.reply_message, phone);
        return;
      }
    } catch (err) {
      console.error(`[AI] Text processing error for ${phone}:`, err.message);
      if (mediaItems.length === 0) {
        await safeSendText(sock, jid, buildApiErrorReply(err, session.preferred_lang), phone);
        return;
      }
    }
  }

  // Handle pure unsupported media batch (voice/video/sticker only)
  if (mediaItems.length === 0 && unsupportedCount > 0) {
    const msg =
      session.preferred_lang === 'en'
        ? '🙏 Please send text messages or clear *Document Photos / PDFs* (voice notes, videos, and stickers cannot be processed).'
        : '🙏 कृपया फक्त टेक्स्ट मेसेज किंवा स्पष्ट *कागदपत्रांचे फोटो / PDF* पाठवा (ऑडिओ, व्हिडिओ किंवा स्टिकर्स तपासता येत नाहीत).';
    await safeSendText(sock, jid, msg, phone);
    return;
  }

  if (mediaItems.length === 0) return;

  const lang = session.preferred_lang || 'mr';

  // Step 2: If still IDLE (no service selected yet), send ONE structured dynamic menu reply
  if (session.state === 'IDLE' || !session.service_id) {
    const menuServices = getMenuServices();
    session = updateSession(phone, {
      menu_step: 'SERVICE_MENU',
      menu_service_keys: menuServices.map((s) => s.service_key)
    });
    const intro =
      lang === 'en'
        ? 'Before sending documents, please reply with the number or name of the service you need:'
        : 'कागदपत्रे पाठवण्यापूर्वी कृपया तुम्हाला कोणती सेवा हवी आहे त्याचा क्रमांक किंवा नाव पाठवा:';
    await safeSendText(sock, jid, formatServiceMenuMessage(menuServices, lang, intro), phone);
    return;
  }

  // Step 3: Payment verification batch (auto-resend payment_qr.png on any rejection!)
  if (session.state === 'AWAITING_PAYMENT') {
    const rejections = [];
    for (const item of mediaItems) {
      const saved = await downloadAndSaveMedia(sock, phone, item, session.state);
      if (!saved.ok) {
        rejections.push(
          lang === 'en'
            ? '⚠️ Unsupported or unreadable file. Please send a clear payment screenshot (JPG/PNG/PDF).'
            : '⚠️ अयोग्य फाईल. कृपया पेमेंटचा स्पष्ट स्क्रीनशॉट (JPG/PNG/PDF) पाठवा.'
        );
        continue;
      }
      try {
        const res = await processPaymentReceiptFile(sock, jid, phone, session, saved, pushName);
        if (res.ok) return; // Receipt verified & order confirmed!
        rejections.push(res.message);
      } catch (err) {
        console.error(`[AI] Payment verification error for ${phone}:`, err.message);
        await safeSendText(sock, jid, buildApiErrorReply(err, lang), phone);
        return;
      }
    }

    if (rejections.length > 0) {
      await sendPaymentQrPrompt(sock, jid, session, rejections[rejections.length - 1]);
    }
    return;
  }

  // Step 4: Document collection batch (process all uploaded images/PDFs in this 3.5s burst, send ONE consolidated reply)
  const service = getServiceById(session.service_id, { includeInactive: true });
  const acceptedSummary = [];
  const rejectedSummary = [];
  let earlyPaymentFlag = false;
  let apiErrorOccurred = null;

  for (const item of mediaItems) {
    const saved = await downloadAndSaveMedia(sock, phone, item, session.state);
    if (!saved.ok) {
      rejectedSummary.push(
        lang === 'en'
          ? `File skipped (${saved.errorType === 'TOO_LARGE' ? 'exceeds 20 MB' : 'only JPG/PNG/PDF allowed'})`
          : `फाईल नाकारली (${saved.errorType === 'TOO_LARGE' ? '२० MB पेक्षा मोठी' : 'फक्त फोटो किंवा PDF पाठवा'})`
      );
      continue;
    }

    const reqState = computeRemainingRequirements(session);
    const remainingDocs = reqState.matchableDocs;
    if (remainingDocs.length === 0) break;

    try {
      const docResult = await verifyUploadedDocument({
        filePath: saved.filePath,
        mimeType: saved.normalizedMime,
        caption: saved.caption,
        session,
        remainingDocs
      });

      let finalFileName = saved.fileName;
      let finalFilePath = saved.filePath;
      if (!saved.originalName) {
        const typeSlug = sanitizeFileToken(
          docResult.matched_doc_key || docResult.detected_doc_type,
          'document'
        );
        finalFileName = `${saved.timestamp}_${typeSlug}${saved.ext}`;
        finalFilePath = path.join(saved.customerUploadDir, finalFileName);
        fs.renameSync(saved.filePath, finalFilePath);
      }

      if (docResult.is_payment_screenshot) {
        earlyPaymentFlag = true;
        addCollectedDocument({
          phone,
          service_id: session.service_id,
          doc_key: null,
          detected_doc_type: docResult.detected_doc_type || 'Payment Screenshot (Early)',
          file_name: finalFileName,
          file_path: finalFilePath,
          mime_type: saved.normalizedMime,
          is_clear: docResult.is_clear,
          is_valid: false,
          rejection_reason: 'Sent payment screenshot before completing required documents',
          extracted_data: {}
        });
        continue;
      }

      if (!docResult.is_clear) {
        addCollectedDocument({
          phone,
          service_id: session.service_id,
          doc_key: null,
          detected_doc_type: docResult.detected_doc_type || 'Unclear Document',
          file_name: finalFileName,
          file_path: finalFilePath,
          mime_type: saved.normalizedMime,
          is_clear: false,
          is_valid: false,
          rejection_reason: docResult.quality_issue || 'Blurry or cropped image',
          extracted_data: docResult.extracted_fields || {}
        });
        rejectedSummary.push(
          lang === 'en'
            ? `${docResult.detected_doc_type || 'Image'}: unclear/cropped (${docResult.quality_issue || 'please resend clear photo'})`
            : `${docResult.detected_doc_type || 'फोटो'}: अस्पष्ट आहे (${docResult.quality_issue || 'कृपया स्पष्ट फोटो पाठवा'})`
        );
        continue;
      }

      const validKey = remainingDocs.find((d) => d.key === docResult.matched_doc_key)?.key || null;
      if (!validKey) {
        addCollectedDocument({
          phone,
          service_id: session.service_id,
          doc_key: null,
          detected_doc_type: docResult.detected_doc_type || 'Unmatched Document',
          file_name: finalFileName,
          file_path: finalFilePath,
          mime_type: saved.normalizedMime,
          is_clear: true,
          is_valid: false,
          rejection_reason: 'Does not match remaining required documents',
          extracted_data: docResult.extracted_fields || {}
        });
        rejectedSummary.push(
          lang === 'en'
            ? `${docResult.detected_doc_type}: not needed for ${session.service_name}`
            : `${docResult.detected_doc_type}: ${session.service_name} साठी आवश्यक यादीशी जुळत नाही`
        );
        continue;
      }

      // Accepted & verified!
      addCollectedDocument({
        phone,
        service_id: session.service_id,
        doc_key: validKey,
        detected_doc_type: docResult.detected_doc_type,
        file_name: finalFileName,
        file_path: finalFilePath,
        mime_type: saved.normalizedMime,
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
          file_name: finalFileName,
          file_path: finalFilePath,
          verified_at: new Date().toISOString()
        }
      ];

      const updatedExtracted = mergeExtractedData(
        session.extracted_data,
        docResult.extracted_fields || {},
        validKey
      );
      const nextReqState = computeRemainingRequirements({
        ...session,
        collected_docs: updatedCollected,
        extracted_data: updatedExtracted
      });

      session = updateSession(phone, {
        state: nextReqState.isComplete ? 'AWAITING_PAYMENT' : 'COLLECTING_DOCS',
        customer_name: updatedExtracted.full_name || session.customer_name || pushName,
        collected_docs: updatedCollected,
        extracted_data: updatedExtracted
      });

      acceptedSummary.push(lang === 'en' ? matchedReq?.label : matchedReq?.label_mr || matchedReq?.label);
    } catch (err) {
      console.error(`[AI] Document verification error for ${phone}:`, err.message);
      apiErrorOccurred = err;
      break;
    }
  }

  if (apiErrorOccurred && acceptedSummary.length === 0 && rejectedSummary.length === 0) {
    await safeSendText(sock, jid, buildApiErrorReply(apiErrorOccurred, lang), phone);
    return;
  }

  const finalReq = computeRemainingRequirements(session);

  // Two-Step Sequential Document Verification & Payment QR Dispatch
  if (finalReq.isComplete) {
    await triggerTwoStepVerificationAndQr(sock, jid, phone, session, pushName);
    return;
  }

  // Otherwise build ONE consolidated status reply for the entire batch (never include optional docs here)
  const parts = [];
  if (acceptedSummary.length > 0) {
    parts.push(
      lang === 'en'
        ? `✅ *Verified Documents:*\n${acceptedSummary.map((x) => `• ${x}`).join('\n')}`
        : `✅ *तपासलेली कागदपत्रे:*\n${acceptedSummary.map((x) => `• ${x}`).join('\n')}`
    );
  }
  if (rejectedSummary.length > 0) {
    parts.push(
      lang === 'en'
        ? `⚠️ *Could Not Accept:*\n${rejectedSummary.map((x) => `• ${x}`).join('\n')}`
        : `⚠️ *खालील फाईल्स स्वीकारता आल्या नाहीत:*\n${rejectedSummary.map((x) => `• ${x}`).join('\n')}`
    );
  }
  if (earlyPaymentFlag) {
    parts.push(
      lang === 'en'
        ? 'ℹ️ Please upload the remaining documents first before sending payment.'
        : 'ℹ️ कृपया पेमेंट करण्यापूर्वी उर्वरित कागदपत्रे पाठवा.'
    );
  }

  const remainingBody = formatRequirementLines(finalReq, lang, false);
  const feeText = formatFeeSummary(session, lang);
  const duration = service?.duration || '7-10 working days';

  parts.push(
    lang === 'en'
      ? `📄 *Still Needed (${session.service_name} — ${feeText}, ${duration}):*\n${remainingBody}`
      : `📄 *उर्वरित आवश्यक कागदपत्रे (${session.service_name} — ${feeText}, ${duration}):*\n${remainingBody}`
  );

  await safeSendText(sock, jid, parts.join('\n\n'), phone);
}

function bufferIncomingMessage(sock, envelope) {
  const remoteJid = envelope?.key?.remoteJid;
  if (!remoteJid) return;
  if (envelope.key.fromMe) return;
  if (isJidGroup(remoteJid) || isJidBroadcast(remoteJid) || remoteJid === 'status@broadcast') return;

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
  const isUnsupportedMedia =
    !hasMedia &&
    !text &&
    Boolean(unwrapped.audioMessage || unwrapped.videoMessage || unwrapped.stickerMessage);

  if (!hasMedia && !text && !isUnsupportedMedia) return;

  let batch = pendingBatches.get(phone);
  if (!batch) {
    batch = { jid: remoteJid, pushName, items: [], timer: null };
    pendingBatches.set(phone, batch);
  } else {
    clearTimeout(batch.timer);
    batch.jid = remoteJid;
    if (pushName) batch.pushName = pushName;
  }

  batch.items.push({ envelope, unwrapped, hasMedia, text, isUnsupportedMedia });

  batch.timer = setTimeout(() => {
    const flushed = pendingBatches.get(phone);
    pendingBatches.delete(phone);
    if (!flushed) return;

    enqueueForCustomer(phone, async () => {
      await processCustomerBatch(sock, flushed.jid, phone, flushed.items, flushed.pushName);
    }).catch((err) => {
      console.error(`[WA] Batch processing error for ${phone}:`, err);
    });
  }, DEBOUNCE_MS);
}

function normalizePairingDigits(rawPhone) {
  let digits = sanitizePhone(rawPhone);
  if (digits.length === 10) {
    digits = `91${digits}`;
  }
  return digits;
}

function formatPairingCode(code) {
  const clean = String(code || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return clean.match(/.{1,4}/g)?.join('-') || clean;
}

/**
 * Requests an 8-character WhatsApp Pairing Code for the given phone number.
 * Starts/resets an unregistered socket automatically if logged out or disconnected.
 */
export async function requestPairingCode(phoneNumber) {
  const cleanDigits = normalizePairingDigits(phoneNumber);
  if (cleanDigits.length < 11 || cleanDigits.length > 15) {
    throw new Error('Please enter a valid 10-digit Indian mobile number or international digits (e.g. 918605192561).');
  }

  if (botState.status === 'connected') {
    throw new Error('WhatsApp is already connected. Logout first before pairing a new device.');
  }

  pendingPairingPhone = cleanDigits;

  if (!activeSock || botState.status === 'logged_out' || botState.status === 'disconnected') {
    await logoutAndResetWhatsApp({ skipLogoutCall: true });
  }

  // Wait up to 10s for socket to initialize & reach unregistered QR-ready state
  for (let i = 0; i < 40; i++) {
    if (botState.status === 'connected') {
      throw new Error('WhatsApp connected while waiting for pairing code.');
    }
    if (botState.pairingCode && pendingPairingPhone === cleanDigits) {
      return { pairingCode: botState.pairingCode, phone: cleanDigits };
    }
    if (activeSock && !activeSock.authState?.creds?.registered && (botState.qrDataUrl || botState.status === 'qr_ready')) {
      try {
        const code = await activeSock.requestPairingCode(cleanDigits);
        const formatted = formatPairingCode(code);
        setBotState({
          status: 'pairing_ready',
          pairingCode: formatted,
          lastError: null
        });
        console.log(`\n[WA] Pairing Code for +${cleanDigits}: ${formatted}\n`);
        return { pairingCode: formatted, phone: cleanDigits };
      } catch (err) {
        console.error('[WA] requestPairingCode error:', err.message);
        throw new Error(`Failed to generate pairing code: ${err.message}`);
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  throw new Error('WhatsApp socket is not ready yet for pairing. Try resetting session and retrying.');
}

/**
 * Properly logs out the Baileys socket, clears auth_info safely, and starts a fresh QR/pairing session.
 */
export async function logoutAndResetWhatsApp({ skipLogoutCall = false } = {}) {
  currentSocketGen += 1;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectAttempts = 0;
  pairingRequested = false;

  const sockToClose = activeSock;
  activeSock = null;

  if (sockToClose) {
    if (!skipLogoutCall && botState.status === 'connected') {
      try {
        await Promise.race([
          sockToClose.logout(),
          new Promise((resolve) => setTimeout(resolve, 3000))
        ]);
      } catch (err) {
        console.warn('[WA] Logout warning (continuing reset):', err.message);
      }
    }
    try {
      sockToClose.end?.(undefined);
    } catch {
      // ignore close errors
    }
    try {
      sockToClose.ws?.close?.();
    } catch {
      // ignore ws close errors
    }
  }

  try {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  } catch (err) {
    console.warn('[WA] Auth dir cleanup warning:', err.message);
  }
  fs.mkdirSync(AUTH_DIR, { recursive: true });

  setBotState({
    status: process.env.SKIP_WA_BOT === 'true' ? 'disconnected' : 'connecting',
    connectedPhone: null,
    connectedName: null,
    qrDataUrl: null,
    pairingCode: null,
    lastError: null
  });

  if (process.env.SKIP_WA_BOT !== 'true') {
    startWhatsAppBot().catch((err) => {
      console.error('[WA] Restart after reset failed:', err.message);
      setBotState({ status: 'disconnected', lastError: err.message });
    });
  }

  return getWhatsAppStatus();
}

let nightlySchedulerTimer = null;

/**
 * Generates today's Excel (.xlsx) report and dispatches it to OWNER_PHONE over WhatsApp.
 */
export async function sendDailyReportToOwner(dateStr = getTodayIstDate(), sockOverride = null) {
  const sock = sockOverride || activeSock;
  if (!sock) {
    return { sent: false, reason: 'WhatsApp socket is not active' };
  }
  const ownerPhone = sanitizePhone(process.env.OWNER_PHONE || '918605192561');
  if (!ownerPhone) {
    return { sent: false, reason: 'OWNER_PHONE not configured' };
  }

  const report = generateDailyOrdersExcel(dateStr);
  const ownerJid = `${ownerPhone}@s.whatsapp.net`;
  const caption =
    `📊 *Abhimex WhatsApp Bot — आजचा दैनिक अहवाल (${report.dateStr})*\n` +
    `• एकूण ऑर्डर्स: ${report.totalOrders}\n` +
    `• एकूण जमा रक्कम: ₹${report.totalPaid}`;

  const docBuffer = fs.readFileSync(report.filePath);
  await sock.sendMessage(ownerJid, {
    document: docBuffer,
    fileName: report.fileName,
    mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    caption
  });

  logMessage(ownerPhone, 'out', 'document', `[DAILY_REPORT] ${report.fileName}`);
  setBotMeta('last_daily_report_date', report.dateStr);
  return { sent: true, report };
}

function getCurrentIstHourMinute() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(new Date());
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return { hour, minute };
}

/**
 * Starts the 8:30 PM (20:30 IST) daily report scheduler (idempotent across reconnects).
 */
export function startNightlyReportScheduler() {
  if (nightlySchedulerTimer) return;
  nightlySchedulerTimer = setInterval(async () => {
    try {
      if (!activeSock || botState.status !== 'connected') return;
      const { hour, minute } = getCurrentIstHourMinute();
      if (hour < 20 || (hour === 20 && minute < 30)) return;

      const todayIst = getTodayIstDate();
      if (getBotMeta('last_daily_report_date') === todayIst) return;

      const res = await sendDailyReportToOwner(todayIst);
      if (res.sent) {
        console.log(`[Scheduler] Sent nightly Excel report (${res.report.fileName}) to OWNER_PHONE.`);
      }
    } catch (err) {
      console.error('[Scheduler] Nightly Excel report error:', err.message);
    }
  }, 60_000);
}

/**
 * Starts the Baileys WhatsApp connection with persistent auth_info, QR/Pairing support,
 * and automatic reconnection.
 */
export async function startWhatsAppBot() {
  startNightlyReportScheduler();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const gen = ++currentSocketGen;

  fs.mkdirSync(AUTH_DIR, { recursive: true });
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  await ensurePaymentQr();

  setBotState({ status: 'connecting', lastError: null });

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  if (gen !== currentSocketGen) return null;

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
    if (gen !== currentSocketGen) return;

    const { connection, lastDisconnect, qr } = update;
    const pairingPhone = pendingPairingPhone || normalizePairingDigits(process.env.PAIRING_PHONE || '');

    if (qr) {
      let dataUrl = null;
      try {
        dataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
      } catch {
        dataUrl = null;
      }

      if (pairingPhone && !state.creds.registered && !pairingRequested) {
        pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(pairingPhone);
          const formatted = formatPairingCode(code);
          setBotState({
            status: 'pairing_ready',
            pairingCode: formatted,
            qrDataUrl: dataUrl,
            lastError: null
          });
          console.log(`\n[WA] Pairing Code for +${pairingPhone}: ${formatted}`);
          console.log('[WA] Enter this code on your phone: WhatsApp -> Linked Devices -> Link with phone number.\n');
        } catch (err) {
          console.error('[WA] Pairing code request failed, falling back to QR:', err.message);
          setBotState({ status: 'qr_ready', qrDataUrl: dataUrl });
        }
      } else {
        if (!pairingPhone) {
          console.log('\n[WA] Scan this QR code with WhatsApp (Linked Devices):');
          qrcodeTerminal.generate(qr, { small: true });
        }
        setBotState({
          status: botState.pairingCode ? 'pairing_ready' : 'qr_ready',
          qrDataUrl: dataUrl,
          lastError: null
        });
      }
    }

    if (connection === 'open') {
      reconnectAttempts = 0;
      pendingPairingPhone = '';
      const myPhone = sanitizePhone(sock.user?.id || '');
      const myName = sock.user?.name || state.creds?.me?.name || null;
      setBotState({
        status: 'connected',
        connectedPhone: myPhone || null,
        connectedName: myName,
        qrDataUrl: null,
        pairingCode: null,
        lastError: null
      });
      console.log(`[WA] Connected as +${myPhone || 'unknown'}${myName ? ` (${myName})` : ''}`);
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errMsg = lastDisconnect?.error?.message || `Disconnect code ${statusCode || 'unknown'}`;
      console.warn(`[WA] Connection closed: ${errMsg}`);

      if (statusCode === DisconnectReason.loggedOut) {
        setBotState({
          status: 'logged_out',
          connectedPhone: null,
          connectedName: null,
          qrDataUrl: null,
          pairingCode: null,
          lastError: 'Session logged out. Click "Generate New QR / Reset Session" to re-link.'
        });
        console.error('[WA] Logged out from WhatsApp. Reset session from dashboard or delete ./auth_info.');
        return;
      }

      reconnectAttempts += 1;
      const delayMs = Math.min(2000 * Math.pow(1.5, reconnectAttempts - 1), 15000);
      setBotState({
        status: 'disconnected',
        connectedPhone: null,
        connectedName: null,
        lastError: errMsg
      });
      console.log(`[WA] Reconnecting in ${Math.round(delayMs / 1000)}s (attempt ${reconnectAttempts})...`);
      reconnectTimer = setTimeout(() => {
        if (gen !== currentSocketGen) return;
        startWhatsAppBot().catch((err) => {
          console.error('[WA] Reconnect error:', err.message);
        });
      }, delayMs);
    }
  });

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (gen !== currentSocketGen || type !== 'notify') return;
    for (const msg of messages) {
      try {
        bufferIncomingMessage(sock, msg);
      } catch (err) {
        console.error('[WA] Buffering message error:', err);
      }
    }
  });

  return sock;
}

export function getActiveSocket() {
  return activeSock;
}
