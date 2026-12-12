import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DB_PATH = path.resolve(process.env.DB_PATH || './abhimex_agent.db');

let dbInstance = null;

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

/**
 * Initializes SQLite connection using Node.js built-in `node:sqlite` (zero native builds).
 * Schema uses standard SQL types so migrating to MySQL later is straightforward.
 */
export function initDb() {
  if (dbInstance) return dbInstance;

  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_sessions (
      phone TEXT PRIMARY KEY,
      customer_name TEXT,
      preferred_lang TEXT NOT NULL DEFAULT 'mr',
      state TEXT NOT NULL DEFAULT 'IDLE',
      service_id TEXT,
      service_name TEXT,
      service_fee INTEGER NOT NULL DEFAULT 0,
      required_docs_json TEXT NOT NULL DEFAULT '[]',
      collected_docs_json TEXT NOT NULL DEFAULT '[]',
      extracted_data_json TEXT NOT NULL DEFAULT '{}',
      last_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS collected_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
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

    CREATE INDEX IF NOT EXISTS idx_collected_docs_phone ON collected_documents(phone);
    CREATE INDEX IF NOT EXISTS idx_collected_docs_order ON collected_documents(order_id);

    CREATE TABLE IF NOT EXISTS crm_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL UNIQUE,
      customer_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      service_id TEXT NOT NULL,
      service_name TEXT NOT NULL,
      amount INTEGER NOT NULL,
      utr_number TEXT NOT NULL UNIQUE,
      payment_app TEXT,
      extracted_json TEXT NOT NULL,
      docs_folder_path TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Paid - Ready for Form',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_crm_orders_phone ON crm_orders(phone);
    CREATE INDEX IF NOT EXISTS idx_crm_orders_utr ON crm_orders(utr_number);

    CREATE TABLE IF NOT EXISTS message_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone TEXT NOT NULL,
      direction TEXT NOT NULL,
      message_type TEXT NOT NULL,
      content TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_message_logs_phone ON message_logs(phone);
  `);

  dbInstance = db;
  return dbInstance;
}

function getDb() {
  return dbInstance || initDb();
}

function hydrateSession(row) {
  if (!row) return null;
  return {
    phone: row.phone,
    customer_name: row.customer_name || null,
    preferred_lang: row.preferred_lang || 'mr',
    state: row.state || 'IDLE',
    service_id: row.service_id || null,
    service_name: row.service_name || null,
    service_fee: row.service_fee || 0,
    required_docs: safeJsonParse(row.required_docs_json, []),
    collected_docs: safeJsonParse(row.collected_docs_json, []),
    extracted_data: safeJsonParse(row.extracted_data_json, {}),
    last_message: row.last_message || null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

/**
 * Fetches an existing session or creates a fresh IDLE one.
 */
export function getOrCreateSession(phone, defaultName = null) {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM customer_sessions WHERE phone = ?').get(phone);
  if (existing) {
    if (defaultName && !existing.customer_name) {
      db.prepare('UPDATE customer_sessions SET customer_name = ?, updated_at = ? WHERE phone = ?')
        .run(defaultName, nowIso(), phone);
      existing.customer_name = defaultName;
    }
    return hydrateSession(existing);
  }

  const ts = nowIso();
  db.prepare(`
    INSERT INTO customer_sessions (
      phone, customer_name, preferred_lang, state, service_id, service_name,
      service_fee, required_docs_json, collected_docs_json, extracted_data_json,
      last_message, created_at, updated_at
    ) VALUES (?, ?, 'mr', 'IDLE', NULL, NULL, 0, '[]', '[]', '{}', NULL, ?, ?)
  `).run(phone, defaultName, ts, ts);

  return hydrateSession(db.prepare('SELECT * FROM customer_sessions WHERE phone = ?').get(phone));
}

/**
 * Partially updates a customer session.
 */
export function updateSession(phone, patch = {}) {
  const db = getDb();
  getOrCreateSession(phone);

  const fields = [];
  const values = [];

  const scalarMap = {
    customer_name: 'customer_name',
    preferred_lang: 'preferred_lang',
    state: 'state',
    service_id: 'service_id',
    service_name: 'service_name',
    service_fee: 'service_fee',
    last_message: 'last_message'
  };

  for (const [key, col] of Object.entries(scalarMap)) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      fields.push(`${col} = ?`);
      values.push(patch[key]);
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'required_docs')) {
    fields.push('required_docs_json = ?');
    values.push(JSON.stringify(patch.required_docs || []));
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'collected_docs')) {
    fields.push('collected_docs_json = ?');
    values.push(JSON.stringify(patch.collected_docs || []));
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'extracted_data')) {
    fields.push('extracted_data_json = ?');
    values.push(JSON.stringify(patch.extracted_data || {}));
  }

  fields.push('updated_at = ?');
  values.push(nowIso());
  values.push(phone);

  db.prepare(`UPDATE customer_sessions SET ${fields.join(', ')} WHERE phone = ?`).run(...values);
  return getOrCreateSession(phone);
}

/**
 * Resets a customer's active session back to IDLE so they can start a new enquiry.
 */
export function resetSession(phone) {
  const db = getDb();
  getOrCreateSession(phone);
  const ts = nowIso();
  db.prepare(`
    UPDATE customer_sessions
    SET state = 'IDLE',
        service_id = NULL,
        service_name = NULL,
        service_fee = 0,
        required_docs_json = '[]',
        collected_docs_json = '[]',
        extracted_data_json = '{}',
        updated_at = ?
    WHERE phone = ?
  `).run(ts, phone);
  return getOrCreateSession(phone);
}

/**
 * Inserts a document verification record.
 */
export function addCollectedDocument(doc) {
  const db = getDb();
  const ts = nowIso();
  const info = db.prepare(`
    INSERT INTO collected_documents (
      order_id, phone, service_id, doc_key, detected_doc_type,
      file_name, file_path, mime_type, is_clear, is_valid,
      rejection_reason, extracted_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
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
 * Lists collected documents for a phone number.
 */
export function getDocumentsByPhone(phone, onlyValid = false) {
  const db = getDb();
  const sql = onlyValid
    ? 'SELECT * FROM collected_documents WHERE phone = ? AND is_valid = 1 ORDER BY id DESC'
    : 'SELECT * FROM collected_documents WHERE phone = ? ORDER BY id DESC';
  return db.prepare(sql).all(phone).map((r) => ({
    ...r,
    is_clear: Boolean(r.is_clear),
    is_valid: Boolean(r.is_valid),
    extracted_data: safeJsonParse(r.extracted_json, {})
  }));
}

/**
 * Lists all collected documents across customers for the admin dashboard.
 */
export function getAllDocuments(limit = 150) {
  const db = getDb();
  return db.prepare('SELECT * FROM collected_documents ORDER BY id DESC LIMIT ?').all(limit).map((r) => ({
    ...r,
    is_clear: Boolean(r.is_clear),
    is_valid: Boolean(r.is_valid),
    extracted_data: safeJsonParse(r.extracted_json, {})
  }));
}

/**
 * Checks whether a 12-digit UTR number has already been used in a confirmed order.
 */
export function isUtrUsed(utrNumber) {
  if (!utrNumber) return null;
  const db = getDb();
  const normalized = String(utrNumber).trim().toUpperCase();
  const row = db.prepare('SELECT order_id, created_at FROM crm_orders WHERE UPPER(utr_number) = ?').get(normalized);
  return row ? { ...row } : null;
}

/**
 * Atomically creates a confirmed CRM order, links verified session documents,
 * and resets the active customer session for future enquiries.
 */
export function createCrmOrder({
  customer_name,
  phone,
  service_id,
  service_name,
  amount,
  utr_number,
  payment_app,
  extracted_data,
  docs_folder_path
}) {
  const db = getDb();
  const normalizedUtr = String(utr_number).trim().toUpperCase();
  const ts = nowIso();
  const datePart = ts.slice(0, 10).replace(/-/g, '');
  const randomSuffix = Math.floor(1000 + Math.random() * 9000);
  const orderId = `ABX-${datePart}-${randomSuffix}`;

  db.exec('BEGIN IMMEDIATE');
  let order;
  try {
    const existing = db.prepare('SELECT order_id FROM crm_orders WHERE UPPER(utr_number) = ?').get(normalizedUtr);
    if (existing) {
      const err = new Error(`Duplicate UTR detected: ${normalizedUtr}`);
      err.code = 'DUPLICATE_UTR';
      err.existingOrderId = existing.order_id;
      throw err;
    }

    db.prepare(`
      INSERT INTO crm_orders (
        order_id, customer_name, phone, service_id, service_name,
        amount, utr_number, payment_app, extracted_json, docs_folder_path,
        status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Paid - Ready for Form', ?)
    `).run(
      orderId,
      customer_name || 'Customer',
      phone,
      service_id,
      service_name,
      Number(amount),
      normalizedUtr,
      payment_app || 'UPI',
      JSON.stringify(extracted_data || {}),
      docs_folder_path,
      ts
    );

    db.prepare(`
      UPDATE collected_documents
      SET order_id = ?
      WHERE phone = ? AND order_id IS NULL AND is_valid = 1
    `).run(orderId, phone);

    db.prepare(`
      UPDATE customer_sessions
      SET state = 'IDLE',
          service_id = NULL,
          service_name = NULL,
          service_fee = 0,
          required_docs_json = '[]',
          collected_docs_json = '[]',
          extracted_data_json = '{}',
          updated_at = ?
      WHERE phone = ?
    `).run(ts, phone);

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

  return {
    ...order,
    extracted_data: safeJsonParse(order.extracted_json, {})
  };
}

/**
 * Updates CRM order status (useful from admin UI).
 */
export function updateOrderStatus(orderId, status) {
  const db = getDb();
  const info = db.prepare('UPDATE crm_orders SET status = ? WHERE order_id = ?').run(status, orderId);
  return info.changes > 0;
}

/**
 * Fetches CRM orders for dashboard display.
 */
export function getCrmOrders(limit = 100) {
  const db = getDb();
  return db.prepare('SELECT * FROM crm_orders ORDER BY id DESC LIMIT ?').all(limit).map((r) => ({
    ...r,
    extracted_data: safeJsonParse(r.extracted_json, {})
  }));
}

/**
 * Lists all active/past customer sessions.
 */
export function getAllSessions() {
  const db = getDb();
  return db.prepare('SELECT * FROM customer_sessions ORDER BY updated_at DESC').all().map(hydrateSession);
}

/**
 * Logs incoming/outgoing messages for operational audit.
 */
export function logMessage(phone, direction, messageType, content) {
  const db = getDb();
  db.prepare(`
    INSERT INTO message_logs (phone, direction, message_type, content, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(phone, direction, messageType, content ? String(content).slice(0, 2000) : '', nowIso());
}

/**
 * Returns aggregate stats for the dashboard header.
 */
export function getDashboardStats() {
  const db = getDb();
  const totalOrders = Number(db.prepare('SELECT COUNT(*) AS count FROM crm_orders').get().count);
  const totalRevenue = Number(db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM crm_orders').get().total);
  const activeSessions = Number(
    db.prepare("SELECT COUNT(*) AS count FROM customer_sessions WHERE state != 'IDLE'").get().count
  );
  const totalDocs = Number(
    db.prepare('SELECT COUNT(*) AS count FROM collected_documents WHERE is_valid = 1').get().count
  );
  return { totalOrders, totalRevenue, activeSessions, totalDocs };
}
