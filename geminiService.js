import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI, Type } from '@google/genai';

const SERVICES_PATH = path.resolve('./services.json');

let cachedServicesMtime = 0;
let cachedCatalog = null;

/**
 * Loads services.json and reloads automatically if modified on disk.
 */
export function loadCatalog() {
  const stat = fs.statSync(SERVICES_PATH);
  if (!cachedCatalog || stat.mtimeMs !== cachedServicesMtime) {
    const raw = fs.readFileSync(SERVICES_PATH, 'utf8');
    cachedCatalog = JSON.parse(raw);
    cachedServicesMtime = stat.mtimeMs;
  }
  return cachedCatalog;
}

export function getServicesList() {
  return loadCatalog().services || [];
}

export function getServiceById(serviceId) {
  if (!serviceId) return null;
  return getServicesList().find((s) => s.id === serviceId) || null;
}

function getModelName() {
  return process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite';
}

function getClient() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'your_gemini_api_key_here') {
    const err = new Error('GEMINI_API_KEY is not configured in .env');
    err.code = 'MISSING_API_KEY';
    throw err;
  }
  return new GoogleGenAI({ apiKey });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractJsonFromText(text) {
  if (!text) throw new Error('Empty model response');
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const match = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (match) {
      return JSON.parse(match[1].trim());
    }
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }
    throw new Error(`Invalid JSON from model: ${trimmed.slice(0, 200)}`);
  }
}

/**
 * Calls `ai.models.generateContent` with structured JSON schema enforcement,
 * fast thinkingBudget=0 config, and at most 1 fast 1-second retry on transient errors.
 */
async function callGeminiStructured({ systemInstruction, contents, responseSchema }) {
  const ai = getClient();
  const model = getModelName();
  const thinkingConfig = model.startsWith('gemini-2.5')
    ? { thinkingBudget: 0 }
    : { thinkingLevel: 'MINIMAL' };

  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents,
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          responseSchema,
          temperature: 0.2,
          thinkingConfig
        }
      });

      return extractJsonFromText(response.text);
    } catch (err) {
      lastError = err;
      console.error(`[Gemini API Error] (model=${model}, attempt=${attempt + 1}):`, err);

      const status = err?.status || err?.code;
      const msg = String(err?.message || '');
      const isRetryable =
        status === 429 ||
        status === 503 ||
        status === 500 ||
        /rate|quota|temporar|timeout|ECONNRESET|ETIMEDOUT/i.test(msg);

      if (!isRetryable || attempt === 1) {
        break;
      }
      await sleep(1000);
    }
  }

  throw lastError;
}

function buildMediaPart(filePath, mimeType) {
  const fileBuffer = fs.readFileSync(filePath);
  return {
    inlineData: {
      mimeType: mimeType || 'image/jpeg',
      data: fileBuffer.toString('base64')
    }
  };
}

/**
 * Analyzes customer text messages for language, intent, and service detection.
 * Uses an ultra-compact prompt when the session is IDLE/NEW for 1-2s replies.
 */
export async function processTextEnquiry({ message, session }) {
  const catalog = loadCatalog();
  const isNewSession = session.state === 'IDLE' && !session.service_id;

  const compactServices = catalog.services
    .map((s) => `${s.id}: ${s.name} / ${s.name_mr} (₹${s.fee})`)
    .join('\n');

  let systemInstruction;
  if (isNewSession) {
    systemInstruction = `WhatsApp assistant for ${catalog.business.name} (${catalog.business.location}).
Services:\n${compactServices}
Rules:
- Reply in Marathi (Devanagari) if user writes Marathi/Roman-Marathi or ambiguous greeting ("Hi","Hello","Namaskar"); reply in English if user writes clear English.
- If user greets or asks services, welcome them warmly and list the 6 services with fees.
- If user asks for a specific service, set intent="SELECT_SERVICE" and selected_service_id to its exact id.
- Be concise and WhatsApp-friendly.`;
  } else {
    const remainingDocs = (session.required_docs || [])
      .filter((reqDoc) => !(session.collected_docs || []).some((c) => c.doc_key === reqDoc.key))
      .map((d) => d.label);

    systemInstruction = `WhatsApp assistant for ${catalog.business.name} (${catalog.business.location}).
Services:\n${compactServices}
Session: state=${session.state}, service=${session.service_name || 'None'} (${session.service_id || 'None'}, ₹${session.service_fee || 0}), remaining_docs=${JSON.stringify(remainingDocs)}, lang=${session.preferred_lang || 'mr'}.
Rules:
- Match customer language ("mr" Marathi Devanagari or "en" English).
- Intents: SELECT_SERVICE (set selected_service_id), GREETING_OR_INFO, STATUS_CHECK, RESET_SESSION (cancel/restart), GENERAL_QUERY.
- Never invent fees or services outside the list. Keep reply concise.`;
  }

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      detected_language: { type: Type.STRING, enum: ['mr', 'en'] },
      intent: {
        type: Type.STRING,
        enum: ['GREETING_OR_INFO', 'SELECT_SERVICE', 'STATUS_CHECK', 'RESET_SESSION', 'GENERAL_QUERY']
      },
      selected_service_id: {
        type: Type.STRING,
        nullable: true,
        description: 'Exact service id from catalog if selected, else null.'
      },
      customer_name_if_mentioned: {
        type: Type.STRING,
        nullable: true
      },
      reply_message: {
        type: Type.STRING,
        description: 'Polite WhatsApp reply in Marathi (Devanagari) or English.'
      }
    },
    required: [
      'detected_language',
      'intent',
      'selected_service_id',
      'customer_name_if_mentioned',
      'reply_message'
    ]
  };

  return callGeminiStructured({
    systemInstruction,
    contents: [{ text: `Customer message: "${message}"` }],
    responseSchema
  });
}

/**
 * Uses Gemini Vision to classify, verify clarity, match against remaining required docs,
 * and extract citizen KYC fields from an uploaded Image or PDF.
 */
export async function verifyUploadedDocument({ filePath, mimeType, caption, session, remainingDocs }) {
  const lang = session.preferred_lang || 'mr';
  const mediaPart = buildMediaPart(filePath, mimeType);

  const systemInstruction = `Document verification AI for Abhimex Multiservices (Dhayari, Pune).
Service: "${session.service_name || 'citizen service'}".
Remaining required docs: ${JSON.stringify(remainingDocs.map((d) => ({ key: d.key, label: d.label, hints: d.hints })))}
Tasks:
1. Check is_clear (false if blurry, cut off, dark, or unreadable; explain in quality_issue).
2. Identify detected_doc_type (e.g. "Aadhaar Card", "PAN Card", "Electricity Bill", "Ration Card", "School Leaving Certificate", "Salary Slip", "Passport Size Photo", "UPI Payment Screenshot", "Unknown").
3. Set is_payment_screenshot=true if this is a UPI payment receipt.
4. Set matched_doc_key to ONE key from remaining required docs if clear & matching, else null. For Rent Agreement Aadhaar slots, use caption ("${caption || ''}") or pick first remaining Aadhaar slot.
5. Extract full_name, id_number, dob, address (null if absent).
6. Write polite reply_message in ${lang === 'en' ? 'English' : 'Marathi (Devanagari)'}.`;

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      is_clear: { type: Type.BOOLEAN },
      detected_doc_type: { type: Type.STRING },
      is_payment_screenshot: { type: Type.BOOLEAN },
      matched_doc_key: { type: Type.STRING, nullable: true },
      quality_issue: { type: Type.STRING, nullable: true },
      extracted_fields: {
        type: Type.OBJECT,
        properties: {
          full_name: { type: Type.STRING, nullable: true },
          id_number: { type: Type.STRING, nullable: true },
          dob: { type: Type.STRING, nullable: true },
          address: { type: Type.STRING, nullable: true }
        },
        required: ['full_name', 'id_number', 'dob', 'address']
      },
      reply_message: { type: Type.STRING }
    },
    required: [
      'is_clear',
      'detected_doc_type',
      'is_payment_screenshot',
      'matched_doc_key',
      'quality_issue',
      'extracted_fields',
      'reply_message'
    ]
  };

  const promptText = caption
    ? `Customer caption: "${caption}". Verify clarity, classify document, match remaining required key, and extract fields.`
    : 'Verify clarity, classify document, match remaining required key, and extract fields.';

  return callGeminiStructured({
    systemInstruction,
    contents: [mediaPart, { text: promptText }],
    responseSchema
  });
}

/**
 * Uses Gemini Vision to validate a UPI payment screenshot/PDF, verify exact service fee,
 * and extract the 12-digit UTR number and payment app.
 */
export async function verifyPaymentScreenshot({ filePath, mimeType, expectedAmount, session }) {
  const lang = session.preferred_lang || 'mr';
  const mediaPart = buildMediaPart(filePath, mimeType);

  const systemInstruction = `UPI payment verification AI for Abhimex Multiservices. Expected fee: ₹${expectedAmount} for "${session.service_name}".
Verify:
1. is_valid_upi_receipt=true ONLY if completed/successful UPI receipt (reject Pending/Failed/QR/random photos).
2. payment_status: SUCCESS | PENDING | FAILED | NOT_A_RECEIPT.
3. paid_amount: numeric INR amount or null.
4. amount_matches: true only if paid_amount >= ${expectedAmount}.
5. utr_number: 12-digit numeric UTR / UPI Ref No / Transaction ID (digits only), or null.
6. payment_app: GPay | PhonePe | Paytm | BHIM | Other | null.
7. Polite reply_message in ${lang === 'en' ? 'English' : 'Marathi (Devanagari)'}.`;

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      is_valid_upi_receipt: { type: Type.BOOLEAN },
      payment_status: {
        type: Type.STRING,
        enum: ['SUCCESS', 'PENDING', 'FAILED', 'NOT_A_RECEIPT']
      },
      paid_amount: { type: Type.NUMBER, nullable: true },
      amount_matches: { type: Type.BOOLEAN },
      utr_number: { type: Type.STRING, nullable: true },
      payment_app: {
        type: Type.STRING,
        nullable: true,
        enum: ['GPay', 'PhonePe', 'Paytm', 'BHIM', 'Other']
      },
      rejection_reason: { type: Type.STRING, nullable: true },
      reply_message: { type: Type.STRING }
    },
    required: [
      'is_valid_upi_receipt',
      'payment_status',
      'paid_amount',
      'amount_matches',
      'utr_number',
      'payment_app',
      'rejection_reason',
      'reply_message'
    ]
  };

  return callGeminiStructured({
    systemInstruction,
    contents: [mediaPart, { text: `Verify this UPI receipt for ₹${expectedAmount} and extract 12-digit UTR.` }],
    responseSchema
  });
}
