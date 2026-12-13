import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'abhimex_mt_test_'));
const TEST_DB_PATH = path.join(TMP_DIR, 'legacy_upgrade.db');
const TEST_AUTH_DIR = path.join(TMP_DIR, 'auth_sessions');
const TEST_UPLOADS_DIR = path.join(TMP_DIR, 'uploads');
const TEST_EXPORTS_DIR = path.join(TMP_DIR, 'exports');

// 1. Pre-create a legacy single-tenant SQLite DB to test lossless migration to multi-tenant schema
{
  const legacyDb = new DatabaseSync(TEST_DB_PATH);
  legacyDb.exec(`
    CREATE TABLE services (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      service_key TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      name_mr TEXT,
      fee INTEGER NOT NULL DEFAULT 0,
      duration TEXT NOT NULL DEFAULT '7-10 working days',
      required_docs_json TEXT NOT NULL DEFAULT '[]',
      notes TEXT DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE customer_sessions (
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
    CREATE TABLE crm_orders (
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
    CREATE TABLE collected_documents (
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
    CREATE TABLE message_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone TEXT NOT NULL,
      direction TEXT NOT NULL,
      message_type TEXT NOT NULL,
      content TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE bot_metadata (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT NOT NULL
    );
  `);
  const ts = new Date().toISOString();
  legacyDb
    .prepare(
      `INSERT INTO crm_orders (order_id, customer_name, phone, service_id, service_name, amount, utr_number, payment_app, extracted_json, docs_folder_path, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run('ABX-LEGACY-0001', 'Legacy Citizen', '919811112222', 'income_certificate', 'Income Certificate', 200, '111122223333', 'GPay', '{}', './uploads/919811112222', 'Completed', ts);
  legacyDb
    .prepare("INSERT INTO bot_metadata (key, value, updated_at) VALUES ('last_daily_report_date', '2026-12-01', ?)")
    .run(ts);
  legacyDb.close();
}

process.env.DB_PATH = TEST_DB_PATH;
process.env.AUTH_SESSIONS_DIR = TEST_AUTH_DIR;
process.env.UPLOADS_DIR = TEST_UPLOADS_DIR;
process.env.EXPORTS_DIR = TEST_EXPORTS_DIR;
process.env.ABHIMEX_CRM_DB_PATH = '';
process.env.OWNER_PHONE = '918605192561';
process.env.ADMIN_USER = 'superadmin';
process.env.ADMIN_PASS = 'SuperPass@2026';

const dbMod = await import('./db.js');
const gemMod = await import('./geminiService.js');
const botMod = await import('./whatsappBot.js');

const {
  initDb,
  DEFAULT_TENANT_ID,
  getTenantById,
  createTenant,
  updateTenant,
  extendTenantExpiry,
  getServices,
  getOrCreateSession,
  updateSession,
  createCrmOrder,
  getCrmOrders,
  getBotMeta,
  checkAndRolloverTenantUsage,
  generateDailyOrdersExcel
} = dbMod;

const { resolveTenantApiKey, getTodayIstDate } = gemMod;

const {
  processCustomerBatch,
  runGuardedGeminiCall,
  getTenantLockMessage
} = botMod;

let serverProc = null;
const createdQrDirs = [];

try {
  // ========== TEST 1: Migration & Auto-Seeding + New SaaS Tenant Cloning ==========
  initDb();
  const defTenant = getTenantById(DEFAULT_TENANT_ID);
  assert.ok(defTenant, 'abhimex_default tenant must be auto-seeded');
  assert.equal(defTenant.business_name, 'Abhimex Multiservices');
  assert.equal(defTenant.expiry_date, '2028-03-08');
  assert.equal(defTenant.monthly_ai_limit, 999999);
  assert.equal(defTenant.storage_mode, 'abhimex_crm');

  const legacyOrders = getCrmOrders(50, DEFAULT_TENANT_ID);
  assert.ok(
    legacyOrders.some((o) => o.order_id === 'ABX-LEGACY-0001'),
    'Legacy single-tenant orders must migrate to abhimex_default'
  );
  assert.equal(getBotMeta('last_daily_report_date', DEFAULT_TENANT_ID), '2026-12-01');

  const patilTenant = createTenant({
    business_name: 'Patil e-Seva Kendra',
    owner_name: 'Suresh Patil',
    username: 'patil_eseva',
    password: 'Patil@123',
    owner_phone: '919822001122',
    office_phones: '9822001122 / 9822001133',
    plan_name: 'Starter',
    monthly_ai_limit: 10,
    storage_mode: 'standalone_excel',
    api_mode: 'managed',
    clone_default_services: true
  });
  assert.ok(patilTenant.id.startsWith('ten_'));
  const clonedServices = getServices({ includeInactive: false, tenantId: patilTenant.id });
  assert.equal(clonedServices.length, 8, 'New tenant must clone the 8 core services without UNIQUE conflicts');

  // Verify composite PRIMARY KEY (tenant_id, phone): same customer phone can maintain separate sessions
  const sharedPhone = '919700001111';
  const sDef = getOrCreateSession(sharedPhone, 'Ramesh', DEFAULT_TENANT_ID);
  const sPatil = getOrCreateSession(sharedPhone, 'Ramesh', patilTenant.id);
  assert.equal(sDef.tenant_id, DEFAULT_TENANT_ID);
  assert.equal(sPatil.tenant_id, patilTenant.id);
  console.log('✅ Test 1 Passed: Legacy abhimex_default migration, SaaS tenant creation & 8-service cloning');

  // ========== TEST 2: Subscription Expiry & Suspend Auto-Lock ==========
  const expiredTenant = createTenant({
    business_name: 'Expired CSC Center',
    owner_name: 'Vikram',
    username: 'expired_csc',
    password: 'Pass@123',
    owner_phone: '919811009900',
    office_phones: '9811009900',
    expiry_date: '2024-01-01',
    status: 'active'
  });

  const sentMsgs = [];
  const mockSock = {
    sendMessage: async (jid, payload) => {
      sentMsgs.push({ jid, text: payload?.text || '' });
      return { key: { id: `m_${sentMsgs.length}` } };
    }
  };

  await processCustomerBatch(
    mockSock,
    `${sharedPhone}@s.whatsapp.net`,
    sharedPhone,
    [{ text: 'Hi', hasMedia: false, isUnsupportedMedia: false }],
    'Citizen',
    expiredTenant.id
  );
  assert.equal(sentMsgs.length, 1);
  assert.ok(
    sentMsgs[0].text.includes('तात्पुरती बंद आहे') && sentMsgs[0].text.includes('9811009900'),
    'Expired tenant must reply with lock escalation containing tenant.office_phones'
  );
  assert.equal(getTenantById(expiredTenant.id).ai_calls_used, 0, 'Expired tenant must make ZERO Gemini calls');

  // Test suspended tenant
  const suspendedTenant = updateTenant(patilTenant.id, { status: 'suspended' });
  sentMsgs.length = 0;
  await processCustomerBatch(
    mockSock,
    `${sharedPhone}@s.whatsapp.net`,
    sharedPhone,
    [{ text: 'Income certificate fee?', hasMedia: false, isUnsupportedMedia: false }],
    'Citizen',
    suspendedTenant.id
  );
  assert.equal(sentMsgs.length, 1);
  assert.equal(sentMsgs[0].text, getTenantLockMessage(suspendedTenant, 'mr'));
  assert.equal(getTenantById(patilTenant.id).ai_calls_used, 0, 'Suspended tenant must make ZERO Gemini calls');

  // Reactivate patilTenant for quota tests
  updateTenant(patilTenant.id, { status: 'active' });
  console.log('✅ Test 2 Passed: Expired and suspended tenants auto-lock without Gemini calls');

  // ========== TEST 3: Managed Quota 80% Alert, 100% Hard Stop, Month Rollover & BYOK Bypass ==========
  updateTenant(patilTenant.id, {
    monthly_ai_limit: 10,
    ai_calls_used: 7,
    quota_80_alert_sent: false,
    api_mode: 'managed'
  });
  sentMsgs.length = 0;

  let geminiInvokeCount = 0;
  // Call #8 -> hits 80% (8 / 10) -> sends ONE alert to owner_phone
  await runGuardedGeminiCall(mockSock, getTenantById(patilTenant.id), 'mr', async () => {
    geminiInvokeCount += 1;
    return { ok: true };
  });
  let patilState = getTenantById(patilTenant.id);
  assert.equal(patilState.ai_calls_used, 8);
  assert.equal(patilState.quota_80_alert_sent, true);
  assert.equal(sentMsgs.length, 1, 'Expected one-time 80% owner alert on 8th call');
  assert.ok(sentMsgs[0].jid.includes('919822001122'));
  assert.ok(sentMsgs[0].text.includes('80%') || sentMsgs[0].text.includes('८०%'));

  // Calls #9 and #10 -> should NOT send duplicate 80% alerts
  await runGuardedGeminiCall(mockSock, patilState, 'mr', async () => {
    geminiInvokeCount += 1;
    return { ok: true };
  });
  await runGuardedGeminiCall(mockSock, getTenantById(patilTenant.id), 'mr', async () => {
    geminiInvokeCount += 1;
    return { ok: true };
  });
  assert.equal(sentMsgs.length, 1, '80% alert must only send once per month');
  assert.equal(getTenantById(patilTenant.id).ai_calls_used, 10);

  // Call #11 -> 100% hard stop (10 >= 10) -> MUST throw isMonthlyLimitReached BEFORE calling fn
  let eleventhCalled = false;
  await assert.rejects(
    async () =>
      runGuardedGeminiCall(mockSock, getTenantById(patilTenant.id), 'mr', async () => {
        eleventhCalled = true;
        return { ok: true };
      }),
    (err) => err.isMonthlyLimitReached === true
  );
  assert.equal(eleventhCalled, false, '100% quota cap must prevent calling Gemini API');

  // Verify processCustomerBatch sends static escalation with office_phones when quota exhausted
  sentMsgs.length = 0;
  await processCustomerBatch(
    mockSock,
    `${sharedPhone}@s.whatsapp.net`,
    sharedPhone,
    [{ text: 'What is passport fee?', hasMedia: false, isUnsupportedMedia: false }],
    'Citizen',
    patilTenant.id
  );
  assert.equal(sentMsgs.length, 1);
  assert.ok(
    sentMsgs[0].text.includes('महिन्याची ऑटोमॅटिक AI सेवा मर्यादा पूर्ण झाली आहे') &&
      sentMsgs[0].text.includes('9822001122'),
    'Quota hard-stop must send dedicated monthly limit message with tenant.office_phones'
  );
  assert.ok(
    !sentMsgs[0].text.includes('प्रणाली सध्या सुरू केली जात आहे'),
    'Quota hard-stop must never fall back to System Initializing message'
  );

  // Switch to BYOK -> bypasses monthly_ai_limit=10 and resolves custom key
  updateTenant(patilTenant.id, {
    api_mode: 'byok',
    byok_gemini_key: 'AIzaTestCustomKey987654321'
  });
  let resolvedKeyInCall = null;
  await runGuardedGeminiCall(mockSock, getTenantById(patilTenant.id), 'mr', async (freshTenant) => {
    resolvedKeyInCall = resolveTenantApiKey(freshTenant);
    return { ok: true };
  });
  assert.equal(resolvedKeyInCall, 'AIzaTestCustomKey987654321');
  assert.equal(getTenantById(patilTenant.id).ai_calls_used, 11, 'BYOK bypass still tracks analytics call count');

  // Month rollover test
  updateTenant(patilTenant.id, {
    usage_month: '2024-05',
    ai_calls_used: 99,
    quota_80_alert_sent: true,
    api_mode: 'managed'
  });
  const rolledOver = checkAndRolloverTenantUsage(patilTenant.id);
  assert.equal(rolledOver.usage_month, getTodayIstDate().slice(0, 7));
  assert.equal(rolledOver.ai_calls_used, 0);
  assert.equal(rolledOver.quota_80_alert_sent, false);
  console.log('✅ Test 3 Passed: Managed 80% alert, 100% hard stop, BYOK bypass & month rollover verified');

  // ========== TEST 4: Dual-Role Super Admin vs Tenant Client Isolation Over HTTP ==========
  // Create a distinct order on Tenant A (patilTenant) and Tenant B (tenantB)
  const tenantB = createTenant({
    business_name: 'Kulkarni Driving School',
    owner_name: 'Ajay Kulkarni',
    username: 'kulkarni_ds',
    password: 'Kulkarni@123',
    owner_phone: '919855001122',
    office_phones: '9855001122'
  });

  createCrmOrder({
    tenant_id: patilTenant.id,
    customer_name: 'Patil Customer',
    phone: '919811223344',
    service_id: 'food_licence',
    service_name: 'Food Licence',
    amount: 700,
    utr_number: '999900001111',
    payment_app: 'GPay',
    extracted_data: {},
    docs_folder_path: path.join(TEST_UPLOADS_DIR, patilTenant.id, '919811223344')
  });

  const orderB = createCrmOrder({
    tenant_id: tenantB.id,
    customer_name: 'Kulkarni Student',
    phone: '919866778899',
    service_id: 'two_wheeler_licence',
    service_name: '2 Wheeler Licence',
    amount: 2500,
    utr_number: '888877776666',
    payment_app: 'PhonePe',
    extracted_data: {},
    docs_folder_path: path.join(TEST_UPLOADS_DIR, tenantB.id, '919866778899')
  });

  // Verify per-tenant Excel path & content isolation
  const excelPatil = generateDailyOrdersExcel(getTodayIstDate(), patilTenant.id);
  assert.ok(excelPatil.filePath.includes(patilTenant.id), 'Excel report must isolate into tenant folder');
  assert.equal(excelPatil.totalOrders, 1);

  const testPort = 4300 + Math.floor(Math.random() * 500);
  let serverStderr = '';
  serverProc = spawn('node', ['server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(testPort),
      DB_PATH: TEST_DB_PATH,
      AUTH_SESSIONS_DIR: TEST_AUTH_DIR,
      UPLOADS_DIR: TEST_UPLOADS_DIR,
      EXPORTS_DIR: TEST_EXPORTS_DIR,
      ABHIMEX_CRM_DB_PATH: '',
      SKIP_WA_BOT: 'true',
      ADMIN_USER: 'superadmin',
      ADMIN_PASS: 'SuperPass@2026'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  serverProc.stderr.on('data', (chunk) => {
    serverStderr += chunk.toString();
  });

  const baseUrl = `http://127.0.0.1:${testPort}`;
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(ready, `SaaS server failed to start on port ${testPort}: ${serverStderr}`);

  // Helper to log in and capture abhimex.sid cookie
  async function loginAs(username, password) {
    const res = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ username, password })
    });
    const body = await res.json();
    const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
    return { status: res.status, body, cookie };
  }

  // Super Admin login -> role=super_admin -> redirect=/super-admin
  const saLogin = await loginAs('superadmin', 'SuperPass@2026');
  assert.equal(saLogin.status, 200);
  assert.equal(saLogin.body.role, 'super_admin');
  assert.equal(saLogin.body.redirect, '/super-admin');

  const saListRes = await fetch(`${baseUrl}/api/super-admin/tenants`, {
    headers: { Cookie: saLogin.cookie }
  });
  assert.equal(saListRes.status, 200);
  const saListJson = await saListRes.json();
  assert.ok(saListJson.tenants.length >= 4);

  // Super Admin +30 Days extension endpoint
  const extRes = await fetch(`${baseUrl}/api/super-admin/tenants/${expiredTenant.id}/extend`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: saLogin.cookie },
    body: JSON.stringify({ days: 30 })
  });
  assert.equal(extRes.status, 200);
  const extJson = await extRes.json();
  assert.equal(extJson.tenant.is_locked, false);

  // Tenant A (patil_eseva) login -> role=tenant_client -> redirect=/dashboard
  const tenALogin = await loginAs('patil_eseva', 'Patil@123');
  assert.equal(tenALogin.status, 200);
  assert.equal(tenALogin.body.role, 'tenant_client');
  assert.equal(tenALogin.body.redirect, '/dashboard');

  // Tenant A CANNOT access Super Admin endpoints (403 Forbidden)
  const tenATriesSuper = await fetch(`${baseUrl}/api/super-admin/tenants`, {
    headers: { Cookie: tenALogin.cookie, Accept: 'application/json' }
  });
  assert.equal(tenATriesSuper.status, 403, 'Tenant Client must receive 403 on Super Admin API');

  const tenATriesImpersonate = await fetch(`${baseUrl}/api/super-admin/impersonate/${tenantB.id}`, {
    method: 'POST',
    headers: { Cookie: tenALogin.cookie, Accept: 'application/json' }
  });
  assert.equal(tenATriesImpersonate.status, 403, 'Tenant Client must NOT be allowed to impersonate Tenant B');

  // Tenant A dashboard contains ONLY Tenant A's orders and services with live uncached quota metrics
  const tenADashRes = await fetch(`${baseUrl}/api/dashboard`, {
    headers: { Cookie: tenALogin.cookie }
  });
  assert.ok(
    String(tenADashRes.headers.get('cache-control') || '').includes('no-store'),
    'GET /api/dashboard must disable browser caching so quota refreshes immediately'
  );
  const tenADash = await tenADashRes.json();
  assert.equal(tenADash.tenant.id, patilTenant.id);
  assert.equal(tenADash.tenant.monthly_ai_limit, 10);
  assert.equal(tenADash.tenant.ai_calls_used, 0);
  assert.equal(tenADash.orders.length, 1);
  assert.equal(tenADash.orders[0].customer_name, 'Patil Customer');
  assert.ok(!tenADash.orders.some((o) => o.order_id === orderB.order_id), 'Tenant A must never see Tenant B orders');

  // Tenant A CANNOT mutate Tenant B's order status (404) or Tenant B's services (404)
  const crossOrderRes = await fetch(`${baseUrl}/api/orders/${orderB.order_id}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: tenALogin.cookie },
    body: JSON.stringify({ status: 'Completed' })
  });
  assert.equal(crossOrderRes.status, 404, 'Cross-tenant order mutation must fail with 404');

  const tenantBServiceId = getServices({ tenantId: tenantB.id })[0].id;
  const crossServiceRes = await fetch(`${baseUrl}/api/services/${tenantBServiceId}/menu-toggle`, {
    method: 'POST',
    headers: { Cookie: tenALogin.cookie }
  });
  assert.equal(crossServiceRes.status, 404, 'Cross-tenant service mutation must fail with 404');

  // Tenant A branding & QR upload works and does NOT affect Tenant B
  const fakePngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  createdQrDirs.push(path.resolve('./assets/qr', patilTenant.id));
  const qrUploadRes = await fetch(`${baseUrl}/api/tenant/upload-qr`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: tenALogin.cookie },
    body: JSON.stringify({
      dataUrl: `data:image/png;base64,${fakePngBase64}`,
      fileName: 'patil_qr.png'
    })
  });
  assert.equal(qrUploadRes.status, 200);
  const qrUploadJson = await qrUploadRes.json();
  assert.ok(qrUploadJson.tenant.qr_image_path.includes(patilTenant.id));
  assert.equal(getTenantById(tenantB.id).qr_image_path, '', 'Tenant A QR upload must not touch Tenant B');

  console.log('✅ Test 4 Passed: Dual-role Super Admin vs Tenant Client isolation & RBAC verified');

  // ========== TEST 5: Newly Created Tenant Direct "1" and "2" Without System Initializing Fallback ==========
  const raayaTenant = createTenant({
    business_name: 'Raaya Multiservices',
    owner_name: 'Raaya Owner',
    username: 'raaya_multi',
    password: 'Raaya@123',
    owner_phone: '919844556677',
    office_phones: '9844556677',
    office_address: 'Katraj, Pune',
    clone_default_services: true
  });

  // Ensure direct "1" works immediately without saying "Hi" first (menu_step === 'NONE') and even with placeholder GEMINI_API_KEY
  const prevApiKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'your_gemini_api_key_here';
  try {
    sentMsgs.length = 0;
    const cust1 = '919711223344';
    await processCustomerBatch(
      mockSock,
      `${cust1}@s.whatsapp.net`,
      cust1,
      [{ text: '1', hasMedia: false, isUnsupportedMedia: false }],
      'CustomerOne',
      raayaTenant.id
    );
    assert.equal(sentMsgs.length, 1);
    assert.ok(
      sentMsgs[0].text.includes('1. ') && sentMsgs[0].text.includes('इतर सेवा'),
      `Direct "1" must render Top Services menu, got: ${sentMsgs[0].text}`
    );
    assert.ok(!sentMsgs[0].text.includes('प्रणाली सध्या सुरू केली जात आहे'));

    // Ensure direct "2" works immediately as Track Status without System Initializing fallback
    sentMsgs.length = 0;
    const cust2 = '919722334455';
    await processCustomerBatch(
      mockSock,
      `${cust2}@s.whatsapp.net`,
      cust2,
      [{ text: '2', hasMedia: false, isUnsupportedMedia: false }],
      'CustomerTwo',
      raayaTenant.id
    );
    assert.equal(sentMsgs.length, 1);
    assert.ok(
      sentMsgs[0].text.includes('नोंद आढळली नाही') || sentMsgs[0].text.includes('No application'),
      `Direct "2" must run Track Status lookup, got: ${sentMsgs[0].text}`
    );
    assert.ok(!sentMsgs[0].text.includes('प्रणाली सध्या सुरू केली जात आहे'));

    // Greeting ("Hiii" / "Hello" / "Namaskar") MUST reset even when in COLLECTING_DOCS / AWAITING_PAYMENT
    const cust3 = '919733445566';
    updateSession(
      cust3,
      {
        state: 'COLLECTING_DOCS',
        service_id: 'food_licence',
        service_name: 'Food Licence',
        menu_step: 'NONE'
      },
      raayaTenant.id
    );
    sentMsgs.length = 0;
    await processCustomerBatch(
      mockSock,
      `${cust3}@s.whatsapp.net`,
      cust3,
      [{ text: 'Hiii', hasMedia: false, isUnsupportedMedia: false }],
      'CustomerThree',
      raayaTenant.id
    );
    assert.equal(sentMsgs.length, 1);
    assert.ok(
      sentMsgs[0].text.includes('Raaya Multiservices') && sentMsgs[0].text.includes('1️⃣'),
      `Greeting in COLLECTING_DOCS must reset and send 3-option welcome menu, got: ${sentMsgs[0].text}`
    );
    const resetCust3 = getOrCreateSession(cust3, null, raayaTenant.id);
    assert.equal(resetCust3.state, 'IDLE');
    assert.equal(resetCust3.menu_step, 'MAIN_MENU');
    assert.equal(resetCust3.service_id, null);

    // When quota NOT reached (0/1) but API key is missing, message must guide user to send Hi (distinct from quota exhausted!)
    updateTenant(raayaTenant.id, { monthly_ai_limit: 1, ai_calls_used: 0, api_mode: 'managed' });
    sentMsgs.length = 0;
    await processCustomerBatch(
      mockSock,
      `${cust3}@s.whatsapp.net`,
      cust3,
      [{ text: 'Tell me about some random enquiry', hasMedia: false, isUnsupportedMedia: false }],
      'CustomerThree',
      raayaTenant.id
    );
    assert.equal(sentMsgs.length, 1);
    assert.ok(
      sentMsgs[0].text.includes('मुख्य मेनूसाठी *Hi* पाठवा') &&
        sentMsgs[0].text.includes('9844556677') &&
        sentMsgs[0].text.includes('Katraj, Pune'),
      `Missing API key message must suggest sending *Hi* + office info, got: ${sentMsgs[0].text}`
    );
    assert.ok(
      !sentMsgs[0].text.includes('मर्यादा पूर्ण झाली'),
      'Missing API key error must NOT falsely claim monthly quota is full'
    );
    assert.equal(getTenantById(raayaTenant.id).ai_calls_used, 0, 'Failed API call must keep ai_calls_used at 0');

    // Simulate managed call success -> quota increments immediately 0/1 -> 1/1
    await runGuardedGeminiCall(mockSock, getTenantById(raayaTenant.id), 'mr', async (freshT) => {
      assert.equal(resolveTenantApiKey(freshT), null, 'Managed mode must use .env GEMINI_API_KEY');
      return { ok: true };
    });
    assert.equal(getTenantById(raayaTenant.id).ai_calls_used, 1, 'Successful managed call must increment 0/1 -> 1/1');
  } finally {
    process.env.GEMINI_API_KEY = prevApiKey;
  }
  console.log('✅ Test 5 Passed: Greeting reset in COLLECTING_DOCS, distinct error messages & 0/1->1/1 quota tracking verified');

  // ========== TEST 6: Track Status Lookup (2 -> 8605192561), Local Keyword Fallback & Elongated Greetings ==========
  updateTenant(raayaTenant.id, { monthly_ai_limit: 50, ai_calls_used: 0, api_mode: 'managed' });

  // Seed an order for 8605192561 on raayaTenant so Track Status finds it
  createCrmOrder({
    tenant_id: raayaTenant.id,
    customer_name: 'Sanket Joshi',
    phone: '918605192561',
    service_id: 'new_pan_card',
    service_name: 'New or Correction PAN Card',
    amount: 400,
    utr_number: '777766665555',
    payment_app: 'GPay',
    extracted_data: {},
    docs_folder_path: path.join(TEST_UPLOADS_DIR, raayaTenant.id, '918605192561')
  });

  const prevKey6 = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'your_gemini_api_key_here';
  try {
    // 6a. Elongated greeting "Heeyyyy" in active session resets to 3-Option Welcome Menu
    const custStatus = '919744556677';
    updateSession(custStatus, { state: 'COLLECTING_DOCS', service_id: 'food_licence', menu_step: 'NONE' }, raayaTenant.id);
    sentMsgs.length = 0;
    await processCustomerBatch(
      mockSock,
      `${custStatus}@s.whatsapp.net`,
      custStatus,
      [{ text: 'Heeyyyy!!!', hasMedia: false, isUnsupportedMedia: false }],
      'StatusTester',
      raayaTenant.id
    );
    assert.equal(sentMsgs.length, 1);
    assert.ok(sentMsgs[0].text.includes('Raaya Multiservices') && sentMsgs[0].text.includes('1️⃣'));
    assert.equal(getOrCreateSession(custStatus, null, raayaTenant.id).menu_step, 'MAIN_MENU');

    // 6b. Option "2" -> sets awaiting_status_lookup = true -> next reply "8605192561" finds live order deterministically
    sentMsgs.length = 0;
    await processCustomerBatch(
      mockSock,
      `${custStatus}@s.whatsapp.net`,
      custStatus,
      [{ text: '2', hasMedia: false, isUnsupportedMedia: false }],
      'StatusTester',
      raayaTenant.id
    );
    assert.equal(getOrCreateSession(custStatus, null, raayaTenant.id).awaiting_status_lookup, true);

    sentMsgs.length = 0;
    await processCustomerBatch(
      mockSock,
      `${custStatus}@s.whatsapp.net`,
      custStatus,
      [{ text: '8605192561', hasMedia: false, isUnsupportedMedia: false }],
      'StatusTester',
      raayaTenant.id
    );
    assert.equal(sentMsgs.length, 1);
    assert.ok(
      sentMsgs[0].text.includes('Sanket Joshi') && sentMsgs[0].text.includes('New or Correction PAN Card'),
      `Track Status 2 -> 8605192561 must return matching order, got: ${sentMsgs[0].text}`
    );
    assert.equal(getOrCreateSession(custStatus, null, raayaTenant.id).awaiting_status_lookup, false);

    // 6c. Option "2" -> non-existent number "9999888877" -> clear Marathi not-found message + resets flag
    await processCustomerBatch(
      mockSock,
      `${custStatus}@s.whatsapp.net`,
      custStatus,
      [{ text: '2', hasMedia: false, isUnsupportedMedia: false }],
      'StatusTester',
      raayaTenant.id
    );
    sentMsgs.length = 0;
    await processCustomerBatch(
      mockSock,
      `${custStatus}@s.whatsapp.net`,
      custStatus,
      [{ text: '9999888877', hasMedia: false, isUnsupportedMedia: false }],
      'StatusTester',
      raayaTenant.id
    );
    assert.equal(sentMsgs.length, 1);
    assert.ok(
      sentMsgs[0].text.includes('कोणतीही नोंद आढळली नाही') && sentMsgs[0].text.includes('9844556677'),
      `Track Status not-found must guide user with tenant office_phones, got: ${sentMsgs[0].text}`
    );
    assert.equal(getOrCreateSession(custStatus, null, raayaTenant.id).awaiting_status_lookup, false);

    // 6d. Free-text service questions with missing Gemini key use local keyword matcher -> Fee + Duration + Docs!
    const custQ = '919755667788';
    sentMsgs.length = 0;
    await processCustomerBatch(
      mockSock,
      `${custQ}@s.whatsapp.net`,
      custQ,
      [{ text: 'Pan card sathi kiti vel lagto', hasMedia: false, isUnsupportedMedia: false }],
      'QueryTester',
      raayaTenant.id
    );
    assert.equal(sentMsgs.length, 1);
    assert.ok(
      sentMsgs[0].text.includes('₹400') && sentMsgs[0].text.includes('15-20 Days'),
      `Local matcher for PAN Card must show ₹400 and 15-20 Days, got: ${sentMsgs[0].text}`
    );

    sentMsgs.length = 0;
    await processCustomerBatch(
      mockSock,
      `${custQ}@s.whatsapp.net`,
      custQ,
      [{ text: 'Gazette la kiti fee ahe', hasMedia: false, isUnsupportedMedia: false }],
      'QueryTester',
      raayaTenant.id
    );
    assert.equal(sentMsgs.length, 1);
    assert.ok(
      sentMsgs[0].text.includes('₹1800') && sentMsgs[0].text.includes('15-20 Days'),
      `Local matcher for Gazette must show ₹1800 and 15-20 Days, got: ${sentMsgs[0].text}`
    );
  } finally {
    process.env.GEMINI_API_KEY = prevKey6;
  }
  console.log('✅ Test 6 Passed: Track Status (2 -> 8605192561), local keyword matcher & elongated greetings verified');

  // ========== TEST 7: Separate Super Admin vs Tenant Cookies & BYOK Key Masking / Test API Key ==========
  assert.ok(
    saLogin.cookie.startsWith('super_admin_sid='),
    `Super Admin login must set super_admin_sid cookie, got: ${saLogin.cookie}`
  );
  assert.ok(
    tenALogin.cookie.startsWith('tenant_sid='),
    `Tenant Client login must set tenant_sid cookie, got: ${tenALogin.cookie}`
  );

  // Even when a browser holds BOTH cookies simultaneously across Tab 1 (Super Admin) & Tab 2 (Tenant Client),
  // Super Admin actions (PUT /api/super-admin/tenants/:id) must still succeed with 200 (never 403)
  const bothCookies = `${saLogin.cookie}; ${tenALogin.cookie}`;
  const saSaveWhileTenantCookiePresent = await fetch(`${baseUrl}/api/super-admin/tenants/${patilTenant.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: bothCookies },
    body: JSON.stringify({ monthly_ai_limit: 25 })
  });
  assert.equal(
    saSaveWhileTenantCookiePresent.status,
    200,
    'Super Admin PUT /api/super-admin/tenants/:id must succeed even when tenant_sid cookie is also present'
  );
  const saSavedTenantJson = await saSaveWhileTenantCookiePresent.json();
  assert.equal(saSavedTenantJson.tenant.monthly_ai_limit, 25);

  // Super Admin impersonating Tenant B must set ONLY tenant_sid without clearing/overwriting super_admin_sid
  const impRes = await fetch(`${baseUrl}/api/super-admin/impersonate/${tenantB.id}`, {
    method: 'POST',
    headers: { Cookie: bothCookies }
  });
  assert.equal(impRes.status, 200);
  const impSetCookies =
    typeof impRes.headers.getSetCookie === 'function'
      ? impRes.headers.getSetCookie()
      : [impRes.headers.get('set-cookie') || ''];
  assert.ok(
    impSetCookies.some((c) => c.startsWith('tenant_sid=')),
    `Impersonation must set tenant_sid, got: ${impSetCookies.join(' | ')}`
  );
  assert.ok(
    !impSetCookies.some((c) => c.startsWith('super_admin_sid=')),
    `Impersonation must NOT overwrite or clear super_admin_sid, got: ${impSetCookies.join(' | ')}`
  );
  const impersonatedTenantCookie = impSetCookies.find((c) => c.startsWith('tenant_sid=')).split(';')[0];

  // Impersonated tab opens Tenant B's /dashboard while Super Admin Tab 1 remains active on /super-admin
  const impDashRes = await fetch(`${baseUrl}/api/dashboard`, {
    headers: { Cookie: `${saLogin.cookie}; ${impersonatedTenantCookie}` }
  });
  assert.equal(impDashRes.status, 200);
  const impDashJson = await impDashRes.json();
  assert.equal(impDashJson.tenant.id, tenantB.id);
  assert.equal(impDashJson.impersonating, true);

  const saStillWorksAfterImpersonate = await fetch(`${baseUrl}/api/super-admin/tenants/${tenantB.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: `${saLogin.cookie}; ${impersonatedTenantCookie}` },
    body: JSON.stringify({ plan_name: 'Enterprise' })
  });
  assert.equal(saStillWorksAfterImpersonate.status, 200);
  assert.equal((await saStillWorksAfterImpersonate.json()).tenant.plan_name, 'Enterprise');

  // BYOK: Dashboard HTML input must NEVER prefill •••••• value
  const dashHtmlRes = await fetch(`${baseUrl}/dashboard`, {
    headers: { Cookie: tenALogin.cookie }
  });
  assert.equal(dashHtmlRes.status, 200);
  const dashHtml = await dashHtmlRes.text();
  assert.ok(
    dashHtml.includes('id="set-byok-key"') && dashHtml.includes('value=""'),
    'Dashboard BYOK input must start with empty value="" and never prefill bullet chars'
  );

  // Save any non-empty BYOK key directly with leading/trailing spaces via POST /api/tenant/settings (no AIza restriction, no Test required first)
  const saveCustomRes = await fetch(`${baseUrl}/api/tenant/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: tenALogin.cookie },
    body: JSON.stringify({
      api_mode: 'byok',
      byok_gemini_key: '  custom_tenant_gemini_key_9988  '
    })
  });
  assert.equal(saveCustomRes.status, 200);
  const saveCustomJson = await saveCustomRes.json();
  assert.equal(saveCustomJson.tenant.api_mode, 'byok');
  assert.equal(saveCustomJson.tenant.has_byok_key, true);
  assert.equal(getTenantById(patilTenant.id).byok_gemini_key, 'custom_tenant_gemini_key_9988');
  assert.equal(
    resolveTenantApiKey(getTenantById(patilTenant.id)),
    'custom_tenant_gemini_key_9988',
    'resolveTenantApiKey must accept any non-empty trimmed BYOK key without AIza restriction'
  );

  // Subsequent PUT/POST with blank or bullet-masked key must preserve existing saved SQLite key
  const preserveBlankRes = await fetch(`${baseUrl}/api/tenant/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: tenALogin.cookie },
    body: JSON.stringify({
      office_hours: '9 AM - 8 PM',
      api_mode: 'byok',
      byok_gemini_key: '••••••9988'
    })
  });
  assert.equal(preserveBlankRes.status, 200);
  assert.equal(
    getTenantById(patilTenant.id).byok_gemini_key,
    'custom_tenant_gemini_key_9988',
    'Masked/blank byok_gemini_key submission must preserve saved SQLite key'
  );

  // Save AIza key directly as well
  const saveByokRes = await fetch(`${baseUrl}/api/tenant/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: tenALogin.cookie },
    body: JSON.stringify({
      api_mode: 'byok',
      byok_gemini_key: '  AIzaTestDummySavedKey987654321  '
    })
  });
  assert.equal(saveByokRes.status, 200);
  assert.equal(getTenantById(patilTenant.id).byok_gemini_key, 'AIzaTestDummySavedKey987654321');

  // Test API Key: NO hardcoded AIza format rejection; non-AIza key goes to Gemini SDK & returns real Google/network error if invalid
  const nonAizaTestRes = await fetch(`${baseUrl}/api/tenant/test-api-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: tenALogin.cookie },
    body: JSON.stringify({ apiKey: '  wrong_prefix_key  ' })
  });
  const nonAizaTestJson = await nonAizaTestRes.json();
  assert.ok(
    !String(nonAizaTestJson.error || '').includes('must start with AIza'),
    `test-api-key must NOT reject keys with AIza format error, got: ${nonAizaTestJson.error}`
  );
  assert.ok(nonAizaTestJson.error || nonAizaTestJson.ok === true);

  // Blank input falls back to saved SQLite key & tests via Gemini SDK
  const blankTestSavedRes = await fetch(`${baseUrl}/api/tenant/test-api-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: tenALogin.cookie },
    body: JSON.stringify({ apiKey: '   ' })
  });
  const blankTestSavedJson = await blankTestSavedRes.json();
  assert.ok(
    !String(blankTestSavedJson.error || '').includes('must start with AIza'),
    'Blank apiKey must resolve and test the saved key from SQLite without format error'
  );
  assert.notEqual(
    blankTestSavedJson.error,
    'Please enter a Gemini API key or save one first.',
    'Blank apiKey must find the saved key in SQLite'
  );

  // Switch back to managed mode directly without blocking
  const switchManagedRes = await fetch(`${baseUrl}/api/tenant/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: tenALogin.cookie },
    body: JSON.stringify({ api_mode: 'managed' })
  });
  assert.equal(switchManagedRes.status, 200);
  assert.equal(getTenantById(patilTenant.id).api_mode, 'managed');

  console.log('✅ Test 7 Passed: Separate super_admin_sid vs tenant_sid cookies & direct BYOK save/test verified');

  console.log('\nALL MULTI-TENANT SAAS TESTS PASSED!');
} finally {
  if (serverProc && !serverProc.killed) {
    serverProc.kill('SIGTERM');
  }
  for (const dir of createdQrDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {
    // ignore Windows file lock during exit
  }
}
process.exit(0);
