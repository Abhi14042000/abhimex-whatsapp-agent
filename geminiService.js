import fs from 'node:fs';
import { GoogleGenAI, Type } from '@google/genai';
import {
  DEFAULT_TENANT_ID,
  getAllActiveServices,
  getRecentMessageLogs,
  getServiceByKey,
  getServices,
  getTenantById
} from './db.js';

export function getServicesList(options = {}) {
  const tenantId = options.tenantId || DEFAULT_TENANT_ID;
  return options.includeInactive ? getServices({ ...options, tenantId }) : getAllActiveServices(tenantId);
}

export function getServiceById(serviceKey, options = {}) {
  return getServiceByKey(serviceKey, options);
}

function getModelName() {
  return process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite';
}

export function resolveTenantApiKey(tenant = null) {
  if (tenant?.api_mode === 'byok' && tenant?.byok_gemini_key) {
    const cleanKey = String(tenant.byok_gemini_key).trim();
    if (cleanKey) {
      return cleanKey;
    }
  }
  return null;
}

export function hasValidGeminiKey(tenant = null) {
  const apiKey = resolveTenantApiKey(tenant) || process.env.GEMINI_API_KEY?.trim() || '';
  return Boolean(apiKey && apiKey !== 'your_gemini_api_key_here');
}

function getClient(apiKeyOverride = null) {
  const apiKey = apiKeyOverride?.trim() || process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'your_gemini_api_key_here') {
    const err = new Error('GEMINI_API_KEY is not configured');
    err.code = 'MISSING_API_KEY';
    throw err;
  }
  return new GoogleGenAI({ apiKey });
}

function extractShortGeminiError(err) {
  const raw = String(err?.message || err || 'Gemini key verification failed').trim();
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.error?.message) {
      const status = parsed?.error?.status ? `${parsed.error.status}: ` : '';
      return `${status}${parsed.error.message}`.slice(0, 180);
    }
  } catch {
    // not raw JSON
  }
  const statusMatch = raw.match(/\b(API_KEY_INVALID|PERMISSION_DENIED|RESOURCE_EXHAUSTED|UNAUTHENTICATED)\b/i);
  const msgMatch = raw.match(/"message"\s*:\s*"([^"]+)"/);
  if (msgMatch?.[1]) {
    return (statusMatch ? `${statusMatch[1]}: ${msgMatch[1]}` : msgMatch[1]).slice(0, 180);
  }
  return raw.slice(0, 180);
}

export async function testGeminiApiKey(apiKey) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    return { ok: false, error: 'Please paste a Gemini API key or save one first.' };
  }
  try {
    const ai = new GoogleGenAI({ apiKey: cleanKey });
    const model = getModelName();
    const res = await ai.models.generateContent({
      model,
      contents: [{ text: 'Reply OK' }],
      config: { maxOutputTokens: 16, temperature: 0 }
    });
    return { ok: true, model, sample: String(res.text || 'OK').trim().slice(0, 60) };
  } catch (err) {
    return { ok: false, error: extractShortGeminiError(err) };
  }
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

const QUOTA_ALERT_COOLDOWN_MS = 60 * 60 * 1000; // max 1 owner alert per 60 minutes per tenant
const quotaAlertTimes = new Map();
let quotaAlertHandler = null;

export function setQuotaAlertHandler(handlerFn) {
  quotaAlertHandler = typeof handlerFn === 'function' ? handlerFn : null;
}

export function isQuotaExceededError(err) {
  const status = err?.status || err?.code;
  const msg = String(err?.message || '');
  return Boolean(
    err?.isQuotaExceeded ||
      status === 429 ||
      /429|RESOURCE_EXHAUSTED|quota exceeded|rateLimitExceeded/i.test(msg)
  );
}

export async function triggerQuotaAlertIfDue(err, tenantId = DEFAULT_TENANT_ID) {
  if (!isQuotaExceededError(err)) return false;
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const now = Date.now();
  const lastAt = quotaAlertTimes.get(tid) || 0;
  if (now - lastAt < QUOTA_ALERT_COOLDOWN_MS) {
    return false;
  }
  quotaAlertTimes.set(tid, now);
  if (quotaAlertHandler) {
    try {
      await quotaAlertHandler(err, tid);
    } catch (cbErr) {
      console.error(`[Quota Alert][${tid}] Failed dispatching owner alert:`, cbErr.message);
    }
  }
  return true;
}

/**
 * Calls `ai.models.generateContent` with structured JSON schema enforcement,
 * minimal thinking latency, and at most 1 fast 1-second retry on transient errors.
 */
async function callGeminiStructured({
  systemInstruction,
  contents,
  responseSchema,
  apiKeyOverride = null,
  tenantId = DEFAULT_TENANT_ID
}) {
  const ai = getClient(apiKeyOverride);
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
      console.error(`[Gemini API Error][${tenantId}] (model=${model}, attempt=${attempt + 1}):`, err);

      const status = err?.status || err?.code;
      const msg = String(err?.message || '');
      const quotaHit = isQuotaExceededError(err);
      if (quotaHit) {
        err.isQuotaExceeded = true;
        // Daily / hard quota 429s do not clear in 1 second; fail fast and alert owner
        if (/daily|RESOURCE_EXHAUSTED|quota/i.test(msg)) {
          break;
        }
      }

      const isRetryable =
        status === 429 ||
        status === 503 ||
        status === 500 ||
        /rate|temporar|timeout|ECONNRESET|ETIMEDOUT/i.test(msg);

      if (!isRetryable || attempt === 1) {
        break;
      }
      await sleep(1000);
    }
  }

  if (isQuotaExceededError(lastError)) {
    lastError.isQuotaExceeded = true;
    await triggerQuotaAlertIfDue(lastError, tenantId);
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

export function getTodayIstDate() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

export function getConfiguredMerchantInfo(tenant = null) {
  const isDefault = !tenant || tenant.id === DEFAULT_TENANT_ID;
  if (!isDefault) {
    const names = [tenant.business_name, tenant.owner_name].filter(Boolean);
    return {
      merchantName: names.join(', ') || 'Service Center',
      merchantUpi: String(tenant.upi_id || '').trim(),
      bankDetails: ''
    };
  }

  const merchantName =
    process.env.MERCHANT_NAME?.trim() ||
    'Abhimex Multiservices, Gaikwad Abhishek, Abhishek Ramlal Gaikwad';
  const rawUpi =
    String(tenant?.upi_id || '').trim() ||
    process.env.MERCHANT_UPI_ID?.trim() ||
    process.env.UPI_ID?.trim() ||
    '';
  const merchantUpi = rawUpi && rawUpi !== 'yourupi@bank' ? rawUpi : '';
  const bankDetails = process.env.BANK_DETAILS?.trim() || '';
  return { merchantName, merchantUpi, bankDetails };
}

/**
 * Case-insensitive, token-set matching for merchant names & UPI IDs (supports multi-tenant branding).
 */
export function verifyMerchantReceiver(receiverName, receiverUpi, tenant = null) {
  const isDefault = !tenant || tenant.id === DEFAULT_TENANT_ID;
  const configuredNames = isDefault
    ? String(process.env.MERCHANT_NAME || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const allowedNames = Array.from(
    new Set(
      isDefault
        ? [
            ...configuredNames,
            tenant?.business_name,
            tenant?.owner_name,
            'Abhimex Multiservices',
            'Gaikwad Abhishek',
            'Abhishek Ramlal Gaikwad'
          ].filter(Boolean)
        : [tenant.business_name, tenant.owner_name].filter(Boolean)
    )
  );

  const normalizeText = (str) =>
    String(str || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const normReceiverName = normalizeText(receiverName);
  const receiverTokens = new Set(normReceiverName.split(' ').filter((t) => t.length >= 2));

  const normReceiverUpi = String(receiverUpi || '').trim().toLowerCase();
  const isMaskedUpi = normReceiverUpi.includes('*') || normReceiverUpi.includes('xxx');

  const rawUpis = isDefault
    ? [tenant?.upi_id, process.env.MERCHANT_UPI_ID].filter(Boolean).join(',')
    : String(tenant?.upi_id || '');
  const allowedUpis = rawUpis
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((u) => Boolean(u) && u !== 'yourupi@bank');

  let upiMatched = false;
  if (allowedUpis.length > 0 && normReceiverUpi && !isMaskedUpi) {
    upiMatched = allowedUpis.includes(normReceiverUpi);
  }

  let nameMatched = false;
  if (normReceiverName) {
    for (const candidate of allowedNames) {
      const normCandidate = normalizeText(candidate);
      if (!normCandidate) continue;
      if (normReceiverName.includes(normCandidate) || normCandidate.includes(normReceiverName)) {
        nameMatched = true;
        break;
      }
      const candidateTokens = normCandidate.split(' ').filter((t) => t.length >= 2);
      if (candidateTokens.length > 0 && candidateTokens.every((t) => receiverTokens.has(t))) {
        nameMatched = true;
        break;
      }
    }
  }

  if (upiMatched || nameMatched) {
    return { ok: true };
  }

  return {
    ok: false,
    reason: receiverName || receiverUpi
      ? `Wrong receiver "${receiverName || 'Unknown'}"${receiverUpi ? ` (${receiverUpi})` : ''}`
      : 'Receiver name/UPI missing on receipt'
  };
}

/**
 * Analyzes customer text messages using active services loaded dynamically from SQLite.
 * Passes exact MERCHANT_NAME, MERCHANT_UPI_ID, and BANK_DETAILS so Gemini never hallucinates fake UPI IDs.
 */
export async function processTextEnquiry({ message, session, isStaff = false, tenant = null }) {
  const tenantId = tenant?.id || session?.tenant_id || DEFAULT_TENANT_ID;
  const resolvedTenant = tenant || getTenantById(tenantId);
  const bizName = resolvedTenant?.business_name || 'Abhimex Multiservices';
  const bizAddress = resolvedTenant?.office_address || 'Dhayari, Pune';
  const activeServices = getAllActiveServices(tenantId);
  const isNewSession = session.state === 'IDLE' && !session.service_id;
  const { merchantName, merchantUpi, bankDetails } = getConfiguredMerchantInfo(resolvedTenant);
  const apiKeyOverride = resolveTenantApiKey(resolvedTenant);

  const formatServiceDocsSummary = (s) => {
    const rules = s.doc_rules || { mandatory: s.required_docs || [], any_of: [], optional: [], required_text_fields: [] };
    const parts = [];
    if (rules.mandatory?.length) {
      parts.push(`Mandatory: [${rules.mandatory.map((d) => d.label).join(', ')}]`);
    }
    if (rules.any_of?.length) {
      rules.any_of.forEach((grp, idx) => {
        parts.push(`OR-Group-${idx + 1} (Any 1): [${grp.map((d) => d.label).join(' OR ')}]`);
      });
    }
    if (rules.optional?.length) {
      parts.push(`Optional (If available, never demand): [${rules.optional.map((d) => d.label).join(', ')}]`);
    }
    if (rules.required_text_fields?.length) {
      parts.push(`Required Text Details: [${rules.required_text_fields.map((d) => d.label).join(', ')}]`);
    }
    return parts.join(' | ');
  };

  const catalogLines = activeServices
    .map((s) => {
      return `- ${s.service_key}: ${s.name} (${s.name_mr}) | Fee: ₹${s.fee} | Duration: ${s.duration} | ${formatServiceDocsSummary(s)}${s.notes ? ` | Note: ${s.notes}` : ''}`;
    })
    .join('\n');

  const paymentAntiHallucinationRule =
    `STRICT PAYMENT DETAILS RULE (NEVER HALLUCINATE):
- NEVER invent or guess a fake UPI ID like "abhimex@upi" or "abhimexmultiservices@upi".
- Allowed Merchant Name(s): ${merchantName}
- Official Merchant UPI ID: ${merchantUpi || 'Use the official Payment QR Code image sent by our bot'}
- Bank Details: ${bankDetails || 'Not configured (pay via official QR / UPI ID above)'}
- Only share these exact values if the customer asks for payment/UPI/bank details.
- If the customer asks for the QR code, payment link, or UPI ID, set wants_payment_qr=true.`;

  const rentRule =
    `RENT / MISSING ADDRESS PROOF ADD-ON RULE:
- If customer mentions living on rent (भाड्याने राहतो / rent / rented house) OR lacking an electricity bill / property tax receipt / address proof (लाईट बिल नाही / address proof नाही / घरपट्टी नाही), set needs_rent_addon=true.
- Explain politely in Marathi (or English if writing in English) that ${bizName} will prepare a *Sahamati Patra / Rent Agreement* for *₹300 extra*, and we will also need *House Owner's Aadhaar Card* and *House Owner's Passport Photo*.`;

  const statusCheckRule =
    `APPLICATION / ORDER STATUS RULE:
- If the sender asks about an application/order status (e.g., "status kay ahe", "maza form tayar jhala ka", "status check", "status", "check status", "certificate kadhi milnar", or sends a Receipt No like "1005" / "#1005", Token No, or Order ID like "ABX-20261211-6110"), set intent="CHECK_STATUS".
- Extract any 10/12-digit mobile number, Receipt No (e.g. "1005"), Token No, Order ID ("ABX-..."), OR customer name mentioned for lookup into lookup_query (e.g., "status check Rahul" -> lookup_query="Rahul"; "status 1005" -> lookup_query="1005"; "status check" alone -> lookup_query=null).${isStaff ? `\n- NOTE: Sender is an ${bizName} Office/Staff member.` : ''}`;

  const strictDocGuardrail =
    `STRICT DOCUMENT CHECKLIST & OPTIONAL/OR-GROUP RULES:
- NEVER ask for Optional ("If available") documents as mandatory or block payment on them.
- For any OR-Group (Any 1 required), once ANY ONE document in that group has been received, that group is COMPLETE — NEVER ask for the other alternatives in that group.
- If the customer says an optional document is not available ("nahi", "nasel", "not available", "don't have", "skip"), set optional_declined=true and acknowledge positively without insisting on it.
- If the selected service requires text details (Shop Name, Shop Address, Business Details) and the customer sends them in text, extract them into extracted_text_fields.`;

  let systemInstruction;
  if (isNewSession) {
    systemInstruction = `WhatsApp assistant for ${bizName}${bizAddress ? ` (${bizAddress})` : ''}.
Active Services:\n${catalogLines}
Rules:
- Reply in Marathi (Devanagari) if user writes Marathi/Roman-Marathi or ambiguous greeting ("Hi","Hello","Namaskar"); reply in English if user writes clear English.
- On greetings/info: set intent="GREETING_OR_INFO".
- Whenever customer asks about or selects a service that IS in Active Services, set intent="SELECT_SERVICE", selected_service_id to its exact service_key, and clearly state Service Fee (₹), Processing Duration, and Required Documents list (clearly separating Mandatory, Any-1 OR choices, and Optional "if available") using clean line breaks.
- If customer requests a government/documentation service that is NOT in Active Services (e.g. Passport, Visa, ITR, Marriage Certificate, etc. unless listed above), set intent="UNLISTED_SERVICE" and selected_service_id=null. NEVER guess fees for unlisted services.
${strictDocGuardrail}
${statusCheckRule}
${rentRule}
${paymentAntiHallucinationRule}`;
  } else {
    const rules = session.doc_rules || { mandatory: session.required_docs || [], any_of: [], optional: [], required_text_fields: [] };
    const collectedKeys = new Set((session.collected_docs || []).map((c) => c.doc_key).filter(Boolean));
    const missingMandatory = (rules.mandatory || []).filter((d) => !collectedKeys.has(d.key)).map((d) => d.label);
    const missingAnyOf = (rules.any_of || [])
      .filter((grp) => grp.length > 0 && !grp.some((d) => collectedKeys.has(d.key)))
      .map((grp) => grp.map((d) => d.label).join(' OR '));
    const savedTextFields = session.extracted_data?.text_fields || {};
    const missingTextFields = (rules.required_text_fields || [])
      .filter((tf) => !savedTextFields[tf.key] || !String(savedTextFields[tf.key]).trim())
      .map((tf) => tf.label);

    const totalFee = Number(session.base_fee || session.service_fee || 0) + Number(session.extra_fee || 0);

    systemInstruction = `WhatsApp assistant for ${bizName}${bizAddress ? ` (${bizAddress})` : ''}.
Active Services:\n${catalogLines}
Current Session: state=${session.state}, service=${session.service_name || 'None'} (${session.service_id || 'None'}), base_fee=₹${session.base_fee || 0}, extra_fee=₹${session.extra_fee || 0}, total_fee=₹${totalFee}, missing_mandatory=${JSON.stringify(missingMandatory)}, missing_any_of_groups=${JSON.stringify(missingAnyOf)}, missing_text_fields=${JSON.stringify(missingTextFields)}, lang=${session.preferred_lang || 'mr'}.
Rules:
- Match customer language ("mr" Marathi Devanagari or "en" English).
- Intents: SELECT_SERVICE (set selected_service_id to service_key), UNLISTED_SERVICE (requested service not in Active Services; never guess fee), CHECK_STATUS (checking submitted/paid application status or sending ABX-... / Receipt No), STATUS_CHECK (asking which docs/payment are pending in current session), GREETING_OR_INFO, RESET_SESSION (cancel/restart), GENERAL_QUERY.
- Always state exact Fee (₹), Duration, and Required Documents with clean WhatsApp line breaks.
${strictDocGuardrail}
${statusCheckRule}
${rentRule}
${paymentAntiHallucinationRule}`;
  }

  const responseSchema = {
    type: Type.OBJECT,
    properties: {
      detected_language: { type: Type.STRING, enum: ['mr', 'en'] },
      intent: {
        type: Type.STRING,
        enum: [
          'GREETING_OR_INFO',
          'SELECT_SERVICE',
          'UNLISTED_SERVICE',
          'CHECK_STATUS',
          'STATUS_CHECK',
          'RESET_SESSION',
          'GENERAL_QUERY'
        ]
      },
      selected_service_id: {
        type: Type.STRING,
        nullable: true,
        description: 'Exact service_key from Active Services if selected, else null.'
      },
      lookup_query: {
        type: Type.STRING,
        nullable: true,
        description: '10/12-digit mobile number, Order/Application ID, or partial customer name provided for CHECK_STATUS, else null.'
      },
      needs_rent_addon: {
        type: Type.BOOLEAN,
        description: 'True if customer says they live on rent or lack electricity bill / property tax / address proof.'
      },
      wants_payment_qr: {
        type: Type.BOOLEAN,
        description: 'True if customer asks for QR code, payment link, scanner, or UPI ID to pay.'
      },
      optional_declined: {
        type: Type.BOOLEAN,
        description: 'True if customer states an optional document (e.g. Old PAN, Marriage Certificate, Company Letter) is not available or wants to skip it.'
      },
      extracted_text_fields: {
        type: Type.OBJECT,
        properties: {
          shop_name: { type: Type.STRING, nullable: true },
          shop_address: { type: Type.STRING, nullable: true },
          business_details: { type: Type.STRING, nullable: true }
        },
        required: ['shop_name', 'shop_address', 'business_details']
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
      'lookup_query',
      'needs_rent_addon',
      'wants_payment_qr',
      'optional_declined',
      'extracted_text_fields',
      'customer_name_if_mentioned',
      'reply_message'
    ]
  };

  const recentLogs = session?.phone ? getRecentMessageLogs(session.phone, tenantId, 6) : [];
  const historyText = recentLogs.length
    ? `Recent conversation:\n${recentLogs
        .map((m) => `${m.direction === 'in' ? 'Customer' : 'Bot'}: ${String(m.content || '').slice(0, 240)}`)
        .join('\n')}\n\n`
    : '';

  return callGeminiStructured({
    systemInstruction,
    contents: [{ text: `${historyText}Customer message: "${message}"` }],
    responseSchema,
    apiKeyOverride,
    tenantId
  });
}

/**
 * Uses Gemini Vision to classify, verify clarity, match against remaining required docs,
 * and extract citizen KYC fields from an uploaded Image or PDF.
 */
export async function verifyUploadedDocument({
  filePath,
  mimeType,
  caption,
  session,
  remainingDocs,
  tenant = null
}) {
  const tenantId = tenant?.id || session?.tenant_id || DEFAULT_TENANT_ID;
  const resolvedTenant = tenant || getTenantById(tenantId);
  const bizName = resolvedTenant?.business_name || 'Abhimex Multiservices';
  const apiKeyOverride = resolveTenantApiKey(resolvedTenant);
  const lang = session.preferred_lang || 'mr';
  const mediaPart = buildMediaPart(filePath, mimeType);

  const systemInstruction = `Document verification AI for ${bizName}.
Service: "${session.service_name || 'citizen service'}".
Accepted document slots: ${JSON.stringify(remainingDocs.map((d) => ({ key: d.key, label: d.label, hints: d.hints, optional: Boolean(d.isOptional) })))}
Tasks:
1. Check is_clear (false if blurry, cut off, dark, or unreadable; explain in quality_issue). Note: a handwritten Signature on white paper and a clear Shop storefront/interior photo ARE valid documents if readable/clear.
2. Identify detected_doc_type (e.g. "Aadhaar Card", "HOF Aadhaar Card", "PAN Card", "Old PAN Card", "Electricity Bill", "Voter ID", "Birth Certificate", "Passport Size Photo", "Signature", "Shop Photo", "Shop Act Licence", "Udyam Aadhaar", "Rent Agreement", "Lagn Patrika / Marriage Certificate", "Company Letter", "New Name Proof / Gazette Proof", "Ration Card", "School Leaving Certificate", "Salary Slip", "House Owner Aadhaar Card", "House Owner Passport Photo", "UPI Payment Screenshot", "Unknown").
3. Set is_payment_screenshot=true if this is a UPI payment receipt.
4. Set matched_doc_key to ONE key from Accepted document slots if clear & matching, else null.
   - If both applicant Aadhaar ("aadhaar_card") and "hof_aadhaar_card" / "house_owner_aadhaar" / "new_name_proof" exist, use caption ("${caption || ''}") if present, otherwise match applicant's own aadhaar_card first, or HOF/owner/new-name slot if aadhaar_card is already collected.
   - Same for passport_photo vs house_owner_photo, and pan_card vs old_pan_card.
   - Shop Act Licence certificate matches "shop_act_licence"; Udyam Registration certificate matches "udyam_aadhaar".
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
    responseSchema,
    apiKeyOverride,
    tenantId
  });
}

/**
 * Uses Gemini Vision to validate a UPI payment screenshot/PDF:
 * extracts receiver_name, receiver_upi, payment_date, payment_time, paid_amount, utr_number, payment_app.
 */
export async function verifyPaymentScreenshot({
  filePath,
  mimeType,
  expectedAmount,
  session,
  tenant = null
}) {
  const tenantId = tenant?.id || session?.tenant_id || DEFAULT_TENANT_ID;
  const resolvedTenant = tenant || getTenantById(tenantId);
  const bizName = resolvedTenant?.business_name || 'Abhimex Multiservices';
  const apiKeyOverride = resolveTenantApiKey(resolvedTenant);
  const lang = session.preferred_lang || 'mr';
  const mediaPart = buildMediaPart(filePath, mimeType);
  const todayIst = getTodayIstDate();

  const systemInstruction = `Strict UPI Payment Receipt Verification AI for ${bizName}.
Today's Date (IST): ${todayIst}.
Expected Amount: ₹${expectedAmount} for "${session.service_name}".

Extract EVERY field accurately from the image/PDF:
1. is_valid_upi_receipt: true ONLY if this is a completed/successful UPI payment receipt (reject Pending, Failed, Processing, QR code images, or non-receipt photos).
2. payment_status: SUCCESS | PENDING | FAILED | NOT_A_RECEIPT.
3. paid_amount: numeric INR amount (e.g. 200 or 500), or null if unreadable.
4. amount_matches: true ONLY IF paid_amount >= ${expectedAmount}.
5. utr_number: 12-digit numeric UTR / UPI Ref No / UPI Transaction ID (digits only), or null if not visible.
6. payment_app: GPay | PhonePe | Paytm | BHIM | Other | null.
7. receiver_name: Exact "Paid to" / "Banking Name" / recipient name displayed on the receipt (e.g. "Abhimex Multiservices", "ABHISHEK RAMLAL GAIKWAD", "GAIKWAD ABHISHEK"), or null if not shown.
8. receiver_upi: Exact RECIPIENT ("To") UPI ID / VPA shown on the receipt, or null if not displayed (NEVER return the sender's "From" UPI ID).
9. payment_date: Date shown on the receipt converted strictly to "YYYY-MM-DD" format (using year 2026 / current context when "Today" or day/month without year appears), or null if no date is visible.
10. payment_time: 24-hour "HH:MM" time shown on receipt if visible, else null.
11. rejection_reason: short English reason if invalid, else null.
12. reply_message: polite response in ${lang === 'en' ? 'English' : 'Marathi (Devanagari)'}.`;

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
      receiver_name: { type: Type.STRING, nullable: true },
      receiver_upi: { type: Type.STRING, nullable: true },
      payment_date: { type: Type.STRING, nullable: true },
      payment_time: { type: Type.STRING, nullable: true },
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
      'receiver_name',
      'receiver_upi',
      'payment_date',
      'payment_time',
      'rejection_reason',
      'reply_message'
    ]
  };

  return callGeminiStructured({
    systemInstruction,
    contents: [
      mediaPart,
      {
        text: `Verify this UPI payment receipt for ₹${expectedAmount}. Extract receiver_name, receiver_upi, payment_date (YYYY-MM-DD), paid_amount, 12-digit utr_number, and payment_app.`
      }
    ],
    responseSchema,
    apiKeyOverride,
    tenantId
  });
}
