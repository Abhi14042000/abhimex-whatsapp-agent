import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import * as XLSX from 'xlsx';

const DB_PATH = path.resolve(process.env.DB_PATH || './abhimex_agent.db');
const SERVICES_SEED_PATH = path.resolve('./services.json');
export const DEFAULT_TENANT_ID = 'abhimex_default';

const CORE_8_SERVICE_KEYS = [
  'aadhaar_address_change',
  'new_pan_card',
  'gazette_name_change',
  'two_wheeler_licence',
  'food_licence',
  'police_verification',
  'shop_act_licence',
  'udyam_aadhaar'
];

let dbInstance = null;

export function getTodayIstDateLocal() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

export function getCurrentIstMonthLocal() {
  return getTodayIstDateLocal().slice(0, 7);
}

export function hashPassword(plainPassword) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plainPassword || ''), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPasswordHash(plainPassword, storedHash) {
  if (!storedHash || !String(storedHash).includes(':')) return false;
  const [salt, expectedHex] = String(storedHash).split(':');
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(String(plainPassword || ''), salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/**
 * Safely parses JSON stored in SQLite text columns.
 */
function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Returns current ISO-8601 timestamp.
 */
function nowIso() {
  return new Date().toISOString();
}

function slugifyKey(str, fallback = 'item') {
  const cleaned = String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

function normalizeDocItemList(rawItems, prefix = 'doc') {
  if (!Array.isArray(rawItems)) return [];
  const usedKeys = new Set();
  return rawItems
    .map((item, idx) => {
      if (typeof item === 'string') {
        const label = item.trim();
        if (!label) return null;
        let key = slugifyKey(label, `${prefix}_${idx + 1}`);
        while (usedKeys.has(key)) key = `${key}_${idx + 1}`;
        usedKeys.add(key);
        return { key, label, label_mr: label, hints: [label] };
      }
      if (item && typeof item === 'object') {
        const label = String(item.label || item.name || item.key || '').trim();
        if (!label) return null;
        let key = slugifyKey(item.key || label, `${prefix}_${idx + 1}`);
        while (usedKeys.has(key)) key = `${key}_${idx + 1}`;
        usedKeys.add(key);
        return {
          key,
          label,
          label_mr: String(item.label_mr || label).trim(),
          hints: Array.isArray(item.hints) && item.hints.length ? item.hints : [label]
        };
      }
      return null;
    })
    .filter(Boolean);
}

/**
 * Normalizes structured `doc_rules` (`{ mandatory, any_of, optional, required_text_fields }`)
 * or legacy flat arrays/newline strings into a uniform `doc_rules` object.
 */
export function normalizeDocRules(input) {
  const empty = { mandatory: [], any_of: [], optional: [], required_text_fields: [] };
  if (!input) return empty;

  let parsed = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return empty;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      parsed = safeJsonParse(trimmed, []);
    } else {
      parsed = trimmed
        .split(/\r?\n|,/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }

  if (Array.isArray(parsed)) {
    return {
      mandatory: normalizeDocItemList(parsed, 'doc'),
      any_of: [],
      optional: [],
      required_text_fields: []
    };
  }

  if (parsed && typeof parsed === 'object') {
    const mandatory = normalizeDocItemList(parsed.mandatory || [], 'doc');
    const rawAnyOf = Array.isArray(parsed.any_of) ? parsed.any_of : [];
    const any_of = rawAnyOf
      .map((grp, gIdx) => normalizeDocItemList(Array.isArray(grp) ? grp : [], `or${gIdx + 1}`))
      .filter((grp) => grp.length > 0);
    const optional = normalizeDocItemList(parsed.optional || [], 'opt');
    const required_text_fields = normalizeDocItemList(parsed.required_text_fields || [], 'txt');
    return { mandatory, any_of, optional, required_text_fields };
  }

  return empty;
}

export function flattenDocRulesForDisplay(docRules) {
  const rules = normalizeDocRules(docRules);
  const out = [];
  for (const d of rules.mandatory) {
    out.push({ ...d, group_type: 'mandatory' });
  }
  for (let i = 0; i < rules.any_of.length; i++) {
    const grp = rules.any_of[i];
    const joinedLabel = grp.map((g) => g.label).join(' / ') + ' (Any 1)';
    out.push({
      key: `any_of_group_${i + 1}`,
      label: joinedLabel,
      label_mr: grp.map((g) => g.label_mr || g.label).join(' किंवा ') + ' (कोणतेही एक)',
      alternatives: grp,
      group_type: 'any_of'
    });
  }
  for (const d of rules.optional) {
    out.push({ ...d, group_type: 'optional' });
  }
  return out;
}

/**
 * Backward-compatible alias used by older callers/tests.
 */
export function normalizeRequiredDocs(input) {
  return normalizeDocRules(input);
}

/**
 * Seeds missing services from `services.json` and upgrades legacy flat-array rows
 * to structured `doc_rules` without overwriting user-customized `doc_rules`.
 */
function seedDefaultTenantAndServices(db) {
  const ts = nowIso();
  const currentMonth = getCurrentIstMonthLocal();

  // 1. Auto-seed primary Abhimex Multiservices tenant if missing
  const existingDefault = db.prepare('SELECT id FROM tenants WHERE id = ?').get(DEFAULT_TENANT_ID);
  if (!existingDefault) {
    const rawUpi = process.env.MERCHANT_UPI_ID?.trim() || process.env.UPI_ID?.trim() || '';
    const defaultUpi = rawUpi && rawUpi !== 'yourupi@bank' ? rawUpi : '';
    const defaultUsername = process.env.DEFAULT_TENANT_USER?.trim() || 'abhimex';
    const defaultPass = process.env.DEFAULT_TENANT_PASS?.trim() || process.env.ADMIN_PASS?.trim() || 'Abhimex@2026';

    db.prepare(`
      INSERT INTO tenants (
        id, business_name, owner_name, username, password_hash,
        owner_phone, office_phones, office_address, office_hours,
        plan_name, status, expiry_date, monthly_ai_limit, ai_calls_used,
        usage_month, quota_80_alert_sent, api_mode, byok_gemini_key,
        storage_mode, crm_db_path, qr_image_path, upi_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 'managed', '', 'abhimex_crm', ?, ?, ?, ?)
    `).run(
      DEFAULT_TENANT_ID,
      process.env.SHOP_NAME?.trim() || 'Abhimex Multiservices',
      'Abhishek Gaikwad',
      defaultUsername,
      hashPassword(defaultPass),
      process.env.OWNER_PHONE?.trim() || '918605192561',
      '8605192561 / 9075192561',
      'Abhimex Multiservices, Benkar Wasti, Dhayari, Pune',
      'सकाळी १०:०० ते संध्याकाळी ८:००',
      'Enterprise (Default)',
      'active',
      '2028-03-08',
      999999,
      currentMonth,
      process.env.ABHIMEX_CRM_DB_PATH?.trim() || '',
      process.env.PAYMENT_QR_PATH?.trim() || './assets/payment_qr.png',
      defaultUpi,
      ts
    );
  }

  // 2. Seed services.json into abhimex_default
  if (!fs.existsSync(SERVICES_SEED_PATH)) return;

  const raw = fs.readFileSync(SERVICES_SEED_PATH, 'utf8');
  const parsed = safeJsonParse(raw, { services: [] });
  const list = Array.isArray(parsed.services) ? parsed.services : [];

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO services (
      tenant_id, service_key, name, name_mr, fee, duration, required_docs_json, notes, is_active, show_in_menu, sort_order, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)
  `);

  const selectExistingStmt = db.prepare(
    'SELECT id, required_docs_json FROM services WHERE tenant_id = ? AND service_key = ?'
  );
  const upgradeStmt = db.prepare(`
    UPDATE services
    SET name = ?, name_mr = ?, fee = ?, duration = ?, required_docs_json = ?, updated_at = ?
    WHERE id = ?
  `);

  let idx = 0;
  for (const s of list) {
    idx += 1;
    const key = slugifyKey(s.id || s.name);
    const rules = normalizeDocRules(s.doc_rules || s.required_docs || {});
    const rulesJson = JSON.stringify(rules);
    const existing = selectExistingStmt.get(DEFAULT_TENANT_ID, key);

    if (!existing) {
      insertStmt.run(
        DEFAULT_TENANT_ID,
        key,
        s.name,
        s.name_mr || s.name,
        Number(s.fee || 0),
        s.processing_time || s.duration || '7-10 working days',
        rulesJson,
        s.notes || '',
        idx,
        ts,
        ts
      );
    } else if (String(existing.required_docs_json || '').trim().startsWith('[')) {
      upgradeStmt.run(
        s.name,
        s.name_mr || s.name,
        Number(s.fee || 0),
        s.processing_time || s.duration || '7-10 working days',
        rulesJson,
        ts,
        existing.id
      );
    }
  }

  // Deactivate legacy aadhaar_update if aadhaar_address_change is active
  const hasNewAadhaar = selectExistingStmt.get(DEFAULT_TENANT_ID, 'aadhaar_address_change');
  const legacyAadhaar = selectExistingStmt.get(DEFAULT_TENANT_ID, 'aadhaar_update');
  if (hasNewAadhaar && legacyAadhaar && String(legacyAadhaar.required_docs_json || '').trim().startsWith('[')) {
    db.prepare('UPDATE services SET is_active = 0, show_in_menu = 0, updated_at = ? WHERE id = ?').run(
      ts,
      legacyAadhaar.id
    );
  }

  // Default-enable first 9 active services for abhimex_default only when zero have show_in_menu = 1
  const menuCount = Number(
    db
      .prepare('SELECT COUNT(*) AS cnt FROM services WHERE tenant_id = ? AND is_active = 1 AND show_in_menu = 1')
      .get(DEFAULT_TENANT_ID).cnt
  );
  if (menuCount === 0) {
    db.prepare(`
      UPDATE services
      SET show_in_menu = 1
      WHERE id IN (
        SELECT id FROM services
        WHERE tenant_id = ? AND is_active = 1
        ORDER BY sort_order ASC, id ASC
        LIMIT 9
      )
    `).run(DEFAULT_TENANT_ID);
  }
}

/**
 * Initializes SQLite connection using Node.js built-in `node:sqlite` (zero native builds)
 * and safely migrates single-tenant databases to composite multi-tenant keys.
 */
export function initDb() {
  if (dbInstance) return dbInstance;

  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      business_name TEXT NOT NULL,
      owner_name TEXT NOT NULL,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      owner_phone TEXT NOT NULL,
      office_phones TEXT NOT NULL,
      office_address TEXT DEFAULT '',
      office_hours TEXT DEFAULT 'सकाळी १०:०० ते संध्याकाळी ८:००',
      plan_name TEXT DEFAULT 'Starter',
      status TEXT DEFAULT 'active',
      expiry_date TEXT NOT NULL,
      monthly_ai_limit INTEGER DEFAULT 600,
      ai_calls_used INTEGER DEFAULT 0,
      usage_month TEXT NOT NULL,
      quota_80_alert_sent INTEGER DEFAULT 0,
      api_mode TEXT DEFAULT 'managed',
      byok_gemini_key TEXT DEFAULT '',
      storage_mode TEXT DEFAULT 'standalone_excel',
      crm_db_path TEXT DEFAULT '',
      qr_image_path TEXT DEFAULT '',
      upi_id TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS services (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL DEFAULT 'abhimex_default',
      service_key TEXT NOT NULL,
      name TEXT NOT NULL,
      name_mr TEXT,
      fee INTEGER NOT NULL DEFAULT 0,
      duration TEXT NOT NULL DEFAULT '7-10 working days',
      required_docs_json TEXT NOT NULL DEFAULT '[]',
      notes TEXT DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      show_in_menu INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, service_key)
    );

    CREATE TABLE IF NOT EXISTS customer_sessions (
      tenant_id TEXT NOT NULL DEFAULT 'abhimex_default',
      phone TEXT NOT NULL,
      customer_name TEXT,
      preferred_lang TEXT NOT NULL DEFAULT 'mr',
      state TEXT NOT NULL DEFAULT 'IDLE',
      service_id TEXT,
      service_name TEXT,
      service_fee INTEGER NOT NULL DEFAULT 0,
      base_fee INTEGER NOT NULL DEFAULT 0,
      extra_fee INTEGER NOT NULL DEFAULT 0,
      extra_reason TEXT,
      required_docs_json TEXT NOT NULL DEFAULT '[]',
      collected_docs_json TEXT NOT NULL DEFAULT '[]',
      extracted_data_json TEXT NOT NULL DEFAULT '{}',
      awaiting_staff_lookup INTEGER NOT NULL DEFAULT 0,
      awaiting_status_lookup INTEGER NOT NULL DEFAULT 0,
      menu_step TEXT NOT NULL DEFAULT 'NONE',
      menu_service_keys_json TEXT NOT NULL DEFAULT '[]',
      last_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, phone)
    );

    CREATE TABLE IF NOT EXISTS collected_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL DEFAULT 'abhimex_default',
      order_id TEXT,
      phone TEXT NOT NULL,
      service_id TEXT,
      doc_key TEXT,
      detected_doc_type TEXT NOT NULL,
      file_name TEXT NOT NULL,
      file_path TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      is_clear INTEGER NOT NULL DEFAULT 1,
      is_valid INTEGER NOT NULL DEFAULT 1,
      rejection_reason TEXT,
      extracted_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS crm_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL DEFAULT 'abhimex_default',
      order_id TEXT NOT NULL UNIQUE,
      customer_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      service_id TEXT NOT NULL,
      service_name TEXT NOT NULL,
      amount INTEGER NOT NULL,
      utr_number TEXT NOT NULL,
      payment_app TEXT,
      extracted_json TEXT NOT NULL,
      docs_folder_path TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Paid - Ready for Form',
      remarks TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT,
      UNIQUE(tenant_id, utr_number)
    );

    CREATE TABLE IF NOT EXISTS message_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL DEFAULT 'abhimex_default',
      phone TEXT NOT NULL,
      direction TEXT NOT NULL,
      message_type TEXT NOT NULL,
      content TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bot_metadata (
      tenant_id TEXT NOT NULL DEFAULT 'abhimex_default',
      key TEXT NOT NULL,
      value TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, key)
    );
  `);

  // Safe migrations for existing single-tenant DBs -> rebuild composite unique/PK tables when needed
  const serviceMasterSql =
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'services'").get()?.sql || '';
  const serviceCols = db.prepare('PRAGMA table_info(services)').all().map((c) => c.name);
  if (!serviceCols.includes('tenant_id') || !/UNIQUE\s*\(\s*tenant_id\s*,\s*service_key\s*\)/i.test(serviceMasterSql)) {
    const hasShowInMenu = serviceCols.includes('show_in_menu');
    const hasSortOrder = serviceCols.includes('sort_order');
    const hasTenant = serviceCols.includes('tenant_id');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        CREATE TABLE services_mt_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          tenant_id TEXT NOT NULL DEFAULT 'abhimex_default',
          service_key TEXT NOT NULL,
          name TEXT NOT NULL,
          name_mr TEXT,
          fee INTEGER NOT NULL DEFAULT 0,
          duration TEXT NOT NULL DEFAULT '7-10 working days',
          required_docs_json TEXT NOT NULL DEFAULT '[]',
          notes TEXT DEFAULT '',
          is_active INTEGER NOT NULL DEFAULT 1,
          show_in_menu INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(tenant_id, service_key)
        );
        INSERT INTO services_mt_new (
          id, tenant_id, service_key, name, name_mr, fee, duration,
          required_docs_json, notes, is_active, show_in_menu, sort_order, created_at, updated_at
        )
        SELECT
          id,
          ${hasTenant ? "COALESCE(NULLIF(tenant_id, ''), 'abhimex_default')" : "'abhimex_default'"},
          service_key, name, name_mr, fee, duration,
          required_docs_json, notes, is_active,
          ${hasShowInMenu ? 'COALESCE(show_in_menu, 0)' : '0'},
          ${hasSortOrder ? 'COALESCE(sort_order, 0)' : '0'},
          created_at, updated_at
        FROM services;
        DROP TABLE services;
        ALTER TABLE services_mt_new RENAME TO services;
        CREATE INDEX IF NOT EXISTS idx_services_tenant_key ON services(tenant_id, service_key);
      `);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const sessionMasterSql =
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'customer_sessions'").get()?.sql || '';
  const sessionCols = db.prepare('PRAGMA table_info(customer_sessions)').all().map((c) => c.name);
  if (
    !sessionCols.includes('tenant_id') ||
    !/PRIMARY\s+KEY\s*\(\s*tenant_id\s*,\s*phone\s*\)/i.test(sessionMasterSql)
  ) {
    const hasTenant = sessionCols.includes('tenant_id');
    const hasBaseFee = sessionCols.includes('base_fee');
    const hasExtraFee = sessionCols.includes('extra_fee');
    const hasExtraReason = sessionCols.includes('extra_reason');
    const hasStaff = sessionCols.includes('awaiting_staff_lookup');
    const hasMenuStep = sessionCols.includes('menu_step');
    const hasMenuKeys = sessionCols.includes('menu_service_keys_json');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        CREATE TABLE customer_sessions_mt_new (
          tenant_id TEXT NOT NULL DEFAULT 'abhimex_default',
          phone TEXT NOT NULL,
          customer_name TEXT,
          preferred_lang TEXT NOT NULL DEFAULT 'mr',
          state TEXT NOT NULL DEFAULT 'IDLE',
          service_id TEXT,
          service_name TEXT,
          service_fee INTEGER NOT NULL DEFAULT 0,
          base_fee INTEGER NOT NULL DEFAULT 0,
          extra_fee INTEGER NOT NULL DEFAULT 0,
          extra_reason TEXT,
          required_docs_json TEXT NOT NULL DEFAULT '[]',
          collected_docs_json TEXT NOT NULL DEFAULT '[]',
          extracted_data_json TEXT NOT NULL DEFAULT '{}',
          awaiting_staff_lookup INTEGER NOT NULL DEFAULT 0,
          menu_step TEXT NOT NULL DEFAULT 'NONE',
          menu_service_keys_json TEXT NOT NULL DEFAULT '[]',
          last_message TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (tenant_id, phone)
        );
        INSERT INTO customer_sessions_mt_new (
          tenant_id, phone, customer_name, preferred_lang, state, service_id, service_name,
          service_fee, base_fee, extra_fee, extra_reason, required_docs_json,
          collected_docs_json, extracted_data_json, awaiting_staff_lookup,
          menu_step, menu_service_keys_json, last_message, created_at, updated_at
        )
        SELECT
          ${hasTenant ? "COALESCE(NULLIF(tenant_id, ''), 'abhimex_default')" : "'abhimex_default'"},
          phone, customer_name, preferred_lang, state, service_id, service_name,
          service_fee,
          ${hasBaseFee ? 'COALESCE(base_fee, service_fee, 0)' : 'COALESCE(service_fee, 0)'},
          ${hasExtraFee ? 'COALESCE(extra_fee, 0)' : '0'},
          ${hasExtraReason ? 'extra_reason' : 'NULL'},
          required_docs_json, collected_docs_json, extracted_data_json,
          ${hasStaff ? 'COALESCE(awaiting_staff_lookup, 0)' : '0'},
          ${hasMenuStep ? "COALESCE(menu_step, 'NONE')" : "'NONE'"},
          ${hasMenuKeys ? "COALESCE(menu_service_keys_json, '[]')" : "'[]'"},
          last_message, created_at, updated_at
        FROM customer_sessions;
        DROP TABLE customer_sessions;
        ALTER TABLE customer_sessions_mt_new RENAME TO customer_sessions;
      `);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const orderMasterSql =
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'crm_orders'").get()?.sql || '';
  const orderCols = db.prepare('PRAGMA table_info(crm_orders)').all().map((c) => c.name);
  if (!orderCols.includes('tenant_id') || !/UNIQUE\s*\(\s*tenant_id\s*,\s*utr_number\s*\)/i.test(orderMasterSql)) {
    const hasTenant = orderCols.includes('tenant_id');
    const hasRemarks = orderCols.includes('remarks');
    const hasUpdated = orderCols.includes('updated_at');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        CREATE TABLE crm_orders_mt_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          tenant_id TEXT NOT NULL DEFAULT 'abhimex_default',
          order_id TEXT NOT NULL UNIQUE,
          customer_name TEXT NOT NULL,
          phone TEXT NOT NULL,
          service_id TEXT NOT NULL,
          service_name TEXT NOT NULL,
          amount INTEGER NOT NULL,
          utr_number TEXT NOT NULL,
          payment_app TEXT,
          extracted_json TEXT NOT NULL,
          docs_folder_path TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'Paid - Ready for Form',
          remarks TEXT DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT,
          UNIQUE(tenant_id, utr_number)
        );
        INSERT INTO crm_orders_mt_new (
          id, tenant_id, order_id, customer_name, phone, service_id, service_name,
          amount, utr_number, payment_app, extracted_json, docs_folder_path,
          status, remarks, created_at, updated_at
        )
        SELECT
          id,
          ${hasTenant ? "COALESCE(NULLIF(tenant_id, ''), 'abhimex_default')" : "'abhimex_default'"},
          order_id, customer_name, phone, service_id, service_name,
          amount, utr_number, payment_app, extracted_json, docs_folder_path,
          status,
          ${hasRemarks ? "COALESCE(remarks, '')" : "''"},
          created_at,
          ${hasUpdated ? 'updated_at' : 'created_at'}
        FROM crm_orders;
        DROP TABLE crm_orders;
        ALTER TABLE crm_orders_mt_new RENAME TO crm_orders;
        CREATE INDEX IF NOT EXISTS idx_crm_orders_phone ON crm_orders(tenant_id, phone);
        CREATE INDEX IF NOT EXISTS idx_crm_orders_utr ON crm_orders(tenant_id, utr_number);
      `);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const metaMasterSql =
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bot_metadata'").get()?.sql || '';
  const metaCols = db.prepare('PRAGMA table_info(bot_metadata)').all().map((c) => c.name);
  if (!metaCols.includes('tenant_id') || !/PRIMARY\s+KEY\s*\(\s*tenant_id\s*,\s*key\s*\)/i.test(metaMasterSql)) {
    const hasTenant = metaCols.includes('tenant_id');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        CREATE TABLE bot_metadata_mt_new (
          tenant_id TEXT NOT NULL DEFAULT 'abhimex_default',
          key TEXT NOT NULL,
          value TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (tenant_id, key)
        );
        INSERT INTO bot_metadata_mt_new (tenant_id, key, value, updated_at)
        SELECT
          ${hasTenant ? "COALESCE(NULLIF(tenant_id, ''), 'abhimex_default')" : "'abhimex_default'"},
          key, value, updated_at
        FROM bot_metadata;
        DROP TABLE bot_metadata;
        ALTER TABLE bot_metadata_mt_new RENAME TO bot_metadata;
      `);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const afterSessionCols = db.prepare('PRAGMA table_info(customer_sessions)').all().map((c) => c.name);
  if (!afterSessionCols.includes('awaiting_status_lookup')) {
    db.exec('ALTER TABLE customer_sessions ADD COLUMN awaiting_status_lookup INTEGER NOT NULL DEFAULT 0');
  }

  const docCols = db.prepare('PRAGMA table_info(collected_documents)').all().map((c) => c.name);
  if (!docCols.includes('tenant_id')) {
    db.exec("ALTER TABLE collected_documents ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'abhimex_default'");
  }

  const logCols = db.prepare('PRAGMA table_info(message_logs)').all().map((c) => c.name);
  if (!logCols.includes('tenant_id')) {
    db.exec("ALTER TABLE message_logs ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'abhimex_default'");
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_services_tenant_key ON services(tenant_id, service_key);
    CREATE INDEX IF NOT EXISTS idx_collected_docs_phone ON collected_documents(tenant_id, phone);
    CREATE INDEX IF NOT EXISTS idx_collected_docs_order ON collected_documents(tenant_id, order_id);
    CREATE INDEX IF NOT EXISTS idx_crm_orders_phone ON crm_orders(tenant_id, phone);
    CREATE INDEX IF NOT EXISTS idx_crm_orders_utr ON crm_orders(tenant_id, utr_number);
    CREATE INDEX IF NOT EXISTS idx_message_logs_phone ON message_logs(tenant_id, phone);
  `);

  seedDefaultTenantAndServices(db);

  dbInstance = db;
  return dbInstance;
}

function getDb() {
  return dbInstance || initDb();
}

export function maskSecretKey(rawKey) {
  const s = String(rawKey || '').trim();
  if (!s) return '';
  if (s.length <= 10) return '****';
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

function hydrateTenant(row) {
  if (!row) return null;
  const todayIst = getTodayIstDateLocal();
  const expiry = String(row.expiry_date || todayIst);
  const isExpired = expiry < todayIst;
  const isSuspended = String(row.status || 'active').toLowerCase() === 'suspended';
  return {
    id: row.id,
    business_name: row.business_name,
    owner_name: row.owner_name,
    username: row.username,
    password_hash: row.password_hash,
    owner_phone: row.owner_phone,
    office_phones: row.office_phones,
    office_address: row.office_address || '',
    office_hours: row.office_hours || 'सकाळी १०:०० ते संध्याकाळी ८:००',
    plan_name: row.plan_name || 'Starter',
    status: row.status || 'active',
    expiry_date: expiry,
    is_expired: isExpired,
    is_locked: isSuspended || isExpired,
    monthly_ai_limit: Number(row.monthly_ai_limit ?? 600),
    ai_calls_used: Number(row.ai_calls_used ?? 0),
    usage_month: row.usage_month || getCurrentIstMonthLocal(),
    quota_80_alert_sent: Boolean(row.quota_80_alert_sent),
    api_mode: row.api_mode === 'byok' ? 'byok' : 'managed',
    byok_gemini_key: row.byok_gemini_key || '',
    storage_mode: row.storage_mode === 'abhimex_crm' ? 'abhimex_crm' : 'standalone_excel',
    crm_db_path: row.crm_db_path || '',
    qr_image_path: row.qr_image_path || '',
    upi_id: row.upi_id || '',
    created_at: row.created_at
  };
}

export function sanitizeTenantForUi(tenant) {
  if (!tenant) return null;
  const { password_hash, byok_gemini_key, ...rest } = tenant;
  return {
    ...rest,
    has_byok_key: Boolean(byok_gemini_key && String(byok_gemini_key).trim()),
    byok_gemini_key_masked: maskSecretKey(byok_gemini_key)
  };
}

export function getTenantById(tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM tenants WHERE id = ?').get(String(tenantId || DEFAULT_TENANT_ID));
  return hydrateTenant(row);
}

export function getTenantByUsername(username) {
  const clean = String(username || '').trim();
  if (!clean) return null;
  const db = getDb();
  const row = db.prepare('SELECT * FROM tenants WHERE LOWER(username) = LOWER(?)').get(clean);
  return hydrateTenant(row);
}

export function listTenants() {
  const db = getDb();
  return db
    .prepare("SELECT * FROM tenants ORDER BY CASE WHEN id = 'abhimex_default' THEN 0 ELSE 1 END, created_at DESC")
    .all()
    .map(hydrateTenant);
}

export function verifyTenantPassword(tenant, plainPassword) {
  if (!tenant?.password_hash) return false;
  return verifyPasswordHash(plainPassword, tenant.password_hash);
}

function addDaysIstDate(baseDateStr, daysToAdd) {
  const clean = /^\d{4}-\d{2}-\d{2}$/.test(String(baseDateStr || ''))
    ? String(baseDateStr)
    : getTodayIstDateLocal();
  const [y, m, d] = clean.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + Number(daysToAdd || 0)));
  return dt.toISOString().slice(0, 10);
}

export function createTenant(data = {}) {
  const db = getDb();
  const business_name = String(data.business_name || '').trim();
  const owner_name = String(data.owner_name || '').trim();
  const username = String(data.username || '').trim().toLowerCase();
  const password = String(data.password || '').trim();
  const owner_phone = String(data.owner_phone || '').replace(/\D/g, '');
  const office_phones = String(data.office_phones || owner_phone).trim();

  if (!business_name) throw new Error('Business name is required');
  if (!owner_name) throw new Error('Owner name is required');
  if (!username) throw new Error('Username is required');
  if (!password) throw new Error('Password is required');
  if (!owner_phone) throw new Error('Owner phone is required');

  const existingUser = db.prepare('SELECT id FROM tenants WHERE LOWER(username) = LOWER(?)').get(username);
  if (existingUser) {
    throw new Error(`Username "${username}" already exists`);
  }

  const tenantId =
    data.id && /^[a-z0-9_]{3,40}$/.test(String(data.id))
      ? String(data.id)
      : `ten_${crypto.randomBytes(4).toString('hex')}`;
  const ts = nowIso();
  const todayIst = getTodayIstDateLocal();
  const expiry_date = /^\d{4}-\d{2}-\d{2}$/.test(String(data.expiry_date || '').trim())
    ? String(data.expiry_date).trim()
    : addDaysIstDate(todayIst, 30);
  const usage_month = getCurrentIstMonthLocal();
  const storage_mode = data.storage_mode === 'abhimex_crm' ? 'abhimex_crm' : 'standalone_excel';
  const api_mode = data.api_mode === 'byok' ? 'byok' : 'managed';
  const byok_gemini_key = String(data.byok_gemini_key || '').trim();

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      INSERT INTO tenants (
        id, business_name, owner_name, username, password_hash,
        owner_phone, office_phones, office_address, office_hours,
        plan_name, status, expiry_date, monthly_ai_limit, ai_calls_used,
        usage_month, quota_80_alert_sent, api_mode, byok_gemini_key,
        storage_mode, crm_db_path, qr_image_path, upi_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      tenantId,
      business_name,
      owner_name,
      username,
      hashPassword(password),
      owner_phone,
      office_phones || owner_phone,
      String(data.office_address || '').trim(),
      String(data.office_hours || 'सकाळी १०:०० ते संध्याकाळी ८:००').trim(),
      String(data.plan_name || 'Starter').trim(),
      data.status === 'suspended' ? 'suspended' : 'active',
      expiry_date,
      Math.max(0, Number(data.monthly_ai_limit ?? 600)),
      usage_month,
      api_mode,
      byok_gemini_key,
      storage_mode,
      String(data.crm_db_path || '').trim(),
      String(data.qr_image_path || '').trim(),
      String(data.upi_id || '').trim(),
      ts
    );

    if (data.clone_default_services !== false) {
      const insertSvc = db.prepare(`
        INSERT OR IGNORE INTO services (
          tenant_id, service_key, name, name_mr, fee, duration, required_docs_json, notes, is_active, show_in_menu, sort_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)
      `);

      const defaultServices = db
        .prepare(
          `SELECT * FROM services WHERE tenant_id = ? AND service_key IN (${CORE_8_SERVICE_KEYS.map(() => '?').join(', ')}) ORDER BY sort_order ASC, id ASC`
        )
        .all(DEFAULT_TENANT_ID, ...CORE_8_SERVICE_KEYS);

      let sortIdx = 0;
      for (const s of defaultServices) {
        sortIdx += 1;
        insertSvc.run(
          tenantId,
          s.service_key,
          s.name,
          s.name_mr || s.name,
          Number(s.fee || 0),
          s.duration || '7-10 working days',
          s.required_docs_json || '[]',
          s.notes || '',
          sortIdx,
          ts,
          ts
        );
      }
    }

    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  }

  return getTenantById(tenantId);
}

export function updateTenant(tenantId, patch = {}) {
  const db = getDb();
  const current = getTenantById(tenantId);
  if (!current) return null;

  const updates = [];
  const vals = [];

  const directStringFields = [
    'business_name',
    'owner_name',
    'owner_phone',
    'office_phones',
    'office_address',
    'office_hours',
    'plan_name',
    'crm_db_path',
    'qr_image_path',
    'upi_id'
  ];

  for (const field of directStringFields) {
    if (patch[field] !== undefined) {
      updates.push(`${field} = ?`);
      const val =
        field === 'owner_phone'
          ? String(patch[field] || '').replace(/\D/g, '')
          : String(patch[field] ?? '').trim();
      vals.push(val);
    }
  }

  if (patch.status !== undefined) {
    updates.push('status = ?');
    vals.push(patch.status === 'suspended' ? 'suspended' : 'active');
  }
  if (patch.expiry_date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(String(patch.expiry_date).trim())) {
    updates.push('expiry_date = ?');
    vals.push(String(patch.expiry_date).trim());
  }
  if (patch.monthly_ai_limit !== undefined) {
    updates.push('monthly_ai_limit = ?');
    vals.push(Math.max(0, Number(patch.monthly_ai_limit || 0)));
  }
  if (patch.ai_calls_used !== undefined) {
    updates.push('ai_calls_used = ?');
    vals.push(Math.max(0, Number(patch.ai_calls_used || 0)));
  }
  if (patch.quota_80_alert_sent !== undefined) {
    updates.push('quota_80_alert_sent = ?');
    vals.push(patch.quota_80_alert_sent ? 1 : 0);
  }
  if (patch.usage_month !== undefined) {
    updates.push('usage_month = ?');
    vals.push(String(patch.usage_month).trim());
  }
  if (patch.api_mode !== undefined) {
    updates.push('api_mode = ?');
    vals.push(patch.api_mode === 'byok' ? 'byok' : 'managed');
  }
  if (patch.byok_gemini_key !== undefined) {
    const cleanKey = String(patch.byok_gemini_key || '').trim();
    // Ignore masked sentinel if UI submits empty/placeholder unchanged unless explicitly cleared
    if (cleanKey !== 'KEEP_EXISTING') {
      updates.push('byok_gemini_key = ?');
      vals.push(cleanKey);
    }
  }
  if (patch.storage_mode !== undefined) {
    updates.push('storage_mode = ?');
    vals.push(patch.storage_mode === 'abhimex_crm' ? 'abhimex_crm' : 'standalone_excel');
  }
  if (patch.password && String(patch.password).trim()) {
    updates.push('password_hash = ?');
    vals.push(hashPassword(String(patch.password).trim()));
  }

  if (updates.length === 0) return current;

  vals.push(current.id);
  db.prepare(`UPDATE tenants SET ${updates.join(', ')} WHERE id = ?`).run(...vals);
  return getTenantById(current.id);
}

export function extendTenantExpiry(tenantId, days = 30) {
  const current = getTenantById(tenantId);
  if (!current) return null;
  const todayIst = getTodayIstDateLocal();
  const baseDate = current.expiry_date >= todayIst ? current.expiry_date : todayIst;
  const nextExpiry = addDaysIstDate(baseDate, Number(days || 30));
  return updateTenant(current.id, { expiry_date: nextExpiry, status: 'active' });
}

export function checkAndRolloverTenantUsage(tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const current = getTenantById(tenantId);
  if (!current) return null;
  const currentMonth = getCurrentIstMonthLocal();
  if (current.usage_month !== currentMonth) {
    db.prepare(
      'UPDATE tenants SET ai_calls_used = 0, quota_80_alert_sent = 0, usage_month = ? WHERE id = ?'
    ).run(currentMonth, current.id);
    return getTenantById(current.id);
  }
  return current;
}

export function incrementTenantAiUsage(tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  checkAndRolloverTenantUsage(tenantId);
  db.prepare('UPDATE tenants SET ai_calls_used = COALESCE(ai_calls_used, 0) + 1 WHERE id = ?').run(
    String(tenantId || DEFAULT_TENANT_ID)
  );
  return getTenantById(tenantId);
}

export function markTenantQuota80AlertSent(tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  db.prepare('UPDATE tenants SET quota_80_alert_sent = 1 WHERE id = ?').run(
    String(tenantId || DEFAULT_TENANT_ID)
  );
  return getTenantById(tenantId);
}

export function getSaasDashboardStats() {
  const tenants = listTenants();
  const todayIst = getTodayIstDateLocal();
  const currentMonth = getCurrentIstMonthLocal();
  const totalTenants = tenants.length;
  const activeTenants = tenants.filter((t) => t.status === 'active' && t.expiry_date >= todayIst).length;
  const lockedTenants = totalTenants - activeTenants;
  const totalAiCallsThisMonth = tenants.reduce(
    (sum, t) => sum + (t.usage_month === currentMonth ? Number(t.ai_calls_used || 0) : 0),
    0
  );
  return { totalTenants, activeTenants, lockedTenants, totalAiCallsThisMonth };
}

function hydrateService(row) {
  if (!row) return null;
  const docRules = normalizeDocRules(safeJsonParse(row.required_docs_json, {}));
  return {
    id: Number(row.id),
    service_key: row.service_key,
    name: row.name,
    name_mr: row.name_mr || row.name,
    fee: Number(row.fee || 0),
    duration: row.duration || '7-10 working days',
    doc_rules: docRules,
    required_docs: flattenDocRulesForDisplay(docRules),
    notes: row.notes || '',
    is_active: Boolean(row.is_active),
    show_in_menu: Boolean(row.show_in_menu),
    sort_order: Number(row.sort_order || 0),
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

/**
 * Returns services for a tenant from SQLite (all or active-only).
 */
export function getServices({ includeInactive = false, tenantId = DEFAULT_TENANT_ID } = {}) {
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const sql = includeInactive
    ? 'SELECT * FROM services WHERE tenant_id = ? ORDER BY sort_order ASC, id ASC'
    : 'SELECT * FROM services WHERE tenant_id = ? AND is_active = 1 ORDER BY sort_order ASC, id ASC';
  return db.prepare(sql).all(tid).map(hydrateService);
}

/**
 * Returns ALL active services for a tenant (for matching custom/typed queries under Other Service).
 */
export function getAllActiveServices(tenantId = DEFAULT_TENANT_ID) {
  return getServices({ includeInactive: false, tenantId });
}

/**
 * Returns up to 9 active services selected to appear in the WhatsApp Option 1 menu for a tenant.
 */
export function getMenuServices(tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  return db
    .prepare(
      'SELECT * FROM services WHERE tenant_id = ? AND is_active = 1 AND show_in_menu = 1 ORDER BY sort_order ASC, id ASC LIMIT 9'
    )
    .all(tid)
    .map(hydrateService);
}

/**
 * Finds a service by `service_key` or numeric `id`, scoped strictly to `tenantId`.
 */
export function getServiceByKey(idOrKey, { includeInactive = false, tenantId = DEFAULT_TENANT_ID } = {}) {
  if (idOrKey === null || idOrKey === undefined || idOrKey === '') return null;
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const activeClause = includeInactive ? '' : ' AND is_active = 1';
  const asNum = Number(idOrKey);
  const row = Number.isInteger(asNum) && String(idOrKey).trim() === String(asNum)
    ? db.prepare(`SELECT * FROM services WHERE id = ? AND tenant_id = ?${activeClause}`).get(asNum, tid)
    : db.prepare(`SELECT * FROM services WHERE service_key = ? AND tenant_id = ?${activeClause}`).get(String(idOrKey), tid);
  return hydrateService(row);
}

/**
 * Creates a new service in SQLite for a tenant.
 */
export function createService({
  tenant_id = DEFAULT_TENANT_ID,
  service_key,
  name,
  name_mr,
  fee,
  duration,
  required_docs,
  notes = '',
  is_active = true,
  show_in_menu = false,
  sort_order = 0
}) {
  const db = getDb();
  const tid = String(tenant_id || DEFAULT_TENANT_ID);
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Service name is required');

  const key = slugifyKey(service_key || cleanName);
  const existing = db.prepare('SELECT id FROM services WHERE tenant_id = ? AND service_key = ?').get(tid, key);
  if (existing) {
    throw new Error(`Service key "${key}" already exists`);
  }

  const activeFlag = is_active ? 1 : 0;
  let menuFlag = activeFlag && show_in_menu ? 1 : 0;
  if (menuFlag) {
    const currentMenuCount = Number(
      db
        .prepare('SELECT COUNT(*) AS cnt FROM services WHERE tenant_id = ? AND is_active = 1 AND show_in_menu = 1')
        .get(tid).cnt
    );
    if (currentMenuCount >= 9) {
      throw new Error('Maximum 9 services can be shown in the WhatsApp menu. Uncheck one first.');
    }
  }

  const docs = normalizeRequiredDocs(required_docs);
  const ts = nowIso();
  const info = db.prepare(`
    INSERT INTO services (
      tenant_id, service_key, name, name_mr, fee, duration, required_docs_json, notes, is_active, show_in_menu, sort_order, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    tid,
    key,
    cleanName,
    String(name_mr || cleanName).trim(),
    Math.max(0, Number(fee || 0)),
    String(duration || '7-10 working days').trim(),
    JSON.stringify(docs),
    String(notes || '').trim(),
    activeFlag,
    menuFlag,
    Number(sort_order || 0),
    ts,
    ts
  );

  return getServiceByKey(Number(info.lastInsertRowid), { includeInactive: true, tenantId: tid });
}

/**
 * Updates an existing service by numeric ID or `service_key` within a tenant.
 * Setting `is_active = false` automatically clears `show_in_menu = 0`.
 */
export function updateService(idOrKey, patch = {}, tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const current = getServiceByKey(idOrKey, { includeInactive: true, tenantId: tid });
  if (!current) return null;

  const name = patch.name !== undefined ? String(patch.name).trim() : current.name;
  const name_mr = patch.name_mr !== undefined ? String(patch.name_mr).trim() : current.name_mr;
  const fee = patch.fee !== undefined ? Math.max(0, Number(patch.fee)) : current.fee;
  const duration = patch.duration !== undefined ? String(patch.duration).trim() : current.duration;
  const notes = patch.notes !== undefined ? String(patch.notes).trim() : current.notes;
  const is_active = patch.is_active !== undefined ? (patch.is_active ? 1 : 0) : (current.is_active ? 1 : 0);
  const sort_order = patch.sort_order !== undefined ? Number(patch.sort_order || 0) : Number(current.sort_order || 0);

  let show_in_menu = patch.show_in_menu !== undefined ? (patch.show_in_menu ? 1 : 0) : (current.show_in_menu ? 1 : 0);
  if (!is_active) {
    show_in_menu = 0;
  } else if (show_in_menu === 1 && !current.show_in_menu) {
    const otherMenuCount = Number(
      db
        .prepare('SELECT COUNT(*) AS cnt FROM services WHERE tenant_id = ? AND is_active = 1 AND show_in_menu = 1 AND id != ?')
        .get(tid, current.id).cnt
    );
    if (otherMenuCount >= 9) {
      throw new Error('Maximum 9 services can be shown in the WhatsApp menu. Uncheck one first.');
    }
  }
  let nextDocRules = current.doc_rules;
  if (patch.doc_rules !== undefined) {
    nextDocRules = normalizeDocRules(patch.doc_rules);
  } else if (patch.required_docs !== undefined) {
    if (
      patch.required_docs &&
      !Array.isArray(patch.required_docs) &&
      typeof patch.required_docs === 'object'
    ) {
      nextDocRules = normalizeDocRules(patch.required_docs);
    } else if (Array.isArray(patch.required_docs)) {
      const incomingLabels = patch.required_docs
        .map((d) => (typeof d === 'string' ? d.trim() : String(d?.label || d?.key || '').trim()))
        .filter(Boolean);
      const currentFlatLabels = (current.required_docs || []).map((d) => String(d.label || '').trim());
      const labelsUnchanged =
        incomingLabels.length === currentFlatLabels.length &&
        incomingLabels.every((lbl, idx) => lbl.toLowerCase() === currentFlatLabels[idx].toLowerCase());
      if (!labelsUnchanged) {
        nextDocRules = normalizeDocRules(patch.required_docs);
      }
    }
  }

  db.prepare(`
    UPDATE services
    SET name = ?,
        name_mr = ?,
        fee = ?,
        duration = ?,
        required_docs_json = ?,
        notes = ?,
        is_active = ?,
        show_in_menu = ?,
        sort_order = ?,
        updated_at = ?
    WHERE id = ? AND tenant_id = ?
  `).run(
    name,
    name_mr || name,
    fee,
    duration || '7-10 working days',
    JSON.stringify(nextDocRules),
    notes,
    is_active,
    show_in_menu,
    sort_order,
    nowIso(),
    current.id,
    tid
  );

  return getServiceByKey(current.id, { includeInactive: true, tenantId: tid });
}

/**
 * Toggles active/inactive status of a service (automatically clears show_in_menu when disabled).
 */
export function toggleServiceActive(idOrKey, tenantId = DEFAULT_TENANT_ID) {
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const current = getServiceByKey(idOrKey, { includeInactive: true, tenantId: tid });
  if (!current) return null;
  const nextActive = !current.is_active;
  return updateService(
    current.id,
    {
      is_active: nextActive,
      ...(nextActive ? {} : { show_in_menu: false })
    },
    tid
  );
}

/**
 * Toggles whether an active service appears in the WhatsApp Top-9 menu (enforces max 9 active services).
 */
export function toggleServiceMenu(idOrKey, tenantId = DEFAULT_TENANT_ID) {
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const current = getServiceByKey(idOrKey, { includeInactive: true, tenantId: tid });
  if (!current) return null;

  if (!current.show_in_menu) {
    if (!current.is_active) {
      throw new Error('Cannot add an inactive service to the WhatsApp menu. Enable the service first.');
    }
    return updateService(current.id, { show_in_menu: true }, tid);
  }
  return updateService(current.id, { show_in_menu: false }, tid);
}

function hydrateSession(row) {
  if (!row) return null;
  const baseFee = Number(row.base_fee ?? row.service_fee ?? 0);
  const extraFee = Number(row.extra_fee ?? 0);
  const serviceFee = Number(row.service_fee ?? (baseFee + extraFee));
  const rawReq = safeJsonParse(row.required_docs_json, {});
  const docRules = normalizeDocRules(rawReq);
  return {
    tenant_id: row.tenant_id || DEFAULT_TENANT_ID,
    phone: row.phone,
    customer_name: row.customer_name || null,
    preferred_lang: row.preferred_lang || 'mr',
    state: row.state || 'IDLE',
    service_id: row.service_id || null,
    service_name: row.service_name || null,
    base_fee: baseFee,
    extra_fee: extraFee,
    extra_reason: row.extra_reason || null,
    service_fee: serviceFee,
    doc_rules: docRules,
    required_docs: flattenDocRulesForDisplay(docRules),
    collected_docs: safeJsonParse(row.collected_docs_json, []),
    extracted_data: safeJsonParse(row.extracted_data_json, {}),
    awaiting_staff_lookup: Boolean(row.awaiting_staff_lookup),
    awaiting_status_lookup: Boolean(row.awaiting_status_lookup),
    menu_step: row.menu_step || 'NONE',
    menu_service_keys: safeJsonParse(row.menu_service_keys_json, []),
    last_message: row.last_message || null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

/**
 * Fetches an existing session or creates a fresh IDLE one scoped by tenantId.
 */
export function getOrCreateSession(phone, defaultName = null, tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const existing = db
    .prepare('SELECT * FROM customer_sessions WHERE tenant_id = ? AND phone = ?')
    .get(tid, phone);
  if (existing) {
    if (defaultName && !existing.customer_name) {
      db.prepare('UPDATE customer_sessions SET customer_name = ?, updated_at = ? WHERE tenant_id = ? AND phone = ?')
        .run(defaultName, nowIso(), tid, phone);
      existing.customer_name = defaultName;
    }
    return hydrateSession(existing);
  }

  const ts = nowIso();
  db.prepare(`
    INSERT INTO customer_sessions (
      tenant_id, phone, customer_name, preferred_lang, state, service_id, service_name,
      service_fee, base_fee, extra_fee, extra_reason,
      required_docs_json, collected_docs_json, extracted_data_json,
      awaiting_staff_lookup, menu_step, menu_service_keys_json, last_message, created_at, updated_at
    ) VALUES (?, ?, ?, 'mr', 'IDLE', NULL, NULL, 0, 0, 0, NULL, '[]', '[]', '{}', 0, 'NONE', '[]', NULL, ?, ?)
  `).run(tid, phone, defaultName, ts, ts);

  return hydrateSession(
    db.prepare('SELECT * FROM customer_sessions WHERE tenant_id = ? AND phone = ?').get(tid, phone)
  );
}

/**
 * Partially updates a customer session, keeping `service_fee = base_fee + extra_fee` in sync.
 */
export function updateSession(phone, patch = {}, tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const current = getOrCreateSession(phone, null, tid);

  const normalizedPatch = { ...patch };
  const hasBaseOrExtra =
    Object.prototype.hasOwnProperty.call(normalizedPatch, 'base_fee') ||
    Object.prototype.hasOwnProperty.call(normalizedPatch, 'extra_fee');

  if (hasBaseOrExtra && !Object.prototype.hasOwnProperty.call(normalizedPatch, 'service_fee')) {
    const nextBase = Object.prototype.hasOwnProperty.call(normalizedPatch, 'base_fee')
      ? Number(normalizedPatch.base_fee || 0)
      : Number(current.base_fee || 0);
    const nextExtra = Object.prototype.hasOwnProperty.call(normalizedPatch, 'extra_fee')
      ? Number(normalizedPatch.extra_fee || 0)
      : Number(current.extra_fee || 0);
    normalizedPatch.service_fee = nextBase + nextExtra;
  } else if (
    Object.prototype.hasOwnProperty.call(normalizedPatch, 'service_fee') &&
    !hasBaseOrExtra
  ) {
    normalizedPatch.base_fee = Number(normalizedPatch.service_fee || 0);
    normalizedPatch.extra_fee = 0;
  }

  const fields = [];
  const values = [];

  const scalarMap = {
    customer_name: 'customer_name',
    preferred_lang: 'preferred_lang',
    state: 'state',
    service_id: 'service_id',
    service_name: 'service_name',
    service_fee: 'service_fee',
    base_fee: 'base_fee',
    extra_fee: 'extra_fee',
    extra_reason: 'extra_reason',
    menu_step: 'menu_step',
    last_message: 'last_message'
  };

  for (const [key, col] of Object.entries(scalarMap)) {
    if (Object.prototype.hasOwnProperty.call(normalizedPatch, key)) {
      fields.push(`${col} = ?`);
      values.push(normalizedPatch[key]);
    }
  }

  if (Object.prototype.hasOwnProperty.call(normalizedPatch, 'doc_rules')) {
    fields.push('required_docs_json = ?');
    values.push(JSON.stringify(normalizeDocRules(normalizedPatch.doc_rules)));
  } else if (Object.prototype.hasOwnProperty.call(normalizedPatch, 'required_docs')) {
    fields.push('required_docs_json = ?');
    values.push(JSON.stringify(normalizeDocRules(normalizedPatch.required_docs)));
  }
  if (Object.prototype.hasOwnProperty.call(normalizedPatch, 'collected_docs')) {
    fields.push('collected_docs_json = ?');
    values.push(JSON.stringify(normalizedPatch.collected_docs || []));
  }
  if (Object.prototype.hasOwnProperty.call(normalizedPatch, 'extracted_data')) {
    fields.push('extracted_data_json = ?');
    values.push(JSON.stringify(normalizedPatch.extracted_data || {}));
  }
  if (Object.prototype.hasOwnProperty.call(normalizedPatch, 'menu_service_keys')) {
    fields.push('menu_service_keys_json = ?');
    values.push(JSON.stringify(normalizedPatch.menu_service_keys || []));
  }
  if (Object.prototype.hasOwnProperty.call(normalizedPatch, 'awaiting_staff_lookup')) {
    fields.push('awaiting_staff_lookup = ?');
    values.push(normalizedPatch.awaiting_staff_lookup ? 1 : 0);
  }
  if (Object.prototype.hasOwnProperty.call(normalizedPatch, 'awaiting_status_lookup')) {
    fields.push('awaiting_status_lookup = ?');
    values.push(normalizedPatch.awaiting_status_lookup ? 1 : 0);
  }

  fields.push('updated_at = ?');
  values.push(nowIso());
  values.push(tid);
  values.push(phone);

  db.prepare(`UPDATE customer_sessions SET ${fields.join(', ')} WHERE tenant_id = ? AND phone = ?`).run(...values);
  return getOrCreateSession(phone, null, tid);
}

/**
 * Resets a customer's active session back to IDLE so they can start a new enquiry.
 */
export function resetSession(phone, tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  getOrCreateSession(phone, null, tid);
  const ts = nowIso();
  db.prepare(`
    UPDATE customer_sessions
    SET state = 'IDLE',
        service_id = NULL,
        service_name = NULL,
        service_fee = 0,
        base_fee = 0,
        extra_fee = 0,
        extra_reason = NULL,
        required_docs_json = '[]',
        collected_docs_json = '[]',
        extracted_data_json = '{}',
        awaiting_staff_lookup = 0,
        awaiting_status_lookup = 0,
        menu_step = 'NONE',
        menu_service_keys_json = '[]',
        updated_at = ?
    WHERE tenant_id = ? AND phone = ?
  `).run(ts, tid, phone);
  return getOrCreateSession(phone, null, tid);
}

/**
 * Inserts a document verification record.
 */
export function addCollectedDocument(doc) {
  const db = getDb();
  const tid = String(doc.tenant_id || DEFAULT_TENANT_ID);
  const ts = nowIso();
  const info = db.prepare(`
    INSERT INTO collected_documents (
      tenant_id, order_id, phone, service_id, doc_key, detected_doc_type,
      file_name, file_path, mime_type, is_clear, is_valid,
      rejection_reason, extracted_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    tid,
    doc.order_id || null,
    doc.phone,
    doc.service_id || null,
    doc.doc_key || null,
    doc.detected_doc_type || 'Unknown Document',
    doc.file_name,
    doc.file_path,
    doc.mime_type,
    doc.is_clear ? 1 : 0,
    doc.is_valid ? 1 : 0,
    doc.rejection_reason || null,
    JSON.stringify(doc.extracted_data || {}),
    ts
  );
  return Number(info.lastInsertRowid);
}

/**
 * Lists collected documents for a phone number within a tenant.
 */
export function getDocumentsByPhone(phone, onlyValid = false, tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const sql = onlyValid
    ? 'SELECT * FROM collected_documents WHERE tenant_id = ? AND phone = ? AND is_valid = 1 ORDER BY id DESC'
    : 'SELECT * FROM collected_documents WHERE tenant_id = ? AND phone = ? ORDER BY id DESC';
  return db.prepare(sql).all(tid, phone).map((r) => ({
    ...r,
    is_clear: Boolean(r.is_clear),
    is_valid: Boolean(r.is_valid),
    extracted_data: safeJsonParse(r.extracted_json, {})
  }));
}

/**
 * Lists all collected documents for a tenant's admin dashboard.
 */
export function getAllDocuments(limit = 150, tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  return db
    .prepare('SELECT * FROM collected_documents WHERE tenant_id = ? ORDER BY id DESC LIMIT ?')
    .all(tid, limit)
    .map((r) => ({
      ...r,
      is_clear: Boolean(r.is_clear),
      is_valid: Boolean(r.is_valid),
      extracted_data: safeJsonParse(r.extracted_json, {})
    }));
}

/**
 * Checks whether a 12-digit UTR number has already been used in a confirmed order for this tenant.
 */
export function isUtrUsed(utrNumber, tenantId = DEFAULT_TENANT_ID) {
  if (!utrNumber) return null;
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const normalized = String(utrNumber).trim().toUpperCase();
  const row = db
    .prepare('SELECT order_id, created_at FROM crm_orders WHERE tenant_id = ? AND UPPER(utr_number) = ?')
    .get(tid, normalized);
  return row ? { ...row } : null;
}

/**
 * Atomically creates a confirmed CRM order for a tenant, links verified session documents,
 * resets the active customer session, and syncs to external CRM DB if tenant.storage_mode === 'abhimex_crm'.
 */
export function createCrmOrder({
  tenant_id = DEFAULT_TENANT_ID,
  customer_name,
  phone,
  service_id,
  service_name,
  amount,
  base_fee,
  extra_fee,
  extra_reason,
  paid_amount,
  utr_number,
  payment_app,
  extracted_data,
  docs_folder_path
}) {
  const db = getDb();
  const tid = String(tenant_id || DEFAULT_TENANT_ID);
  const normalizedUtr = String(utr_number).trim().toUpperCase();
  const ts = nowIso();
  const datePart = ts.slice(0, 10).replace(/-/g, '');
  const randomSuffix = Math.floor(1000 + Math.random() * 9000);
  const orderId = `ABX-${datePart}-${randomSuffix}`;

  const resolvedBaseFee = Number(base_fee ?? amount ?? 0);
  const resolvedExtraFee = Number(extra_fee ?? 0);
  const totalFee = resolvedBaseFee + resolvedExtraFee || Number(amount || 0);
  const verifiedPaid = Number(paid_amount ?? amount ?? totalFee);

  db.exec('BEGIN IMMEDIATE');
  let order;
  try {
    const existing = db
      .prepare('SELECT order_id FROM crm_orders WHERE tenant_id = ? AND UPPER(utr_number) = ?')
      .get(tid, normalizedUtr);
    if (existing) {
      const err = new Error(`Duplicate UTR detected: ${normalizedUtr}`);
      err.code = 'DUPLICATE_UTR';
      err.existingOrderId = existing.order_id;
      throw err;
    }

    db.prepare(`
      INSERT INTO crm_orders (
        tenant_id, order_id, customer_name, phone, service_id, service_name,
        amount, utr_number, payment_app, extracted_json, docs_folder_path,
        status, remarks, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Paid - Ready for Form', '', ?, ?)
    `).run(
      tid,
      orderId,
      customer_name || 'WhatsApp Customer',
      phone,
      service_id,
      service_name,
      verifiedPaid,
      normalizedUtr,
      payment_app || 'UPI',
      JSON.stringify(extracted_data || {}),
      docs_folder_path,
      ts,
      ts
    );

    db.prepare(`
      UPDATE collected_documents
      SET order_id = ?
      WHERE tenant_id = ? AND phone = ? AND order_id IS NULL AND is_valid = 1
    `).run(orderId, tid, phone);

    db.prepare(`
      UPDATE customer_sessions
      SET state = 'IDLE',
          service_id = NULL,
          service_name = NULL,
          service_fee = 0,
          base_fee = 0,
          extra_fee = 0,
          extra_reason = NULL,
          required_docs_json = '[]',
          collected_docs_json = '[]',
          extracted_data_json = '{}',
          awaiting_staff_lookup = 0,
          awaiting_status_lookup = 0,
          menu_step = 'NONE',
          menu_service_keys_json = '[]',
          updated_at = ?
      WHERE tenant_id = ? AND phone = ?
    `).run(ts, tid, phone);

    order = db.prepare('SELECT * FROM crm_orders WHERE order_id = ?').get(orderId);
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors when no transaction is active
    }
    throw err;
  }

  // Two-way sync ONLY if this tenant is configured for abhimex_crm storage_mode
  const tenant = getTenantById(tid);
  let mainSync = null;
  if (tenant?.storage_mode === 'abhimex_crm') {
    mainSync = syncOrderToMainCrm({
      crmPathOverride: tenant.crm_db_path,
      orderId,
      customer_name,
      phone,
      service_name,
      base_fee: resolvedBaseFee,
      extra_fee: resolvedExtraFee,
      extra_reason,
      total_fee: totalFee,
      paid_amount: verifiedPaid,
      utr_number: normalizedUtr,
      ts
    });
  }

  return {
    ...order,
    remarks: order.remarks || '',
    main_crm_receipt_no: mainSync?.receipt_no || null,
    extracted_data: safeJsonParse(order.extracted_json, {})
  };
}

/**
 * Updates CRM order status and optional admin remarks within a tenant, returning the updated order.
 */
export function updateOrderStatus(orderId, status, remarks = undefined, tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const ts = nowIso();
  let info;
  if (remarks !== undefined) {
    info = db
      .prepare('UPDATE crm_orders SET status = ?, remarks = ?, updated_at = ? WHERE order_id = ? AND tenant_id = ?')
      .run(String(status), String(remarks), ts, orderId, tid);
  } else {
    info = db
      .prepare('UPDATE crm_orders SET status = ?, updated_at = ? WHERE order_id = ? AND tenant_id = ?')
      .run(String(status), ts, orderId, tid);
  }
  if (info.changes === 0) return null;
  const row = db.prepare('SELECT * FROM crm_orders WHERE order_id = ? AND tenant_id = ?').get(orderId, tid);
  return row
    ? {
        ...row,
        remarks: row.remarks || '',
        extracted_data: safeJsonParse(row.extracted_json, {})
      }
    : null;
}

function last10Digits(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function sanitizeSqlIdent(value, fallback) {
  const clean = String(value || '').trim();
  return /^[A-Za-z0-9_]+$/.test(clean) ? clean : fallback;
}

function getCrmColumnMap() {
  return {
    table: sanitizeSqlIdent(process.env.CRM_TABLE_NAME, 'orders'),
    id: sanitizeSqlIdent(process.env.CRM_COL_ID, 'id'),
    name: sanitizeSqlIdent(process.env.CRM_COL_NAME, 'customer_name'),
    phone: sanitizeSqlIdent(process.env.CRM_COL_PHONE, 'mobile'),
    service: sanitizeSqlIdent(process.env.CRM_COL_SERVICE, 'service_name'),
    fee: sanitizeSqlIdent(process.env.CRM_COL_FEE, 'total_amount'),
    paid: sanitizeSqlIdent(process.env.CRM_COL_PAID, 'paid_amount'),
    status: sanitizeSqlIdent(process.env.CRM_COL_STATUS, 'status'),
    remark: sanitizeSqlIdent(process.env.CRM_COL_REMARK, 'remarks')
  };
}

function normalizeCrmRecord(row, cols = null) {
  if (!row) return null;
  const orderId =
    (cols ? row[cols.id] : undefined) ?? row.order_id ?? row.application_id ?? row.id ?? '';
  const customerName =
    (cols ? row[cols.name] : undefined) ?? row.customer_name ?? row.name ?? 'Customer';
  const phone =
    (cols ? row[cols.phone] : undefined) ?? row.phone ?? row.mobile ?? '';
  const serviceName =
    (cols ? row[cols.service] : undefined) ?? row.service_name ?? row.service ?? '';
  const totalAmount = Number(
    (cols ? row[cols.fee] : undefined) ?? row.total_amount ?? row.fee ?? row.amount ?? 0
  );
  const paidAmount = Number(
    (cols ? row[cols.paid] : undefined) ?? row.paid_amount ?? row.amount ?? totalAmount
  );
  const balanceDue = Math.max(0, totalAmount - paidAmount);
  const status = (cols ? row[cols.status] : undefined) ?? row.status ?? 'Pending';
  const remarks = (cols ? row[cols.remark] : undefined) ?? row.remarks ?? row.remark ?? '';

  return {
    order_id: String(orderId),
    customer_name: String(customerName),
    phone: String(phone),
    service_name: String(serviceName),
    total_amount: totalAmount,
    paid_amount: paidAmount,
    balance_due: balanceDue,
    amount: paidAmount || totalAmount,
    status: String(status),
    remarks: String(remarks || ''),
    created_at: row.created_at || null,
    extracted_data: row.extracted_json ? safeJsonParse(row.extracted_json, {}) : {}
  };
}

let mysqlPoolCache = null;
let mysqlPoolKey = '';

async function getMysqlPool() {
  const mysqlUrl = process.env.CRM_MYSQL_URL?.trim();
  const host = process.env.CRM_MYSQL_HOST?.trim();
  const port = Number(process.env.CRM_MYSQL_PORT || 3306);
  const user = process.env.CRM_MYSQL_USER?.trim();
  const password = process.env.CRM_MYSQL_PASSWORD ?? '';
  const database = process.env.CRM_MYSQL_DATABASE?.trim();

  if (!mysqlUrl && (!host || !database || !user)) {
    return null;
  }

  const nextKey = mysqlUrl || `${host}:${port}:${user}:${database}`;
  if (mysqlPoolCache && mysqlPoolKey === nextKey) {
    return mysqlPoolCache;
  }

  if (mysqlPoolCache) {
    await mysqlPoolCache.end().catch(() => {});
    mysqlPoolCache = null;
  }

  const mysql = await import('mysql2/promise');
  mysqlPoolCache = mysqlUrl
    ? mysql.createPool(mysqlUrl)
    : mysql.createPool({
        host,
        port,
        user,
        password,
        database,
        waitForConnections: true,
        connectionLimit: 5,
        connectTimeout: 5000
      });
  mysqlPoolKey = nextKey;
  return mysqlPoolCache;
}

function queryLocalOrdersByPhoneOrQuery(query, fallbackPhone = null, tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const cleanQuery = String(query || '').trim();

  if (cleanQuery) {
    // 1. Exact Order / Application ID match
    const byOrderId = db
      .prepare('SELECT * FROM crm_orders WHERE tenant_id = ? AND UPPER(order_id) = ? ORDER BY id DESC LIMIT 10')
      .all(tid, cleanQuery.toUpperCase());
    if (byOrderId.length > 0) {
      return byOrderId.map((r) => normalizeCrmRecord(r));
    }

    // 2. Normalized 10-digit mobile number match
    const query10 = last10Digits(cleanQuery);
    if (query10.length === 10) {
      const candidates = db
        .prepare('SELECT * FROM crm_orders WHERE tenant_id = ? AND phone LIKE ? ORDER BY id DESC LIMIT 25')
        .all(tid, `%${query10}`);
      const matched = candidates.filter((r) => last10Digits(r.phone) === query10);
      if (matched.length > 0) {
        return matched.map((r) => normalizeCrmRecord(r));
      }
    }

    // 3. Partial customer name or partial Order ID match (when query contains letters)
    if (/[a-zA-Z]/.test(cleanQuery) && cleanQuery.length >= 2) {
      const likeTerm = `%${cleanQuery.toLowerCase()}%`;
      const byNameOrPartialId = db
        .prepare(
          'SELECT * FROM crm_orders WHERE tenant_id = ? AND (LOWER(customer_name) LIKE ? OR LOWER(order_id) LIKE ?) ORDER BY id DESC LIMIT 10'
        )
        .all(tid, likeTerm, likeTerm);
      if (byNameOrPartialId.length > 0) {
        return byNameOrPartialId.map((r) => normalizeCrmRecord(r));
      }
    }

    return [];
  }

  // Fallback to sender's own 10-digit phone when no explicit query was passed
  const sender10 = last10Digits(fallbackPhone);
  if (sender10.length === 10) {
    const candidates = db
      .prepare('SELECT * FROM crm_orders WHERE tenant_id = ? AND phone LIKE ? ORDER BY id DESC LIMIT 25')
      .all(tid, `%${sender10}`);
    return candidates
      .filter((r) => last10Digits(r.phone) === sender10)
      .map((r) => normalizeCrmRecord(r));
  }

  return [];
}

function parseServicesDisplay(serviceStr, servicesJsonRaw) {
  const base = String(serviceStr || '').trim();
  const arr = safeJsonParse(servicesJsonRaw, []);
  if (Array.isArray(arr) && arr.length > 0) {
    const names = arr
      .map((item) => (typeof item === 'string' ? item : item?.service || item?.name || ''))
      .map((s) => s.trim())
      .filter(Boolean);
    if (names.length > 0) return names.join(', ');
  }
  return base || 'Service';
}

/**
 * Inserts a confirmed WhatsApp order into the main Abhimex CRM SQLite `entries` table
 * and increments `shop_settings.next_receipt_no` atomically when configured CRM DB path exists.
 */
function syncOrderToMainCrm({
  crmPathOverride,
  orderId,
  customer_name,
  phone,
  service_name,
  base_fee,
  extra_fee,
  extra_reason,
  total_fee,
  paid_amount,
  utr_number,
  ts
}) {
  const crmPath = String(crmPathOverride || process.env.ABHIMEX_CRM_DB_PATH || '').trim();
  if (!crmPath || !fs.existsSync(crmPath)) {
    return null;
  }

  let crmDb = null;
  try {
    crmDb = new DatabaseSync(crmPath);
    crmDb.exec('PRAGMA busy_timeout = 5000;');
    crmDb.exec('BEGIN IMMEDIATE');

    // Read next_receipt_no from shop_settings WHERE id = 1 (or first row) and increment
    let receiptNo = 1001;
    let foundSettings = false;
    const hasShopSettings = crmDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'shop_settings'")
      .get();
    if (hasShopSettings) {
      const settingsCols = crmDb.prepare('PRAGMA table_info(shop_settings)').all().map((c) => c.name);
      if (settingsCols.includes('next_receipt_no')) {
        const row =
          (settingsCols.includes('id')
            ? crmDb.prepare('SELECT rowid AS _rid, next_receipt_no FROM shop_settings WHERE id = 1').get()
            : null) ||
          crmDb.prepare('SELECT rowid AS _rid, next_receipt_no FROM shop_settings LIMIT 1').get();
        if (row) {
          foundSettings = true;
          receiptNo = Number(row.next_receipt_no || 1001);
          if (settingsCols.includes('updated_at')) {
            crmDb
              .prepare('UPDATE shop_settings SET next_receipt_no = next_receipt_no + 1, updated_at = ? WHERE rowid = ?')
              .run(ts, row._rid);
          } else {
            crmDb
              .prepare('UPDATE shop_settings SET next_receipt_no = next_receipt_no + 1 WHERE rowid = ?')
              .run(row._rid);
          }
        }
      }
    }

    const entryColsInfo = crmDb.prepare('PRAGMA table_info(entries)').all();
    const entryCols = entryColsInfo.map((c) => c.name);
    if (entryCols.length === 0) {
      crmDb.exec('ROLLBACK');
      return null;
    }

    if (!foundSettings) {
      const maxRow = crmDb.prepare('SELECT COALESCE(MAX(CAST(receipt_no AS INTEGER)), 1000) AS m FROM entries').get();
      receiptNo = Number(maxRow?.m || 1000) + 1;
    }

    const mobile10 = last10Digits(phone) || String(phone || '');
    const totalNum = Number(total_fee || 0);
    const paidNum = Number(paid_amount ?? totalNum);
    const balanceNum = Math.max(0, totalNum - paidNum);
    const baseNum = Number(base_fee ?? totalNum);
    const extraNum = Number(extra_fee ?? 0);

    const servicesJson = JSON.stringify([{ name: service_name, fee: totalNum }]);
    const noteText =
      `Booked via WhatsApp AI Agent | UTR: ${utr_number}` +
      (extra_reason ? ` | ${extra_reason}` : '') +
      ` (Bot Order: ${orderId})`;
    const dateIst = getTodayIstDateLocal();

    const candidateValues = {
      receipt_no: receiptNo,
      date: dateIst,
      name: customer_name || 'WhatsApp Customer',
      mobile: mobile10,
      service: service_name,
      services_json: servicesJson,
      token: '',
      total: totalNum,
      paid: paidNum,
      balance: balanceNum,
      pay_mode: 'UPI',
      status: 'Pending',
      notes: noteText,
      follow_date: '',
      follow_type: '',
      follow_done: 0,
      priority: 'normal',
      receipt_mode: 'full',
      agent: 'WhatsApp Bot',
      base_fee: baseNum,
      extra_fee: extraNum,
      created_at: ts,
      updated_at: ts
    };

    const idCol = entryColsInfo.find((c) => c.name === 'id');
    if (idCol && !/INT/i.test(String(idCol.type || ''))) {
      candidateValues.id = `wa_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    }

    const insertCols = Object.keys(candidateValues).filter((col) => entryCols.includes(col));
    const placeholders = insertCols.map(() => '?').join(', ');
    const insertVals = insertCols.map((col) => candidateValues[col]);

    crmDb
      .prepare(`INSERT INTO entries (${insertCols.join(', ')}) VALUES (${placeholders})`)
      .run(...insertVals);

    crmDb.exec('COMMIT');
    return { synced: true, receipt_no: receiptNo };
  } catch (err) {
    try {
      crmDb?.exec('ROLLBACK');
    } catch {
      // ignore rollback errors
    }
    console.error('[Main CRM Sync] Failed inserting into main CRM entries:', err.message);
    return null;
  } finally {
    try {
      crmDb?.close();
    } catch {
      // ignore close errors
    }
  }
}

/**
 * Queries the main Abhimex CRM SQLite database (`ABHIMEX_CRM_DB_PATH`) in safe read-only mode
 * and merges/falls back to local `crm_orders`.
 * Matches 10-digit mobile, receipt_no, portal token, or partial customer name.
 */
export function queryMainCrmEntries(searchQuery, tenantId = DEFAULT_TENANT_ID) {
  const cleanQuery = String(searchQuery || '').trim();
  if (!cleanQuery) return [];

  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const tenant = getTenantById(tid);
  const useMainCrm = tenant ? tenant.storage_mode === 'abhimex_crm' : tid === DEFAULT_TENANT_ID;
  const crmPath = useMainCrm
    ? String(tenant?.crm_db_path || (tid === DEFAULT_TENANT_ID ? process.env.ABHIMEX_CRM_DB_PATH || '' : '')).trim()
    : '';

  const noHash = cleanQuery.replace(/^#/, '').trim();
  const digits10 = last10Digits(cleanQuery);

  let mainRows = [];
  if (crmPath && fs.existsSync(crmPath)) {
    let crmDb = null;
    try {
      crmDb = new DatabaseSync(crmPath, { readOnly: true });
      crmDb.exec('PRAGMA busy_timeout = 3000;');

      const entryCols = crmDb.prepare('PRAGMA table_info(entries)').all().map((c) => c.name);
      const hasIsDeleted = entryCols.includes('is_deleted');
      const notDeletedClause = hasIsDeleted ? 'AND COALESCE(is_deleted, 0) = 0' : '';

      const whereParts = [];
      const params = [];

      if (digits10.length === 10) {
        whereParts.push("REPLACE(REPLACE(REPLACE(COALESCE(mobile, ''), ' ', ''), '-', ''), '+', '') LIKE ?");
        params.push(`%${digits10}`);
      }
      if (noHash) {
        whereParts.push('CAST(receipt_no AS TEXT) = ?');
        params.push(noHash);
        whereParts.push("LOWER(COALESCE(token, '')) = LOWER(?)");
        params.push(noHash);
        if (noHash.length >= 3) {
          whereParts.push("LOWER(COALESCE(token, '')) LIKE LOWER(?)");
          params.push(`%${noHash}%`);
        }
      }
      if (/[a-zA-Z]/.test(cleanQuery) && cleanQuery.length >= 2) {
        whereParts.push("LOWER(COALESCE(name, '')) LIKE LOWER(?)");
        params.push(`%${cleanQuery}%`);
      }

      if (whereParts.length > 0) {
        const sql = `
          SELECT receipt_no, date, name, mobile, service, services_json, token, total, paid, balance, status, notes, updated_at, created_at
          FROM entries
          WHERE (${whereParts.join(' OR ')}) ${notDeletedClause}
          ORDER BY COALESCE(created_at, date, '') DESC, CAST(receipt_no AS INTEGER) DESC
          LIMIT 15
        `;
        const rawRows = crmDb.prepare(sql).all(...params);
        mainRows = rawRows
          .filter((row) => {
            if (digits10.length === 10 && !/[a-zA-Z]/.test(cleanQuery)) {
              return (
                last10Digits(row.mobile) === digits10 ||
                String(row.receipt_no) === noHash ||
                String(row.token || '').toLowerCase() === noHash.toLowerCase()
              );
            }
            return true;
          })
          .slice(0, 10)
          .map((row) => {
            const totalAmt = Number(row.total ?? 0);
            const paidAmt = Number(row.paid ?? 0);
            const balAmt =
              row.balance !== null && row.balance !== undefined
                ? Number(row.balance)
                : Math.max(0, totalAmt - paidAmt);
            return {
              source: 'main_crm',
              receipt_no: row.receipt_no != null ? String(row.receipt_no) : '',
              order_id: row.receipt_no != null ? `#${row.receipt_no}` : String(row.token || ''),
              token: row.token ? String(row.token) : '',
              date: row.date || (row.created_at ? String(row.created_at).slice(0, 10) : ''),
              customer_name: row.name || 'Customer',
              phone: row.mobile || '',
              service_name: parseServicesDisplay(row.service, row.services_json),
              total_amount: totalAmt,
              paid_amount: paidAmt,
              balance_due: balAmt,
              amount: paidAmt || totalAmt,
              status: row.status || 'Pending',
              remarks: row.notes || '',
              created_at: row.created_at || row.date || null,
              updated_at: row.updated_at || row.created_at || null
            };
          });
      }
    } catch (err) {
      console.warn('[Main CRM Read] Failed querying ABHIMEX_CRM_DB_PATH; falling back to local:', err.message);
    } finally {
      try {
        crmDb?.close();
      } catch {
        // ignore close errors
      }
    }
  }

  // Merge/fallback with local bot `crm_orders` for this tenant only
  const localRows = queryLocalOrdersByPhoneOrQuery(cleanQuery, null, tid).map((r) => ({
    ...r,
    source: 'local_bot',
    receipt_no: r.order_id,
    token: r.token || '',
    date: r.created_at ? String(r.created_at).slice(0, 10) : ''
  }));

  if (mainRows.length === 0) {
    return localRows.slice(0, 10);
  }

  // Deduplicate local rows that were already synced into main_crm notes
  const mainNotesConcat = mainRows.map((m) => m.remarks).join('\n');
  const uniqueLocal = localRows.filter((lr) => !mainNotesConcat.includes(lr.order_id));

  return [...mainRows, ...uniqueLocal].slice(0, 10);
}

/**
 * Queries orders from Main CRM SQLite (if ABHIMEX_CRM_DB_PATH exists), external MySQL/API (if configured),
 * or local SQLite `crm_orders`.
 */
export async function getOrdersByPhoneOrQuery(query, fallbackPhone = null, tenantId = DEFAULT_TENANT_ID) {
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const tenant = getTenantById(tid);
  const mode = (process.env.CRM_LOOKUP_MODE || 'local').trim().toLowerCase();
  const effectiveQuery = String(query || '').trim() || (fallbackPhone ? last10Digits(fallbackPhone) : '');
  if (!effectiveQuery) return [];

  // Standalone SaaS tenants always query their own isolated crm_orders (or abhimex_crm if explicitly enabled)
  if (tid !== DEFAULT_TENANT_ID || mode === 'local' || (tenant?.storage_mode === 'abhimex_crm' && tenant?.crm_db_path && fs.existsSync(tenant.crm_db_path))) {
    const crmResults = queryMainCrmEntries(effectiveQuery, tid);
    if (crmResults.length > 0 || mode === 'local' || tid !== DEFAULT_TENANT_ID) {
      return crmResults;
    }
  }

  if (mode === 'api') {
    if (!process.env.CRM_API_URL) {
      console.warn('[CRM Lookup] CRM_LOOKUP_MODE=api but CRM_API_URL is empty; falling back to local SQLite.');
    } else {
      try {
        const url = new URL(process.env.CRM_API_URL);
        url.searchParams.set('q', effectiveQuery);
        const q10 = last10Digits(effectiveQuery);
        if (q10.length === 10) url.searchParams.set('phone', q10);
        const headers = { Accept: 'application/json' };
        if (process.env.CRM_API_KEY) {
          headers.Authorization = `Bearer ${process.env.CRM_API_KEY}`;
        }
        const res = await fetch(url.toString(), {
          headers,
          signal: AbortSignal.timeout(5000)
        });
        if (res.ok) {
          const data = await res.json();
          const list = Array.isArray(data) ? data : data.orders || data.data || [];
          const cols = getCrmColumnMap();
          return list.map((r) => normalizeCrmRecord(r, cols));
        }
        console.warn(`[CRM Lookup] External API returned HTTP ${res.status}; falling back to local SQLite.`);
      } catch (err) {
        console.warn('[CRM Lookup] External API lookup failed; falling back to local SQLite:', err.message);
      }
    }
  }

  if (mode === 'mysql') {
    try {
      const pool = await getMysqlPool();
      if (!pool) {
        console.warn('[CRM Lookup] MySQL config incomplete (set CRM_MYSQL_HOST, CRM_MYSQL_USER, CRM_MYSQL_DATABASE); falling back to local SQLite.');
      } else {
        const cols = getCrmColumnMap();
        const q10 = last10Digits(effectiveQuery);
        const hasLetters = /[a-zA-Z]/.test(effectiveQuery);

        let sql;
        let params;
        if (q10.length === 10 && !hasLetters) {
          // Match normalized 10-digit phone or exact ID
          sql = `SELECT * FROM \`${cols.table}\`
                 WHERE REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(\`${cols.phone}\`, ''), ' ', ''), '-', ''), '+', ''), '(', '') LIKE ?
                    OR UPPER(CAST(\`${cols.id}\` AS CHAR)) = UPPER(?)
                 ORDER BY \`${cols.id}\` DESC LIMIT 10`;
          params = [`%${q10}`, effectiveQuery];
        } else {
          const likeTerm = `%${effectiveQuery.toLowerCase()}%`;
          sql = `SELECT * FROM \`${cols.table}\`
                 WHERE UPPER(CAST(\`${cols.id}\` AS CHAR)) = UPPER(?)
                    OR LOWER(COALESCE(\`${cols.name}\`, '')) LIKE ?
                    OR LOWER(CAST(\`${cols.id}\` AS CHAR)) LIKE ?
                 ORDER BY \`${cols.id}\` DESC LIMIT 10`;
          params = [effectiveQuery, likeTerm, likeTerm];
        }

        const [rows] = await pool.execute(sql, params);
        let normalized = Array.isArray(rows) ? rows.map((r) => normalizeCrmRecord(r, cols)) : [];
        if (q10.length === 10 && !hasLetters) {
          normalized = normalized.filter(
            (r) => last10Digits(r.phone) === q10 || r.order_id.toUpperCase() === effectiveQuery.toUpperCase()
          );
        }
        return normalized;
      }
    } catch (err) {
      console.warn('[CRM Lookup] External MySQL lookup failed; falling back to local SQLite:', err.message);
    }
  }

  return queryMainCrmEntries(effectiveQuery, tid);
}

/**
 * Backward-compatible alias for `getOrdersByPhoneOrQuery`.
 */
export async function getOrdersByPhoneOrOrderId(phone, orderId = null, tenantId = DEFAULT_TENANT_ID) {
  return getOrdersByPhoneOrQuery(orderId || '', orderId ? null : phone, tenantId);
}

/**
 * Fetches CRM orders for dashboard display scoped to `tenantId`.
 */
export function getCrmOrders(limit = 100, tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  return db
    .prepare('SELECT * FROM crm_orders WHERE tenant_id = ? ORDER BY id DESC LIMIT ?')
    .all(tid, limit)
    .map((r) => ({
      ...r,
      remarks: r.remarks || '',
      extracted_data: safeJsonParse(r.extracted_json, {})
    }));
}

/**
 * Lists all active/past customer sessions scoped to `tenantId`.
 */
export function getAllSessions(tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  return db
    .prepare('SELECT * FROM customer_sessions WHERE tenant_id = ? ORDER BY updated_at DESC')
    .all(tid)
    .map(hydrateSession);
}

/**
 * Logs incoming/outgoing messages for operational audit.
 */
export function logMessage(phone, direction, messageType, content, tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  db.prepare(`
    INSERT INTO message_logs (tenant_id, phone, direction, message_type, content, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(tid, phone, direction, messageType, content ? String(content).slice(0, 2000) : '', nowIso());
}

export function getRecentMessageLogs(phone, tenantId = DEFAULT_TENANT_ID, limit = 6) {
  if (!phone) return [];
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  return db
    .prepare(
      `SELECT direction, message_type, content, created_at
       FROM message_logs
       WHERE tenant_id = ? AND phone = ? AND message_type = 'text'
       ORDER BY id DESC LIMIT ?`
    )
    .all(tid, phone, limit)
    .reverse();
}

export function getBotMeta(key, tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const row = db
    .prepare('SELECT value FROM bot_metadata WHERE tenant_id = ? AND key = ?')
    .get(tid, String(key));
  return row ? row.value : null;
}

export function setBotMeta(key, value, tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  db.prepare(`
    INSERT INTO bot_metadata (tenant_id, key, value, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(tenant_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(tid, String(key), String(value ?? ''), nowIso());
}

function toIstDateString(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr).slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(d);
}

/**
 * Generates an Excel (.xlsx) report for the specified IST date (`YYYY-MM-DD`) and `tenantId`.
 */
export function generateDailyOrdersExcel(dateStr = getTodayIstDateLocal(), tenantId = DEFAULT_TENANT_ID) {
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const tenant = getTenantById(tid);
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || '').trim())
    ? String(dateStr).trim()
    : getTodayIstDateLocal();

  const useMainCrm = tenant ? tenant.storage_mode === 'abhimex_crm' : tid === DEFAULT_TENANT_ID;
  const crmPath = useMainCrm
    ? String(tenant?.crm_db_path || (tid === DEFAULT_TENANT_ID ? process.env.ABHIMEX_CRM_DB_PATH || '' : '')).trim()
    : '';
  const mainRows = [];

  if (crmPath && fs.existsSync(crmPath)) {
    let crmDb = null;
    try {
      crmDb = new DatabaseSync(crmPath, { readOnly: true });
      crmDb.exec('PRAGMA busy_timeout = 3000;');
      const entryCols = crmDb.prepare('PRAGMA table_info(entries)').all().map((c) => c.name);
      if (entryCols.length > 0) {
        const hasIsDeleted = entryCols.includes('is_deleted');
        const notDeletedClause = hasIsDeleted ? 'AND COALESCE(is_deleted, 0) = 0' : '';
        const payModeSelect = entryCols.includes('pay_mode') ? 'pay_mode' : "'UPI' AS pay_mode";
        const sql = `
          SELECT receipt_no, date, name, mobile, service, services_json, total, paid, balance, ${payModeSelect}, notes, status
          FROM entries
          WHERE date = ? ${notDeletedClause}
          ORDER BY CAST(receipt_no AS INTEGER) ASC, COALESCE(created_at, '') ASC
        `;
        const rows = crmDb.prepare(sql).all(targetDate);
        for (const r of rows) {
          const totalNum = Number(r.total ?? 0);
          const paidNum = Number(r.paid ?? 0);
          const balNum = r.balance !== null && r.balance !== undefined ? Number(r.balance) : Math.max(0, totalNum - paidNum);
          mainRows.push({
            receiptNo: r.receipt_no != null ? `#${r.receipt_no}` : '',
            date: r.date || targetDate,
            customerName: r.name || 'Customer',
            mobile: r.mobile || '',
            service: parseServicesDisplay(r.service, r.services_json),
            totalFee: totalNum,
            paidAmount: paidNum,
            balance: balNum,
            payMode: r.pay_mode || 'UPI',
            notes: r.notes || '',
            status: r.status || 'Pending'
          });
        }
      }
    } catch (err) {
      console.warn('[Excel Export] Main CRM read warning, using local fallback:', err.message);
    } finally {
      try {
        crmDb?.close();
      } catch {
        // ignore close errors
      }
    }
  }

  // Merge local crm_orders for targetDate & tenant (deduplicated against main CRM notes)
  const db = getDb();
  const localAll = db.prepare('SELECT * FROM crm_orders WHERE tenant_id = ? ORDER BY id ASC').all(tid);
  const mainNotesConcat = mainRows.map((m) => m.notes).join('\n');

  const localRows = [];
  for (const r of localAll) {
    const orderIstDate = toIstDateString(r.created_at);
    if (orderIstDate !== targetDate) continue;
    if (mainNotesConcat.includes(r.order_id) || (r.utr_number && mainNotesConcat.includes(r.utr_number))) {
      continue;
    }
    const amt = Number(r.amount || 0);
    localRows.push({
      receiptNo: r.order_id,
      date: targetDate,
      customerName: r.customer_name || 'Customer',
      mobile: last10Digits(r.phone) || r.phone || '',
      service: r.service_name || '',
      totalFee: amt,
      paidAmount: amt,
      balance: 0,
      payMode: r.payment_app || 'UPI',
      notes: `UTR: ${r.utr_number}${r.remarks ? ' | ' + r.remarks : ''}`,
      status: r.status || 'Paid - Ready for Form'
    });
  }

  const combined = [...mainRows, ...localRows];
  const sheetRows = combined.map((item) => ({
    'Receipt No': item.receiptNo,
    Date: item.date,
    'Customer Name': item.customerName,
    Mobile: item.mobile,
    Service: item.service,
    'Total Fee': item.totalFee,
    'Paid Amount': item.paidAmount,
    Balance: item.balance,
    'Payment Mode': item.payMode,
    'UTR / Notes': item.notes,
    Status: item.status
  }));

  // Ensure headers still render cleanly even on a 0-order day
  const worksheet =
    sheetRows.length > 0
      ? XLSX.utils.json_to_sheet(sheetRows)
      : XLSX.utils.aoa_to_sheet([
          [
            'Receipt No',
            'Date',
            'Customer Name',
            'Mobile',
            'Service',
            'Total Fee',
            'Paid Amount',
            'Balance',
            'Payment Mode',
            'UTR / Notes',
            'Status'
          ]
        ]);

  worksheet['!cols'] = [
    { wch: 18 },
    { wch: 12 },
    { wch: 24 },
    { wch: 14 },
    { wch: 28 },
    { wch: 11 },
    { wch: 12 },
    { wch: 11 },
    { wch: 18 },
    { wch: 42 },
    { wch: 24 }
  ];

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Daily Orders');

  const exportsDir = path.resolve(process.env.EXPORTS_DIR || './exports', tid);
  fs.mkdirSync(exportsDir, { recursive: true });
  const fileName = `Report_${targetDate}.xlsx`;
  const filePath = path.join(exportsDir, fileName);
  XLSX.writeFile(workbook, filePath);

  const totalPaid = combined.reduce((sum, x) => sum + Number(x.paidAmount || 0), 0);
  const totalBilled = combined.reduce((sum, x) => sum + Number(x.totalFee || 0), 0);

  return {
    filePath,
    fileName,
    dateStr: targetDate,
    totalOrders: combined.length,
    totalPaid,
    totalBilled
  };
}

/**
 * Returns aggregate stats for a tenant's dashboard header.
 */
export function getDashboardStats(tenantId = DEFAULT_TENANT_ID) {
  const db = getDb();
  const tid = String(tenantId || DEFAULT_TENANT_ID);
  const totalOrders = Number(
    db.prepare('SELECT COUNT(*) AS count FROM crm_orders WHERE tenant_id = ?').get(tid).count
  );
  const totalRevenue = Number(
    db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM crm_orders WHERE tenant_id = ?').get(tid).total
  );
  const activeSessions = Number(
    db
      .prepare("SELECT COUNT(*) AS count FROM customer_sessions WHERE tenant_id = ? AND state != 'IDLE'")
      .get(tid).count
  );
  const totalDocs = Number(
    db
      .prepare('SELECT COUNT(*) AS count FROM collected_documents WHERE tenant_id = ? AND is_valid = 1')
      .get(tid).count
  );
  return { totalOrders, totalRevenue, activeSessions, totalDocs };
}
