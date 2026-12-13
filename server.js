import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import session from 'express-session';
import signature from 'cookie-signature';

import {
  checkAndRolloverTenantUsage,
  createService,
  createTenant,
  DEFAULT_TENANT_ID,
  extendTenantExpiry,
  generateDailyOrdersExcel,
  getAllDocuments,
  getAllSessions,
  getCrmOrders,
  getDashboardStats,
  getSaasDashboardStats,
  getServices,
  getTenantById,
  getTenantByUsername,
  initDb,
  listTenants,
  resetSession,
  sanitizeTenantForUi,
  toggleServiceActive,
  toggleServiceMenu,
  updateOrderStatus,
  updateService,
  updateTenant,
  verifyTenantPassword
} from './db.js';
import { testGeminiApiKey } from './geminiService.js';
import { ensurePaymentQr } from './scripts/generate-qr.js';
import {
  getWhatsAppStatus,
  logoutAndResetWhatsApp,
  requestPairingCode,
  sendOrderStatusNotification,
  startAllActiveTenantBots,
  startWhatsAppBot
} from './whatsappBot.js';

const PORT = Number(process.env.PORT || 4000);
const UPLOADS_DIR = path.resolve(process.env.UPLOADS_DIR || './uploads');
const ASSETS_DIR = path.resolve('./assets');

process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Process] Unhandled Rejection:', reason);
});

initDb();

const app = express();
app.use(express.json({ limit: '8mb' }));
app.use(express.urlencoded({ extended: false }));

const SESSION_SECRET = process.env.SESSION_SECRET || 'abhimex_secret_key_change_me';
const superAdminStore = new session.MemoryStore();
const tenantStore = new session.MemoryStore();

const superAdminSession = session({
  name: 'super_admin_sid',
  store: superAdminStore,
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 24 * 60 * 60 * 1000
  }
});

const tenantSession = session({
  name: 'tenant_sid',
  store: tenantStore,
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 24 * 60 * 60 * 1000
  }
});

function parseCookieHeader(req, cookieName) {
  const raw = String(req.headers?.cookie || '');
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === cookieName) {
      const val = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(val);
      } catch {
        return val;
      }
    }
  }
  return null;
}

function readSessionFromCookie(req, cookieName, store) {
  return new Promise((resolve) => {
    const rawVal = parseCookieHeader(req, cookieName);
    if (!rawVal || !rawVal.startsWith('s:')) {
      return resolve(null);
    }
    const sid = signature.unsign(rawVal.slice(2), SESSION_SECRET);
    if (!sid) {
      return resolve(null);
    }
    store.get(sid, (err, sess) => {
      if (err || !sess || !sess.authenticated) {
        return resolve(null);
      }
      return resolve({ sid, sess });
    });
  });
}

function runSessionMiddleware(mw, req, res) {
  return new Promise((resolve, reject) => {
    mw(req, res, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function destroyCookieSession(req, res, cookieName, store) {
  const info = await readSessionFromCookie(req, cookieName, store);
  if (info?.sid) {
    await new Promise((resolve) => store.destroy(info.sid, () => resolve()));
  }
  res.clearCookie(cookieName);
}

function isBlankOrMaskedKey(val) {
  const trimmed = String(val ?? '').trim();
  return !trimmed || trimmed === 'KEEP_EXISTING' || /[•*]/.test(trimmed);
}

function safeEqualString(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const hashB = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function isJsonRequest(req) {
  return req.path.startsWith('/api/') || (req.headers.accept?.includes('application/json') && !req.headers.accept?.includes('text/html'));
}

async function requireAnyAuth(req, res, next) {
  try {
    const [tenInfo, saInfo] = await Promise.all([
      readSessionFromCookie(req, 'tenant_sid', tenantStore),
      readSessionFromCookie(req, 'super_admin_sid', superAdminStore)
    ]);
    if (tenInfo || saInfo) {
      return next();
    }
    if (isJsonRequest(req)) {
      return res.status(401).json({ error: 'Unauthorized. Please log in.' });
    }
    return res.redirect('/login');
  } catch (err) {
    return next(err);
  }
}

async function requireSuperAdmin(req, res, next) {
  try {
    await runSessionMiddleware(superAdminSession, req, res);
    if (req.session?.authenticated && req.session.role === 'super_admin') {
      return next();
    }
    const tenInfo = await readSessionFromCookie(req, 'tenant_sid', tenantStore);
    if (tenInfo?.sess?.authenticated) {
      return isJsonRequest(req)
        ? res.status(403).json({ error: 'Forbidden: Super Admin access required.' })
        : res.redirect('/dashboard');
    }
    return isJsonRequest(req) ? res.status(401).json({ error: 'Unauthorized' }) : res.redirect('/login');
  } catch (err) {
    return next(err);
  }
}

async function requireTenantContext(req, res, next) {
  try {
    await runSessionMiddleware(tenantSession, req, res);
    let tid = null;
    let actorRole = 'tenant_client';
    let isImpersonating = false;

    if (req.session?.authenticated && req.session.tenantId) {
      tid = req.session.tenantId;
      isImpersonating = Boolean(req.session.impersonating);
      actorRole = isImpersonating ? 'super_admin' : (req.session.role || 'tenant_client');
    } else {
      const saInfo = await readSessionFromCookie(req, 'super_admin_sid', superAdminStore);
      if (saInfo?.sess?.authenticated && saInfo.sess.role === 'super_admin') {
        tid = DEFAULT_TENANT_ID;
        actorRole = 'super_admin';
        isImpersonating = false;
      }
    }

    if (!tid) {
      return isJsonRequest(req) ? res.status(401).json({ error: 'Unauthorized. Please log in.' }) : res.redirect('/login');
    }

    const tenant = checkAndRolloverTenantUsage(tid);
    if (!tenant) {
      return isJsonRequest(req) ? res.status(404).json({ error: 'Tenant not found' }) : res.redirect('/login');
    }
    req.tenantId = tenant.id;
    req.tenant = tenant;
    req.actorRole = actorRole;
    req.isImpersonating = isImpersonating;
    return next();
  } catch (err) {
    return next(err);
  }
}

function toUploadUrl(filePath, tenantId = DEFAULT_TENANT_ID) {
  if (!filePath) return '#';
  const tenantBase = tenantId === DEFAULT_TENANT_ID ? UPLOADS_DIR : path.join(UPLOADS_DIR, tenantId);
  const rel = path.relative(tenantBase, path.resolve(filePath));
  if (rel.startsWith('..') || path.isAbsolute(rel)) return '#';
  return '/uploads/' + rel.split(path.sep).map(encodeURIComponent).join('/');
}

// Public health check (unprotected)
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    whatsapp: getWhatsAppStatus(DEFAULT_TENANT_ID),
    uptimeSeconds: Math.round(process.uptime())
  });
});

// Unified Login & Logout routes (Super Admin + Tenant Clients with separate cookies)
app.get('/login', (req, res) => {
  const hasError = req.query.error === '1';
  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Login — Abhimex WhatsApp AI SaaS</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-slate-900 min-h-screen flex items-center justify-center p-4">
  <div class="w-full max-w-md bg-white rounded-2xl shadow-xl p-8 space-y-6">
    <div class="text-center">
      <div class="inline-flex items-center px-2.5 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[11px] font-bold uppercase tracking-wide mb-2">
        Multi-Tenant SaaS Portal
      </div>
      <h1 class="text-2xl font-bold text-slate-900">Abhimex AI Platform</h1>
      <p class="text-xs text-slate-500 mt-1">Sign in as Super Admin or Business Client</p>
    </div>
    ${
      hasError
        ? '<div class="bg-rose-50 border border-rose-200 text-rose-700 text-xs font-medium px-3 py-2.5 rounded-lg">Invalid username or password. Please try again.</div>'
        : ''
    }
    <form method="POST" action="/login" class="space-y-4">
      <div>
        <label class="block text-xs font-semibold text-slate-700 mb-1">Username</label>
        <input type="text" name="username" required autofocus placeholder="Enter username"
          class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500" />
      </div>
      <div>
        <label class="block text-xs font-semibold text-slate-700 mb-1">Password</label>
        <input type="password" name="password" required placeholder="••••••••"
          class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500" />
      </div>
      <button type="submit"
        class="w-full py-2.5 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-semibold transition">
        Sign In
      </button>
    </form>
  </div>
</body>
</html>`);
});

app.post('/login', async (req, res, next) => {
  try {
    const expectedAdminUser = process.env.ADMIN_USER || 'admin';
    const expectedAdminPass = process.env.ADMIN_PASS || 'Abhimex@2026';
    const { username = '', password = '' } = req.body || {};

    // 1. Super Admin check -> sets ONLY super_admin_sid (never overwrites tenant_sid)
    if (safeEqualString(username, expectedAdminUser) && safeEqualString(password, expectedAdminPass)) {
      await runSessionMiddleware(superAdminSession, req, res);
      req.session.authenticated = true;
      req.session.role = 'super_admin';
      req.session.username = username;
      if (isJsonRequest(req)) {
        return res.json({ ok: true, role: 'super_admin', redirect: '/super-admin' });
      }
      return res.redirect('/super-admin');
    }

    // 2. SaaS Tenant Client check -> sets ONLY tenant_sid (never overwrites super_admin_sid)
    const tenant = getTenantByUsername(username);
    if (tenant && verifyTenantPassword(tenant, password)) {
      await runSessionMiddleware(tenantSession, req, res);
      req.session.authenticated = true;
      req.session.role = 'tenant_client';
      req.session.username = tenant.username;
      req.session.tenantId = tenant.id;
      req.session.impersonating = false;
      if (isJsonRequest(req)) {
        return res.json({ ok: true, role: 'tenant_client', tenantId: tenant.id, redirect: '/dashboard' });
      }
      return res.redirect('/dashboard');
    }

    if (isJsonRequest(req)) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    return res.redirect('/login?error=1');
  } catch (err) {
    return next(err);
  }
});

async function handleScopedLogout(req, res) {
  const explicitScope = String(req.query.scope || req.body?.scope || '').trim().toLowerCase();
  const referer = String(req.headers.referer || '');
  let scope = explicitScope;
  if (!scope) {
    if (referer.includes('/super-admin')) scope = 'super_admin';
    else if (referer.includes('/dashboard')) scope = 'tenant';
    else scope = 'all';
  }

  if (scope === 'super_admin') {
    await destroyCookieSession(req, res, 'super_admin_sid', superAdminStore);
  } else if (scope === 'tenant') {
    await destroyCookieSession(req, res, 'tenant_sid', tenantStore);
  } else {
    await Promise.all([
      destroyCookieSession(req, res, 'super_admin_sid', superAdminStore),
      destroyCookieSession(req, res, 'tenant_sid', tenantStore)
    ]);
  }

  if (isJsonRequest(req)) {
    return res.json({ ok: true });
  }
  return res.redirect('/login');
}

app.post('/logout', (req, res, next) => {
  handleScopedLogout(req, res).catch(next);
});

app.get('/logout', (req, res, next) => {
  handleScopedLogout(req, res).catch(next);
});

app.get('/', async (req, res, next) => {
  try {
    const [tenInfo, saInfo] = await Promise.all([
      readSessionFromCookie(req, 'tenant_sid', tenantStore),
      readSessionFromCookie(req, 'super_admin_sid', superAdminStore)
    ]);
    if (tenInfo?.sess?.authenticated) {
      return res.redirect('/dashboard');
    }
    if (saInfo?.sess?.authenticated) {
      return res.redirect('/super-admin');
    }
    return res.redirect('/login');
  } catch (err) {
    return next(err);
  }
});

// Tenant-isolated upload file serving (prevents cross-tenant KYC file snooping)
app.get('/uploads/*', requireTenantContext, (req, res) => {
  const relPath = String(req.params[0] || '');
  const tenantBase =
    req.tenantId === DEFAULT_TENANT_ID ? UPLOADS_DIR : path.join(UPLOADS_DIR, req.tenantId);
  const fullPath = path.resolve(tenantBase, relPath);
  if (!fullPath.startsWith(tenantBase + path.sep) && fullPath !== tenantBase) {
    return res.status(403).send('Forbidden');
  }
  if (req.tenantId === DEFAULT_TENANT_ID) {
    const firstSeg = path.relative(UPLOADS_DIR, fullPath).split(path.sep)[0];
    if (firstSeg && firstSeg.startsWith('ten_')) {
      return res.status(403).send('Forbidden');
    }
  }
  if (!fs.existsSync(fullPath)) {
    return res.status(404).send('File not found');
  }
  return res.sendFile(fullPath);
});

// Protected payment QR image preview for logged-in tenant
app.get('/api/tenant/qr-image', requireTenantContext, async (req, res) => {
  try {
    let qrPath = req.tenant.qr_image_path ? path.resolve(req.tenant.qr_image_path) : '';
    if (!qrPath || !fs.existsSync(qrPath)) {
      if (req.tenantId === DEFAULT_TENANT_ID) {
        qrPath = await ensurePaymentQr();
      } else {
        return res.status(404).json({ error: 'No payment QR uploaded yet' });
      }
    }
    return res.sendFile(qrPath);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.use('/assets', requireAnyAuth, express.static(ASSETS_DIR));

// ==================== SUPER ADMIN SaaS APIs ====================

app.get('/api/super-admin/tenants', requireSuperAdmin, (_req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const tenants = listTenants().map((t) => ({
      ...sanitizeTenantForUi(checkAndRolloverTenantUsage(t.id) || t),
      whatsapp: getWhatsAppStatus(t.id)
    }));
    res.json({
      stats: getSaasDashboardStats(),
      tenants
    });
  } catch (err) {
    console.error('[SuperAdmin] List tenants error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/super-admin/tenants', requireSuperAdmin, (req, res) => {
  try {
    const created = createTenant(req.body || {});
    if (process.env.SKIP_WA_BOT !== 'true' && created.status === 'active') {
      startWhatsAppBot(created.id).catch((err) => {
        console.error(`[WA][${created.id}] Boot error:`, err.message);
      });
    }
    res.status(201).json({ ok: true, tenant: sanitizeTenantForUi(created) });
  } catch (err) {
    console.error('[SuperAdmin] Create tenant error:', err);
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/super-admin/tenants/:id', requireSuperAdmin, (req, res) => {
  try {
    const updated = updateTenant(req.params.id, req.body || {});
    if (!updated) return res.status(404).json({ error: 'Tenant not found' });
    res.json({ ok: true, tenant: sanitizeTenantForUi(updated) });
  } catch (err) {
    console.error('[SuperAdmin] Update tenant error:', err);
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/super-admin/tenants/:id/extend', requireSuperAdmin, (req, res) => {
  try {
    const days = Number(req.body?.days || 30);
    const updated = extendTenantExpiry(req.params.id, days);
    if (!updated) return res.status(404).json({ error: 'Tenant not found' });
    res.json({ ok: true, tenant: sanitizeTenantForUi(updated) });
  } catch (err) {
    console.error('[SuperAdmin] Extend expiry error:', err);
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/super-admin/tenants/:id/status', requireSuperAdmin, (req, res) => {
  try {
    const current = getTenantById(req.params.id);
    if (!current) return res.status(404).json({ error: 'Tenant not found' });
    const nextStatus =
      req.body?.status === 'active' || req.body?.status === 'suspended'
        ? req.body.status
        : current.status === 'active'
          ? 'suspended'
          : 'active';
    const updated = updateTenant(current.id, { status: nextStatus });
    res.json({ ok: true, tenant: sanitizeTenantForUi(updated) });
  } catch (err) {
    console.error('[SuperAdmin] Status toggle error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Open Client Dashboard (impersonation sets ONLY tenant_sid, preserving super_admin_sid)
app.post('/api/super-admin/impersonate/:id', async (req, res, next) => {
  try {
    const saInfo = await readSessionFromCookie(req, 'super_admin_sid', superAdminStore);
    if (!saInfo?.sess?.authenticated || saInfo.sess.role !== 'super_admin') {
      const tenInfo = await readSessionFromCookie(req, 'tenant_sid', tenantStore);
      if (tenInfo?.sess?.authenticated) {
        return res.status(403).json({ error: 'Forbidden: Super Admin access required.' });
      }
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const tenant = getTenantById(req.params.id);
    if (!tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    const newSid = crypto.randomBytes(24).toString('hex');
    const cookieOpts = {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: 24 * 60 * 60 * 1000,
      path: '/'
    };
    const newSessData = {
      cookie: new session.Cookie(cookieOpts),
      authenticated: true,
      role: 'tenant_client',
      username: tenant.username,
      tenantId: tenant.id,
      impersonating: true,
      impersonatedBy: saInfo.sess.username || 'admin'
    };
    await new Promise((resolve, reject) => {
      tenantStore.set(newSid, newSessData, (err) => (err ? reject(err) : resolve()));
    });
    res.cookie('tenant_sid', `s:${signature.sign(newSid, SESSION_SECRET)}`, cookieOpts);
    return res.json({ ok: true, tenantId: tenant.id, redirect: '/dashboard' });
  } catch (err) {
    return next(err);
  }
});

app.post('/api/super-admin/exit-impersonate', async (req, res, next) => {
  try {
    const [tenInfo, saInfo] = await Promise.all([
      readSessionFromCookie(req, 'tenant_sid', tenantStore),
      readSessionFromCookie(req, 'super_admin_sid', superAdminStore)
    ]);
    if (!saInfo?.sess?.authenticated && !tenInfo?.sess?.impersonating) {
      return tenInfo?.sess?.authenticated
        ? res.status(403).json({ error: 'Forbidden: Super Admin access required.' })
        : res.status(401).json({ error: 'Unauthorized' });
    }
    if (tenInfo?.sess?.impersonating) {
      await destroyCookieSession(req, res, 'tenant_sid', tenantStore);
    }
    return res.json({ ok: true, redirect: '/super-admin' });
  } catch (err) {
    return next(err);
  }
});

// ==================== TENANT CLIENT DASHBOARD APIs ====================

app.get('/api/dashboard', requireTenantContext, (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const tid = req.tenantId;
    const freshTenant = checkAndRolloverTenantUsage(tid) || req.tenant;
    const documents = getAllDocuments(150, tid).map((doc) => ({
      ...doc,
      file_url: toUploadUrl(doc.file_path, tid)
    }));

    res.json({
      role: req.actorRole || 'tenant_client',
      impersonating: Boolean(req.isImpersonating),
      tenant: sanitizeTenantForUi(freshTenant),
      whatsapp: getWhatsAppStatus(tid),
      stats: getDashboardStats(tid),
      sessions: getAllSessions(tid),
      documents,
      orders: getCrmOrders(100, tid),
      services: getServices({ includeInactive: true, tenantId: tid })
    });
  } catch (err) {
    console.error('[API] Dashboard fetch error:', err);
    res.status(500).json({ error: err.message });
  }
});

function handleSaveTenantSettings(req, res) {
  try {
    const {
      office_phones,
      office_address,
      office_hours,
      upi_id,
      api_mode,
      byok_gemini_key
    } = req.body || {};

    const patch = {};
    if (office_phones !== undefined) patch.office_phones = office_phones;
    if (office_address !== undefined) patch.office_address = office_address;
    if (office_hours !== undefined) patch.office_hours = office_hours;
    if (upi_id !== undefined) patch.upi_id = upi_id;
    if (api_mode !== undefined) patch.api_mode = api_mode === 'byok' ? 'byok' : 'managed';
    if (byok_gemini_key !== undefined && !isBlankOrMaskedKey(byok_gemini_key)) {
      patch.byok_gemini_key = String(byok_gemini_key).trim();
    }

    const updated = updateTenant(req.tenantId, patch);
    res.json({ ok: true, tenant: sanitizeTenantForUi(updated) });
  } catch (err) {
    console.error('[API] Tenant settings update error:', err);
    res.status(400).json({ error: err.message });
  }
}

app.put('/api/tenant/settings', requireTenantContext, handleSaveTenantSettings);
app.post('/api/tenant/settings', requireTenantContext, handleSaveTenantSettings);

app.post('/api/tenant/upload-qr', requireTenantContext, (req, res) => {
  try {
    const { dataUrl, fileName } = req.body || {};
    const match = String(dataUrl || '').match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,(.+)$/i);
    if (!match) {
      return res.status(400).json({ error: 'Please upload a valid PNG, JPG, or WEBP image.' });
    }
    const mime = match[1].toLowerCase();
    const ext = mime.includes('png') ? '.png' : mime.includes('webp') ? '.webp' : '.jpg';
    const buffer = Buffer.from(match[2], 'base64');
    if (buffer.length > 5 * 1024 * 1024) {
      return res.status(400).json({ error: 'QR image must be under 5 MB.' });
    }

    const qrDir = path.join(ASSETS_DIR, 'qr', req.tenantId);
    fs.mkdirSync(qrDir, { recursive: true });
    const outPath = path.join(qrDir, `payment_qr${ext}`);
    fs.writeFileSync(outPath, buffer);

    const updated = updateTenant(req.tenantId, { qr_image_path: outPath });
    res.json({
      ok: true,
      fileName: fileName || `payment_qr${ext}`,
      tenant: sanitizeTenantForUi(updated)
    });
  } catch (err) {
    console.error('[API] Tenant QR upload error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tenant/test-api-key', requireTenantContext, async (req, res) => {
  try {
    const rawInput = String(req.body?.apiKey ?? '').trim();
    const candidateKey =
      isBlankOrMaskedKey(rawInput) && req.tenant.byok_gemini_key
        ? String(req.tenant.byok_gemini_key).trim()
        : rawInput;
    if (!candidateKey) {
      return res.status(400).json({ ok: false, error: 'Please enter a Gemini API key or save one first.' });
    }
    const result = await testGeminiApiKey(candidateKey);
    if (result.ok) {
      const updated = updateTenant(req.tenantId, { byok_gemini_key: candidateKey });
      return res.status(200).json({
        ...result,
        message: 'API Key Valid & Saved!',
        tenant: sanitizeTenantForUi(updated)
      });
    }
    return res.status(400).json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/services', requireTenantContext, (req, res) => {
  try {
    res.json({ services: getServices({ includeInactive: true, tenantId: req.tenantId }) });
  } catch (err) {
    console.error('[API] Services list error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/services', requireTenantContext, (req, res) => {
  try {
    const { service_key, name, name_mr, fee, duration, required_docs, notes, is_active, show_in_menu } = req.body || {};
    const created = createService({
      tenant_id: req.tenantId,
      service_key,
      name,
      name_mr,
      fee: Number(fee || 0),
      duration,
      required_docs,
      notes,
      is_active: is_active !== undefined ? Boolean(is_active) : true,
      show_in_menu: Boolean(show_in_menu)
    });
    res.status(201).json({ ok: true, service: created });
  } catch (err) {
    console.error('[API] Create service error:', err);
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/services/:id', requireTenantContext, (req, res) => {
  try {
    const updated = updateService(req.params.id, req.body || {}, req.tenantId);
    if (!updated) {
      return res.status(404).json({ error: 'Service not found' });
    }
    res.json({ ok: true, service: updated });
  } catch (err) {
    console.error('[API] Update service error:', err);
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/services/:id/toggle', requireTenantContext, (req, res) => {
  try {
    const toggled = toggleServiceActive(req.params.id, req.tenantId);
    if (!toggled) {
      return res.status(404).json({ error: 'Service not found' });
    }
    res.json({ ok: true, service: toggled });
  } catch (err) {
    console.error('[API] Toggle service error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/services/:id/menu-toggle', requireTenantContext, (req, res) => {
  try {
    const toggled = toggleServiceMenu(req.params.id, req.tenantId);
    if (!toggled) {
      return res.status(404).json({ error: 'Service not found' });
    }
    res.json({ ok: true, service: toggled });
  } catch (err) {
    console.error('[API] Menu toggle error:', err);
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/sessions/:phone/reset', requireTenantContext, (req, res) => {
  try {
    const phone = String(req.params.phone || '').replace(/\D/g, '');
    if (!phone) {
      return res.status(400).json({ error: 'Valid phone number is required' });
    }
    const session = resetSession(phone, req.tenantId);
    res.json({ ok: true, session });
  } catch (err) {
    console.error('[API] Session reset error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/orders/:orderId/status', requireTenantContext, async (req, res) => {
  try {
    const { orderId } = req.params;
    const { status, remarks } = req.body || {};
    if (!status) {
      return res.status(400).json({ error: 'Status is required' });
    }
    const updatedOrder = updateOrderStatus(orderId, String(status), remarks, req.tenantId);
    if (!updatedOrder) {
      return res.status(404).json({ error: 'Order not found' });
    }

    let notifyResult = { sent: false };
    if (status === 'Ready' || status === 'Approved - Ready to Collect' || status === 'Completed') {
      notifyResult = await sendOrderStatusNotification(updatedOrder, req.tenantId);
    }

    res.json({
      ok: true,
      order: updatedOrder,
      notified: notifyResult.sent,
      notifyError: notifyResult.reason || null
    });
  } catch (err) {
    console.error('[API] Order status update error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/export-excel', requireTenantContext, (req, res) => {
  try {
    const requestedDate = req.query?.date ? String(req.query.date).trim() : undefined;
    const report = generateDailyOrdersExcel(requestedDate, req.tenantId);
    res.download(report.filePath, report.fileName);
  } catch (err) {
    console.error('[API] Excel export error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/whatsapp/status', requireTenantContext, (req, res) => {
  res.json(getWhatsAppStatus(req.tenantId));
});

app.post('/api/whatsapp/pairing-code', requireTenantContext, async (req, res) => {
  try {
    const phone = req.body?.phone;
    if (!phone) {
      return res.status(400).json({ error: 'Phone number is required (e.g. 918605192561)' });
    }
    const result = await requestPairingCode(phone, req.tenantId);
    res.json({ ok: true, ...result, status: getWhatsAppStatus(req.tenantId) });
  } catch (err) {
    console.error('[API] Pairing code error:', err.message);
    res.status(400).json({ error: err.message, status: getWhatsAppStatus(req.tenantId) });
  }
});

app.post('/api/whatsapp/reset', requireTenantContext, async (req, res) => {
  try {
    const status = await logoutAndResetWhatsApp({ tenantId: req.tenantId });
    res.json({ ok: true, status });
  } catch (err) {
    console.error('[API] WhatsApp reset error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ==================== SUPER ADMIN HTML CONSOLE ====================

app.get('/super-admin', requireSuperAdmin, (_req, res) => {
  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Super Admin SaaS Console — Abhimex Platform</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-slate-50 text-slate-900 min-h-screen">
  <header class="bg-slate-900 text-white shadow">
    <div class="max-w-7xl mx-auto px-4 py-4 flex flex-wrap items-center justify-between gap-4">
      <div>
        <div class="flex items-center gap-2">
          <span class="px-2 py-0.5 rounded bg-indigo-500 text-[10px] font-bold uppercase tracking-wider">Super Admin</span>
          <h1 class="text-xl font-bold tracking-tight">Abhimex B2B SaaS Console</h1>
        </div>
        <p class="text-xs text-slate-300 mt-0.5">Manage e-Seva, CSC, Driving School &amp; CA Office Clients</p>
      </div>
      <div class="flex items-center gap-3">
        <button onclick="loadSuperAdmin()" class="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold transition">Refresh</button>
        <form method="POST" action="/logout?scope=super_admin" class="inline">
          <button type="submit" class="px-3 py-1.5 rounded-lg bg-slate-700 hover:bg-rose-600 text-xs font-semibold transition">Logout</button>
        </form>
      </div>
    </div>
  </header>

  <main class="max-w-7xl mx-auto px-4 py-6 space-y-6">
    <div id="sa-toast" class="hidden fixed top-5 right-5 z-50 max-w-sm px-4 py-3 rounded-xl shadow-lg text-xs font-semibold text-white"></div>

    <!-- Summary Cards -->
    <section class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
      <div class="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
        <p class="text-xs font-medium text-slate-500 uppercase">Total Tenants</p>
        <p id="sa-total" class="text-2xl font-bold mt-1 text-slate-900">0</p>
      </div>
      <div class="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
        <p class="text-xs font-medium text-slate-500 uppercase">Active Tenants</p>
        <p id="sa-active" class="text-2xl font-bold mt-1 text-emerald-600">0</p>
      </div>
      <div class="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
        <p class="text-xs font-medium text-slate-500 uppercase">Expired / Suspended</p>
        <p id="sa-locked" class="text-2xl font-bold mt-1 text-rose-600">0</p>
      </div>
      <div class="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
        <p class="text-xs font-medium text-slate-500 uppercase">Total AI Calls (This Month)</p>
        <p id="sa-ai-calls" class="text-2xl font-bold mt-1 text-indigo-600">0</p>
      </div>
    </section>

    <!-- Create New SaaS Client -->
    <section class="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
      <div class="px-5 py-4 border-b border-slate-200 bg-slate-50 flex items-center justify-between">
        <div>
          <h2 class="text-base font-bold text-slate-900">Create New SaaS Client</h2>
          <p class="text-xs text-slate-500">Creates isolated tenant account, WhatsApp session folder, and optional cloned 8 core services.</p>
        </div>
      </div>
      <form onsubmit="createTenantSubmit(event)" class="p-5 grid grid-cols-1 md:grid-cols-3 lg:grid-cols-4 gap-3 text-xs">
        <div>
          <label class="block font-semibold text-slate-700 mb-1">Business Name *</label>
          <input id="new-biz" type="text" required placeholder="e.g. Patil e-Seva Kendra" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
        </div>
        <div>
          <label class="block font-semibold text-slate-700 mb-1">Owner Name *</label>
          <input id="new-owner" type="text" required placeholder="e.g. Suresh Patil" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
        </div>
        <div>
          <label class="block font-semibold text-slate-700 mb-1">Login Username *</label>
          <input id="new-user" type="text" required placeholder="e.g. patil_eseva" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
        </div>
        <div>
          <label class="block font-semibold text-slate-700 mb-1">Login Password *</label>
          <input id="new-pass" type="password" required placeholder="Min 6 chars" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
        </div>
        <div>
          <label class="block font-semibold text-slate-700 mb-1">Owner WhatsApp Phone *</label>
          <input id="new-owner-phone" type="text" required placeholder="9198XXXXXXXX" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
        </div>
        <div>
          <label class="block font-semibold text-slate-700 mb-1">Office Phones (Displayed to Customers)</label>
          <input id="new-office-phones" type="text" placeholder="98XXXXXXXX / 97XXXXXXXX" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
        </div>
        <div>
          <label class="block font-semibold text-slate-700 mb-1">Plan Tier</label>
          <select id="new-plan" class="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white">
            <option value="Starter">Starter (₹999/mo)</option>
            <option value="Pro">Pro (₹1,999/mo)</option>
            <option value="Enterprise">Enterprise / BYOK</option>
          </select>
        </div>
        <div>
          <label class="block font-semibold text-slate-700 mb-1">Expiry Date (YYYY-MM-DD)</label>
          <input id="new-expiry" type="date" required class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
        </div>
        <div>
          <label class="block font-semibold text-slate-700 mb-1">Monthly AI Limit</label>
          <input id="new-limit" type="number" min="0" value="600" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
        </div>
        <div>
          <label class="block font-semibold text-slate-700 mb-1">Storage Mode</label>
          <select id="new-storage" class="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white">
            <option value="standalone_excel">Standalone Mini-CRM + Excel</option>
            <option value="abhimex_crm">External Abhimex CRM SQLite</option>
          </select>
        </div>
        <div>
          <label class="block font-semibold text-slate-700 mb-1">API Mode</label>
          <select id="new-api-mode" class="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white">
            <option value="managed">Managed Quota</option>
            <option value="byok">BYOK (Client Gemini Key)</option>
          </select>
        </div>
        <div class="flex flex-col justify-end gap-2">
          <label class="inline-flex items-center gap-2 text-slate-700 font-medium">
            <input id="new-clone" type="checkbox" checked class="rounded border-slate-300 text-indigo-600" />
            Clone 8 Core Services
          </label>
          <button type="submit" class="w-full py-2 px-4 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold transition">
            + Create Tenant Client
          </button>
        </div>
      </form>
    </section>

    <!-- Tenants Management Table -->
    <section class="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
      <div class="px-5 py-4 border-b border-slate-200">
        <h2 class="text-base font-bold text-slate-900">SaaS Client Tenants</h2>
        <p class="text-xs text-slate-500">One-click renewals, suspend/activate, limit edits, and client portal impersonation.</p>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="bg-slate-50 text-slate-600 uppercase">
            <tr>
              <th class="px-4 py-3">Business &amp; Login</th>
              <th class="px-4 py-3">Plan &amp; Expiry</th>
              <th class="px-4 py-3">AI Quota / Mode</th>
              <th class="px-4 py-3">Storage &amp; WA</th>
              <th class="px-4 py-3 text-right">Quick Actions</th>
            </tr>
          </thead>
          <tbody id="tenants-body" class="divide-y divide-slate-100"></tbody>
        </table>
      </div>
    </section>
  </main>

  <!-- Edit Tenant Modal -->
  <div id="edit-tenant-modal" class="hidden fixed inset-0 bg-slate-900/60 flex items-center justify-center p-4 z-50">
    <div class="bg-white rounded-2xl shadow-xl w-full max-w-lg overflow-hidden">
      <div class="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
        <h3 id="et-title" class="text-base font-bold text-slate-900">Edit Tenant</h3>
        <button type="button" onclick="closeEditTenantModal()" class="text-slate-400 hover:text-slate-700 text-lg font-bold">&times;</button>
      </div>
      <form onsubmit="saveTenantEdit(event)" class="p-5 space-y-3 text-xs">
        <input type="hidden" id="et-id" />
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Plan Name</label>
            <input id="et-plan" type="text" required class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Expiry Date</label>
            <input id="et-expiry" type="date" required class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Monthly AI Limit</label>
            <input id="et-limit" type="number" min="0" required class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
          <div>
            <label class="block font-semibold text-slate-700 mb-1">API Mode</label>
            <select id="et-api-mode" class="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white">
              <option value="managed">Managed Quota</option>
              <option value="byok">BYOK (Unlimited)</option>
            </select>
          </div>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Storage Mode</label>
            <select id="et-storage" class="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white">
              <option value="standalone_excel">standalone_excel</option>
              <option value="abhimex_crm">abhimex_crm</option>
            </select>
          </div>
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Reset Password (Optional)</label>
            <input id="et-password" type="password" placeholder="Leave blank to keep" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
        </div>
        <div>
          <label class="block font-semibold text-slate-700 mb-1">External CRM SQLite Path (if abhimex_crm)</label>
          <input id="et-crm-path" type="text" placeholder="/var/www/abhimex-crm/data/tenants/ten_xxxx.db" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
        </div>
        <div class="flex justify-end gap-2 pt-2 border-t border-slate-200">
          <button type="button" onclick="closeEditTenantModal()" class="px-4 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 font-semibold">Cancel</button>
          <button type="submit" class="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-semibold">Save Changes</button>
        </div>
      </form>
    </div>
  </div>

  <script>
    let allTenants = [];
    const defaultExp = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    document.getElementById('new-expiry').value = defaultExp;

    function esc(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function showToast(msg, isErr = false) {
      const el = document.getElementById('sa-toast');
      el.textContent = msg;
      el.className = 'fixed top-5 right-5 z-50 max-w-sm px-4 py-3 rounded-xl shadow-lg text-xs font-semibold text-white ' +
        (isErr ? 'bg-rose-600' : 'bg-emerald-600');
      el.classList.remove('hidden');
      setTimeout(() => el.classList.add('hidden'), 3500);
    }

    async function loadSuperAdmin() {
      const res = await fetch('/api/super-admin/tenants');
      if (res.status === 401) { window.location.href = '/login'; return; }
      const data = await res.json();
      allTenants = data.tenants || [];
      document.getElementById('sa-total').textContent = data.stats.totalTenants;
      document.getElementById('sa-active').textContent = data.stats.activeTenants;
      document.getElementById('sa-locked').textContent = data.stats.lockedTenants;
      document.getElementById('sa-ai-calls').textContent = data.stats.totalAiCallsThisMonth;

      const body = document.getElementById('tenants-body');
      body.innerHTML = allTenants.map((t) => {
        const lockedBadge = t.is_locked
          ? '<span class="px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 font-semibold">' + (t.status === 'suspended' ? 'Suspended' : 'Expired') + '</span>'
          : '<span class="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-semibold">Active</span>';
        const quotaLabel = t.api_mode === 'byok'
          ? '<span class="font-bold text-indigo-700">BYOK</span> (' + t.ai_calls_used + ' calls)'
          : '<span class="font-bold">' + t.ai_calls_used + ' / ' + t.monthly_ai_limit + '</span>';
        const waStatus = t.whatsapp?.status || 'disconnected';
        return '<tr class="hover:bg-slate-50 align-top">' +
          '<td class="px-4 py-3"><div class="font-bold text-slate-900">' + esc(t.business_name) + '</div>' +
            '<div class="text-[11px] text-slate-500">' + esc(t.owner_name) + ' • <code>' + esc(t.username) + '</code> • <code>' + esc(t.id) + '</code></div>' +
            '<div class="text-[11px] text-slate-500">Owner: +' + esc(t.owner_phone) + ' | Office: ' + esc(t.office_phones) + '</div></td>' +
          '<td class="px-4 py-3 space-y-1"><div>' + lockedBadge + ' <span class="font-semibold text-slate-700">' + esc(t.plan_name) + '</span></div>' +
            '<div class="text-[11px] text-slate-600">Exp: <span class="font-mono">' + esc(t.expiry_date) + '</span></div></td>' +
          '<td class="px-4 py-3"><div>' + quotaLabel + '</div><div class="text-[11px] text-slate-500">Month: ' + esc(t.usage_month) + '</div></td>' +
          '<td class="px-4 py-3"><div><code>' + esc(t.storage_mode) + '</code></div>' +
            '<div class="text-[11px] text-slate-600 mt-0.5">WA: <span class="font-semibold">' + esc(waStatus) + '</span></div></td>' +
          '<td class="px-4 py-3 text-right space-x-1 whitespace-nowrap">' +
            '<button onclick="extendTenant(\\'' + esc(t.id) + '\\', 30)" class="px-2 py-1 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 font-semibold">+30 Days</button>' +
            '<button onclick="extendTenant(\\'' + esc(t.id) + '\\', 365)" class="px-2 py-1 rounded bg-teal-50 text-teal-700 border border-teal-200 hover:bg-teal-100 font-semibold">+365 Days</button>' +
            '<button onclick="toggleTenantStatus(\\'' + esc(t.id) + '\\')" class="px-2 py-1 rounded bg-amber-50 text-amber-800 border border-amber-200 hover:bg-amber-100 font-semibold">' + (t.status === 'active' ? 'Suspend' : 'Activate') + '</button>' +
            '<button onclick="openEditTenant(\\'' + esc(t.id) + '\\')" class="px-2 py-1 rounded bg-slate-100 text-slate-700 border border-slate-300 hover:bg-slate-200 font-semibold">Edit Limits</button>' +
            '<button onclick="impersonateTenant(\\'' + esc(t.id) + '\\')" class="px-2 py-1 rounded bg-indigo-600 text-white hover:bg-indigo-500 font-semibold">Open Dashboard</button>' +
          '</td>' +
        '</tr>';
      }).join('');
    }

    async function createTenantSubmit(e) {
      e.preventDefault();
      const payload = {
        business_name: document.getElementById('new-biz').value.trim(),
        owner_name: document.getElementById('new-owner').value.trim(),
        username: document.getElementById('new-user').value.trim(),
        password: document.getElementById('new-pass').value,
        owner_phone: document.getElementById('new-owner-phone').value.trim(),
        office_phones: document.getElementById('new-office-phones').value.trim(),
        plan_name: document.getElementById('new-plan').value,
        expiry_date: document.getElementById('new-expiry').value,
        monthly_ai_limit: Number(document.getElementById('new-limit').value || 600),
        storage_mode: document.getElementById('new-storage').value,
        api_mode: document.getElementById('new-api-mode').value,
        clone_default_services: document.getElementById('new-clone').checked
      };
      const res = await fetch('/api/super-admin/tenants', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) { showToast(data.error || 'Failed to create tenant', true); return; }
      e.target.reset();
      document.getElementById('new-expiry').value = defaultExp;
      document.getElementById('new-limit').value = '600';
      document.getElementById('new-clone').checked = true;
      showToast('Created client: ' + data.tenant.business_name);
      await loadSuperAdmin();
    }

    async function extendTenant(id, days) {
      const res = await fetch('/api/super-admin/tenants/' + encodeURIComponent(id) + '/extend', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ days })
      });
      if (!res.ok) { showToast('Failed extending expiry', true); return; }
      showToast('Extended subscription by +' + days + ' days');
      await loadSuperAdmin();
    }

    async function toggleTenantStatus(id) {
      const res = await fetch('/api/super-admin/tenants/' + encodeURIComponent(id) + '/status', { method: 'POST' });
      if (!res.ok) { showToast('Status update failed', true); return; }
      await loadSuperAdmin();
    }

    function openEditTenant(id) {
      const t = allTenants.find((x) => x.id === id);
      if (!t) return;
      document.getElementById('et-title').textContent = 'Edit Client: ' + t.business_name;
      document.getElementById('et-id').value = t.id;
      document.getElementById('et-plan').value = t.plan_name;
      document.getElementById('et-expiry').value = t.expiry_date;
      document.getElementById('et-limit').value = t.monthly_ai_limit;
      document.getElementById('et-api-mode').value = t.api_mode;
      document.getElementById('et-storage').value = t.storage_mode;
      document.getElementById('et-crm-path').value = t.crm_db_path || '';
      document.getElementById('et-password').value = '';
      document.getElementById('edit-tenant-modal').classList.remove('hidden');
    }

    function closeEditTenantModal() {
      document.getElementById('edit-tenant-modal').classList.add('hidden');
    }

    async function saveTenantEdit(e) {
      e.preventDefault();
      const id = document.getElementById('et-id').value;
      const payload = {
        plan_name: document.getElementById('et-plan').value.trim(),
        expiry_date: document.getElementById('et-expiry').value,
        monthly_ai_limit: Number(document.getElementById('et-limit').value),
        api_mode: document.getElementById('et-api-mode').value,
        storage_mode: document.getElementById('et-storage').value,
        crm_db_path: document.getElementById('et-crm-path').value.trim()
      };
      const pass = document.getElementById('et-password').value;
      if (pass) payload.password = pass;

      const res = await fetch('/api/super-admin/tenants/' + encodeURIComponent(id), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) { showToast(data.error || 'Update failed', true); return; }
      closeEditTenantModal();
      showToast('Updated tenant limits & settings');
      await loadSuperAdmin();
    }

    async function impersonateTenant(id) {
      const res = await fetch('/api/super-admin/impersonate/' + encodeURIComponent(id), { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.redirect) {
        window.location.href = data.redirect;
      }
    }

    loadSuperAdmin();
  </script>
</body>
</html>`);
});

// ==================== TENANT CLIENT DASHBOARD ====================

app.get('/dashboard', requireTenantContext, (_req, res) => {
  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>WhatsApp AI Client Dashboard — Abhimex Platform</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-slate-50 text-slate-900 min-h-screen">
  <div id="impersonate-banner" class="hidden bg-amber-500 text-slate-950 text-xs font-bold py-2 px-4 text-center flex items-center justify-center gap-3">
    <span id="impersonate-text"></span>
    <button onclick="exitImpersonation()" class="px-2.5 py-0.5 rounded bg-slate-900 text-white hover:bg-slate-800">Back to Super Admin</button>
  </div>

  <header class="bg-slate-900 text-white shadow">
    <div class="max-w-7xl mx-auto px-4 py-4 flex flex-wrap items-center justify-between gap-4">
      <div>
        <div class="flex flex-wrap items-center gap-2">
          <h1 id="hdr-biz-name" class="text-xl font-bold tracking-tight">Abhimex Multiservices — WhatsApp AI CRM</h1>
          <span id="hdr-sub-badge" class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500/20 text-emerald-200 border border-emerald-400/40">Active</span>
        </div>
        <p id="hdr-biz-sub" class="text-xs text-slate-300 mt-0.5">WhatsApp AI Automation &amp; Mini-CRM</p>
      </div>
      <div class="flex items-center gap-3">
        <button id="wa-badge" type="button" onclick="toggleConnectionPanel()" title="Click to manage WhatsApp Device Connection"
          class="inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold bg-slate-700 text-slate-200 hover:opacity-90 cursor-pointer transition">
          <span class="w-2 h-2 rounded-full bg-amber-400"></span>
          Checking WhatsApp...
        </button>
        <button onclick="refreshDashboard()" class="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold transition">
          Refresh
        </button>
        <form method="POST" action="/logout?scope=tenant" class="inline">
          <button type="submit" class="px-3 py-1.5 rounded-lg bg-slate-700 hover:bg-rose-600 text-xs font-semibold transition">
            Logout
          </button>
        </form>
      </div>
    </div>
  </header>

  <main class="max-w-7xl mx-auto px-4 py-6 space-y-6">
    <div id="dashboard-toast" class="hidden fixed top-5 right-5 z-50 max-w-sm px-4 py-3 rounded-xl shadow-lg text-xs font-semibold text-white transition-all"></div>

    <!-- Summary Cards + Quota Progress -->
    <section class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
      <div class="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
        <p class="text-xs font-medium text-slate-500 uppercase">Confirmed Orders</p>
        <p id="stat-orders" class="text-2xl font-bold mt-1 text-slate-900">0</p>
      </div>
      <div class="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
        <p class="text-xs font-medium text-slate-500 uppercase">Verified Revenue</p>
        <p id="stat-revenue" class="text-2xl font-bold mt-1 text-emerald-600">₹0</p>
      </div>
      <div class="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
        <p class="text-xs font-medium text-slate-500 uppercase">Active Sessions</p>
        <p id="stat-sessions" class="text-2xl font-bold mt-1 text-indigo-600">0</p>
      </div>
      <div class="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
        <p class="text-xs font-medium text-slate-500 uppercase">Verified Docs</p>
        <p id="stat-docs" class="text-2xl font-bold mt-1 text-slate-900">0</p>
      </div>
      <div class="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
        <div class="flex items-center justify-between">
          <p class="text-xs font-medium text-slate-500 uppercase">Monthly AI Quota</p>
          <span id="quota-mode-pill" class="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 text-[10px] font-bold uppercase">Managed</span>
        </div>
        <p id="quota-text" class="text-sm font-bold mt-1.5 text-slate-900">0 / 600</p>
        <div class="w-full h-2 bg-slate-100 rounded-full overflow-hidden mt-2">
          <div id="quota-bar" class="h-full bg-indigo-600 transition-all" style="width: 0%"></div>
        </div>
      </div>
    </section>

    <!-- WhatsApp Device Connection Manager -->
    <section id="wa-connection-panel" class="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
      <div class="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-slate-50">
        <div>
          <h2 class="text-base font-bold text-slate-900">WhatsApp Device Connection</h2>
          <p id="wa-panel-subtitle" class="text-xs text-slate-500">Link your WhatsApp number via QR Code or Phone Pairing Code.</p>
        </div>
        <div class="flex items-center gap-2">
          <button id="wa-reset-btn" type="button" onclick="resetWhatsAppDevice()" class="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold transition">
            Generate New QR / Reset Session
          </button>
          <button id="wa-collapse-btn" type="button" onclick="toggleConnectionPanel(false)" class="hidden px-3 py-1.5 rounded-lg bg-slate-200 hover:bg-slate-300 text-slate-700 text-xs font-semibold transition">
            Collapse
          </button>
        </div>
      </div>

      <div id="wa-connected-view" class="hidden p-5 flex flex-wrap items-center justify-between gap-4 bg-emerald-50/50">
        <div class="space-y-1">
          <div class="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 text-xs font-semibold">
            <span class="w-2 h-2 rounded-full bg-emerald-500"></span>
            WhatsApp Connected &amp; Listening
          </div>
          <p class="text-sm font-bold text-slate-900 mt-1">
            Device: <span id="wa-connected-phone" class="font-mono">+91...</span>
            <span id="wa-connected-name" class="text-slate-600 font-normal"></span>
          </p>
        </div>
        <button type="button" onclick="resetWhatsAppDevice(true)" class="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold transition">
          Logout WhatsApp Device
        </button>
      </div>

      <div id="wa-link-view" class="p-5 space-y-4">
        <div class="flex border-b border-slate-200 gap-2">
          <button id="tab-qr-btn" type="button" onclick="switchWaTab('qr')" class="px-4 py-2 text-xs font-semibold border-b-2 border-indigo-600 text-indigo-700">
            Scan QR Code
          </button>
          <button id="tab-pairing-btn" type="button" onclick="switchWaTab('pairing')" class="px-4 py-2 text-xs font-semibold border-b-2 border-transparent text-slate-500 hover:text-slate-800">
            Link with Phone Number (Pairing Code)
          </button>
        </div>

        <div id="wa-error-box" class="hidden bg-rose-50 border border-rose-200 text-rose-700 text-xs px-3 py-2 rounded-lg"></div>

        <div id="wa-tab-qr" class="flex flex-col sm:flex-row items-center gap-6">
          <div class="w-56 h-56 rounded-xl border-2 border-dashed border-slate-300 bg-slate-50 flex items-center justify-center p-2">
            <img id="wa-qr-img" src="" alt="WhatsApp QR Code" class="hidden w-full h-full object-contain rounded-lg" />
            <div id="wa-qr-placeholder" class="text-center text-xs text-slate-500 px-4">
              Waiting for WhatsApp QR code... Click <strong>Generate New QR / Reset Session</strong> if needed.
            </div>
          </div>
          <div class="text-xs text-slate-600 space-y-2 max-w-md">
            <p class="font-semibold text-slate-900">How to link via QR Code:</p>
            <ol class="list-decimal list-inside space-y-1">
              <li>Open <strong>WhatsApp</strong> on your phone.</li>
              <li>Go to <strong>Settings → Linked Devices → Link a Device</strong>.</li>
              <li>Point your camera at the QR code on the left.</li>
            </ol>
          </div>
        </div>

        <div id="wa-tab-pairing" class="hidden space-y-4 max-w-lg">
          <form onsubmit="requestWaPairingCode(event)" class="flex flex-wrap items-center gap-2">
            <input id="pairing-phone-input" type="text" required placeholder="Enter 10 or 12-digit WhatsApp number"
              class="flex-1 min-w-[240px] px-3 py-2 text-xs border border-slate-300 rounded-lg" />
            <button id="get-pairing-btn" type="submit" class="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition">
              Get Pairing Code
            </button>
          </form>
          <div id="pairing-code-card" class="hidden bg-indigo-50 border border-indigo-200 rounded-xl p-4 space-y-1.5">
            <p class="text-xs font-semibold text-indigo-900">Your 8-Digit WhatsApp Pairing Code:</p>
            <p id="pairing-code-value" class="text-3xl font-mono font-extrabold tracking-widest text-indigo-700"></p>
            <p class="text-xs text-indigo-800">On your phone: <strong>WhatsApp → Linked Devices → Link with phone number instead</strong>.</p>
          </div>
        </div>
      </div>
    </section>

    <!-- Branding, Payment QR & AI API Mode Settings -->
    <section class="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
      <div class="px-5 py-4 border-b border-slate-200 bg-slate-50">
        <h2 class="text-base font-bold text-slate-900">Business Branding, Payment QR &amp; Gemini API Settings</h2>
        <p class="text-xs text-slate-500">Customize office contact info, UPI QR code, and switch between Managed Quota or Bring Your Own Key (BYOK).</p>
      </div>
      <div class="p-5 grid grid-cols-1 lg:grid-cols-3 gap-6 text-xs">
        <form onsubmit="saveTenantSettings(event)" class="lg:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Office Phones (Bot Escalation)</label>
            <input id="set-office-phones" type="text" required class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Office Hours</label>
            <input id="set-office-hours" type="text" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
          <div class="sm:col-span-2">
            <label class="block font-semibold text-slate-700 mb-1">Office Address</label>
            <input id="set-office-address" type="text" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Merchant UPI ID (Strict Verification)</label>
            <input id="set-upi-id" type="text" placeholder="e.g. yourname@okicici" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
          <div>
            <label class="block font-semibold text-slate-700 mb-1">AI API Mode</label>
            <select id="set-api-mode" onchange="toggleByokBox()" class="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white">
              <option value="managed">Managed Quota</option>
              <option value="byok">Bring Your Own Gemini Key (Unlimited)</option>
            </select>
          </div>
          <div id="byok-key-wrap" class="sm:col-span-2 hidden bg-indigo-50/60 border border-indigo-200 rounded-xl p-3 space-y-2">
            <label class="block font-semibold text-indigo-900">Your Google Gemini API Key (BYOK)</label>
            <div class="flex flex-wrap gap-2">
              <input id="set-byok-key" type="password" value="" autocomplete="new-password" placeholder="Paste your Gemini API Key" class="flex-1 min-w-[200px] px-3 py-2 border border-indigo-300 rounded-lg bg-white" />
              <button type="button" onclick="testByokKey()" class="px-3 py-2 rounded-lg bg-indigo-100 hover:bg-indigo-200 text-indigo-800 font-semibold border border-indigo-300">
                Test API Key
              </button>
            </div>
            <p id="byok-status-hint" class="text-[11px] text-indigo-700"></p>
          </div>
          <div class="sm:col-span-2 pt-1">
            <button type="submit" class="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-semibold transition">
              Save Branding &amp; API Settings
            </button>
          </div>
        </form>

        <div class="border border-slate-200 rounded-xl p-4 bg-slate-50 flex flex-col items-center justify-between gap-3">
          <div class="text-center">
            <p class="font-bold text-slate-800">Payment QR Code Image</p>
            <p class="text-[11px] text-slate-500">Sent automatically when documents are verified</p>
          </div>
          <img id="tenant-qr-preview" src="/api/tenant/qr-image" alt="Payment QR" class="w-36 h-36 object-contain rounded-lg border border-slate-200 bg-white p-1" onerror="this.style.opacity='0.3'" />
          <label class="w-full text-center cursor-pointer px-3 py-2 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 font-semibold text-slate-700">
            Upload New QR Image (PNG/JPG)
            <input type="file" accept="image/png,image/jpeg,image/webp" class="hidden" onchange="uploadTenantQr(this)" />
          </label>
        </div>
      </div>
    </section>

    <!-- Manage Services (Top 9 WhatsApp Menu Selector) -->
    <section class="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
      <div class="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div class="flex flex-wrap items-center gap-2.5">
            <h2 class="text-base font-bold text-slate-900">Manage Services (Fee, Duration &amp; Docs)</h2>
            <span id="menu-counter-badge" class="px-2.5 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-xs font-semibold border border-indigo-200">
              WhatsApp Menu Selected: 0 / 9
            </span>
          </div>
          <p class="text-xs text-slate-500 mt-0.5">Live catalog stored in SQLite — pick up to 9 active services for Option 1 in WhatsApp (Option 10 is always Other Service).</p>
        </div>
        <button onclick="openServiceModal()" class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition">
          + Add New Service
        </button>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="bg-slate-50 text-slate-600 uppercase">
            <tr>
              <th class="px-4 py-3">Service</th>
              <th class="px-4 py-3">Fee</th>
              <th class="px-4 py-3">Duration</th>
              <th class="px-4 py-3">Required Documents</th>
              <th class="px-4 py-3 text-center">WhatsApp Menu (Max 9)</th>
              <th class="px-4 py-3">Status</th>
              <th class="px-4 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody id="services-body" class="divide-y divide-slate-100"></tbody>
        </table>
      </div>
    </section>

    <!-- Active Customer Sessions -->
    <section class="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
      <div class="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-base font-bold text-slate-900">Active Customer Sessions</h2>
          <p class="text-xs text-slate-500">Live workflow state, base + add-on fees, collected vs. remaining docs, and session reset.</p>
        </div>
        <div class="flex items-center gap-2">
          <input id="manual-reset-phone" type="text" placeholder="e.g. 919876543210" class="px-3 py-1.5 text-xs border border-slate-300 rounded-lg" />
          <button onclick="resetManualPhone()" class="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold transition">
            Test Reset Session
          </button>
        </div>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="bg-slate-50 text-slate-600 uppercase">
            <tr>
              <th class="px-4 py-3">Customer</th>
              <th class="px-4 py-3">State</th>
              <th class="px-4 py-3">Service &amp; Fee</th>
              <th class="px-4 py-3">Docs Progress</th>
              <th class="px-4 py-3">Last Message</th>
              <th class="px-4 py-3 text-right">Action</th>
            </tr>
          </thead>
          <tbody id="sessions-body" class="divide-y divide-slate-100"></tbody>
        </table>
      </div>
    </section>

    <!-- Orders & Built-in Mini-CRM -->
    <section class="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
      <div class="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-base font-bold text-slate-900">Orders &amp; Mini-CRM</h2>
          <p class="text-xs text-slate-500">Auto-logged after strict receiver, date, amount &amp; duplicate-UTR verification.</p>
        </div>
        <a href="/api/export-excel" class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition">
          📥 Download Today's Excel
        </a>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="bg-slate-50 text-slate-600 uppercase">
            <tr>
              <th class="px-4 py-3">Order ID</th>
              <th class="px-4 py-3">Customer</th>
              <th class="px-4 py-3">Service</th>
              <th class="px-4 py-3">Amount / UTR</th>
              <th class="px-4 py-3">Extracted KYC</th>
              <th class="px-4 py-3">Status &amp; Remarks</th>
            </tr>
          </thead>
          <tbody id="orders-body" class="divide-y divide-slate-100"></tbody>
        </table>
      </div>
    </section>

    <!-- Collected Documents -->
    <section class="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
      <div class="px-5 py-4 border-b border-slate-200">
        <h2 class="text-base font-bold text-slate-900">Collected Documents</h2>
        <p class="text-xs text-slate-500">All tenant-isolated photos &amp; PDFs checked by Gemini Vision.</p>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="bg-slate-50 text-slate-600 uppercase">
            <tr>
              <th class="px-4 py-3">Phone / Order</th>
              <th class="px-4 py-3">Document Type</th>
              <th class="px-4 py-3">AI Check</th>
              <th class="px-4 py-3">Extracted KYC</th>
              <th class="px-4 py-3">File Link</th>
              <th class="px-4 py-3">Uploaded At</th>
            </tr>
          </thead>
          <tbody id="docs-body" class="divide-y divide-slate-100"></tbody>
        </table>
      </div>
    </section>
  </main>

  <!-- Add / Edit Service Modal -->
  <div id="service-modal" class="hidden fixed inset-0 bg-slate-900/60 flex items-center justify-center p-4 z-50">
    <div class="bg-white rounded-2xl shadow-xl w-full max-w-lg overflow-hidden">
      <div class="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
        <h3 id="svc-modal-title" class="text-base font-bold text-slate-900">Add / Edit Service</h3>
        <button type="button" onclick="closeServiceModal()" class="text-slate-400 hover:text-slate-700 text-lg font-bold">&times;</button>
      </div>
      <form onsubmit="saveService(event)" class="p-5 space-y-3.5 text-xs">
        <input type="hidden" id="svc-id" />
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Service Name (English) *</label>
            <input id="svc-name" type="text" required placeholder="e.g. Caste Certificate" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Service Name (Marathi)</label>
            <input id="svc-name-mr" type="text" placeholder="e.g. जातीचा दाखला" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Service Key</label>
            <input id="svc-key" type="text" placeholder="auto-generated" class="w-full px-3 py-2 border border-slate-300 rounded-lg disabled:bg-slate-100" />
          </div>
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Fee (₹) *</label>
            <input id="svc-fee" type="number" min="0" required class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Duration *</label>
            <input id="svc-duration" type="text" required placeholder="7-10 working days" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
        </div>
        <div>
          <label class="block font-semibold text-slate-700 mb-1">Required Documents (one per line)</label>
          <textarea id="svc-docs" rows="4" placeholder="Aadhaar Card&#10;PAN Card&#10;Passport Size Photo" class="w-full px-3 py-2 border border-slate-300 rounded-lg"></textarea>
        </div>
        <div>
          <label class="block font-semibold text-slate-700 mb-1">Notes</label>
          <input id="svc-notes" type="text" placeholder="Optional customer instructions" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
        </div>
        <label class="inline-flex items-center gap-2 font-medium text-slate-700">
          <input id="svc-active" type="checkbox" checked class="rounded border-slate-300 text-indigo-600" />
          Active (visible to WhatsApp AI bot)
        </label>
        <div class="flex justify-end gap-2 pt-2 border-t border-slate-200">
          <button type="button" onclick="closeServiceModal()" class="px-4 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 font-semibold">Cancel</button>
          <button type="submit" class="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-semibold">Save Service</button>
        </div>
      </form>
    </div>
  </div>

  <script>
    let latestServices = [];
    let latestWaStatus = {};
    let forcePanelOpen = false;
    let activeWaTab = 'qr';
    let settingsInitialized = false;
    let toastTimer = null;

    function esc(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function showToast(msg, isError = false) {
      const el = document.getElementById('dashboard-toast');
      if (!el) return;
      el.textContent = msg;
      el.className = 'fixed top-5 right-5 z-50 max-w-sm px-4 py-3 rounded-xl shadow-lg text-xs font-semibold text-white ' +
        (isError ? 'bg-rose-600' : 'bg-emerald-600');
      el.classList.remove('hidden');
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => el.classList.add('hidden'), 3500);
    }

    async function exitImpersonation() {
      const res = await fetch('/api/super-admin/exit-impersonate', { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.redirect) window.location.href = data.redirect;
    }

    function toggleByokBox() {
      const mode = document.getElementById('set-api-mode').value;
      document.getElementById('byok-key-wrap').classList.toggle('hidden', mode !== 'byok');
    }

    async function saveTenantSettings(e) {
      e.preventDefault();
      const keyInput = document.getElementById('set-byok-key');
      const payload = {
        office_phones: document.getElementById('set-office-phones').value.trim(),
        office_hours: document.getElementById('set-office-hours').value.trim(),
        office_address: document.getElementById('set-office-address').value.trim(),
        upi_id: document.getElementById('set-upi-id').value.trim(),
        api_mode: document.getElementById('set-api-mode').value
      };
      if (keyInput.value.trim()) {
        payload.byok_gemini_key = keyInput.value.trim();
      }
      const res = await fetch('/api/tenant/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (res.status === 401) { window.location.href = '/login'; return; }
      const data = await res.json();
      if (!res.ok) { showToast(data.error || 'Failed saving settings', true); return; }
      keyInput.value = '';
      settingsInitialized = false;
      showToast('Branding & API settings saved!');
      await refreshDashboard();
    }

    async function testByokKey() {
      const keyInput = document.getElementById('set-byok-key');
      const apiKey = keyInput.value.trim();
      const hint = document.getElementById('byok-status-hint');
      hint.textContent = 'Testing key with Gemini API...';
      const res = await fetch('/api/tenant/test-api-key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey })
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        hint.textContent = '✅ ' + (data.message || 'API Key Valid & Saved!') + (data.model ? ' (' + data.model + ')' : '');
        showToast(data.message || 'API Key Valid & Saved!');
        keyInput.value = '';
        settingsInitialized = false;
        await refreshDashboard();
      } else {
        hint.textContent = '❌ ' + (data.error || 'Key verification failed');
        showToast(data.error || 'API key test failed', true);
      }
    }

    async function uploadTenantQr(inputEl) {
      const file = inputEl?.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        const res = await fetch('/api/tenant/upload-qr', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dataUrl: reader.result, fileName: file.name })
        });
        const data = await res.json();
        if (!res.ok) { showToast(data.error || 'QR upload failed', true); return; }
        const img = document.getElementById('tenant-qr-preview');
        img.style.opacity = '1';
        img.src = '/api/tenant/qr-image?t=' + Date.now();
        showToast('Payment QR updated!');
      };
      reader.readAsDataURL(file);
    }

    function toggleConnectionPanel(explicitState = null) {
      const panel = document.getElementById('wa-connection-panel');
      if (explicitState === true) {
        forcePanelOpen = true;
        panel.classList.remove('hidden');
      } else if (explicitState === false) {
        forcePanelOpen = false;
        if (latestWaStatus.status === 'connected') panel.classList.add('hidden');
      } else {
        forcePanelOpen = !forcePanelOpen;
        if (forcePanelOpen) panel.classList.remove('hidden');
        else if (latestWaStatus.status === 'connected') panel.classList.add('hidden');
      }
    }

    function switchWaTab(tab) {
      activeWaTab = tab;
      document.getElementById('wa-tab-qr').classList.toggle('hidden', tab !== 'qr');
      document.getElementById('wa-tab-pairing').classList.toggle('hidden', tab !== 'pairing');
      document.getElementById('tab-qr-btn').className = tab === 'qr'
        ? 'px-4 py-2 text-xs font-semibold border-b-2 border-indigo-600 text-indigo-700'
        : 'px-4 py-2 text-xs font-semibold border-b-2 border-transparent text-slate-500 hover:text-slate-800';
      document.getElementById('tab-pairing-btn').className = tab === 'pairing'
        ? 'px-4 py-2 text-xs font-semibold border-b-2 border-indigo-600 text-indigo-700'
        : 'px-4 py-2 text-xs font-semibold border-b-2 border-transparent text-slate-500 hover:text-slate-800';
    }

    function renderWaStatus(wa) {
      latestWaStatus = wa || {};
      const status = wa?.status || 'disconnected';
      const badge = document.getElementById('wa-badge');
      const dotColor = status === 'connected' ? 'bg-emerald-400' : (status === 'qr_ready' || status === 'pairing_ready' ? 'bg-indigo-400' : 'bg-rose-400');
      const phoneHint = wa?.connectedPhone ? ' (+' + esc(wa.connectedPhone) + ')' : '';
      badge.innerHTML = '<span class="w-2 h-2 rounded-full ' + dotColor + '"></span>WhatsApp: ' + esc(status) + phoneHint;

      const panel = document.getElementById('wa-connection-panel');
      const connectedView = document.getElementById('wa-connected-view');
      const linkView = document.getElementById('wa-link-view');
      const collapseBtn = document.getElementById('wa-collapse-btn');

      if (status === 'connected') {
        connectedView.classList.remove('hidden');
        linkView.classList.add('hidden');
        collapseBtn.classList.remove('hidden');
        document.getElementById('wa-connected-phone').textContent = wa.connectedPhone ? '+' + wa.connectedPhone : 'Linked';
        document.getElementById('wa-connected-name').textContent = wa.connectedName ? ' (' + wa.connectedName + ')' : '';
        panel.classList.toggle('hidden', !forcePanelOpen);
      } else {
        panel.classList.remove('hidden');
        connectedView.classList.add('hidden');
        linkView.classList.remove('hidden');
        collapseBtn.classList.add('hidden');

        const qrImg = document.getElementById('wa-qr-img');
        const qrPlaceholder = document.getElementById('wa-qr-placeholder');
        if (wa?.qrDataUrl) {
          qrImg.src = wa.qrDataUrl;
          qrImg.classList.remove('hidden');
          qrPlaceholder.classList.add('hidden');
        } else {
          qrImg.classList.add('hidden');
          qrPlaceholder.classList.remove('hidden');
        }

        const pairCard = document.getElementById('pairing-code-card');
        if (wa?.pairingCode) {
          document.getElementById('pairing-code-value').textContent = wa.pairingCode;
          pairCard.classList.remove('hidden');
        } else {
          pairCard.classList.add('hidden');
        }

        const errBox = document.getElementById('wa-error-box');
        if (wa?.lastError) {
          errBox.textContent = wa.lastError;
          errBox.classList.remove('hidden');
        } else {
          errBox.classList.add('hidden');
        }
      }
    }

    async function requestWaPairingCode(event) {
      event.preventDefault();
      const input = document.getElementById('pairing-phone-input');
      const btn = document.getElementById('get-pairing-btn');
      const phone = input.value.trim();
      if (!phone) return;
      btn.disabled = true;
      btn.textContent = 'Generating...';
      try {
        const res = await fetch('/api/whatsapp/pairing-code', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone })
        });
        if (res.status === 401) { window.location.href = '/login'; return; }
        const data = await res.json();
        if (!res.ok) showToast(data.error || 'Pairing failed', true);
        if (data.status) renderWaStatus(data.status);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Get Pairing Code';
      }
    }

    async function resetWhatsAppDevice(isLogout = false) {
      const msg = isLogout
        ? 'Log out this WhatsApp device and clear its auth session?'
        : 'Reset WhatsApp session and generate a fresh QR / Pairing Code?';
      if (!confirm(msg)) return;
      const res = await fetch('/api/whatsapp/reset', { method: 'POST' });
      if (res.status === 401) { window.location.href = '/login'; return; }
      const data = await res.json();
      if (!res.ok) { showToast(data.error || 'Reset failed', true); return; }
      forcePanelOpen = true;
      if (data.status) renderWaStatus(data.status);
      setTimeout(pollWaStatusOnly, 1200);
    }

    async function pollWaStatusOnly() {
      try {
        if (latestWaStatus.status === 'connected') return;
        const res = await fetch('/api/whatsapp/status');
        if (res.status === 401) { window.location.href = '/login'; return; }
        if (res.ok) renderWaStatus(await res.json());
      } catch {
        // ignore transient poll errors
      }
    }

    function statePill(state) {
      const colors = {
        IDLE: 'bg-slate-100 text-slate-700',
        SERVICE_SELECTED: 'bg-blue-100 text-blue-800',
        COLLECTING_DOCS: 'bg-amber-100 text-amber-800',
        AWAITING_PAYMENT: 'bg-purple-100 text-purple-800'
      };
      return '<span class="px-2 py-0.5 rounded-full font-semibold ' + (colors[state] || 'bg-slate-100 text-slate-700') + '">' + esc(state) + '</span>';
    }

    function openServiceModal(serviceId = null) {
      const modal = document.getElementById('service-modal');
      const title = document.getElementById('svc-modal-title');
      const keyInput = document.getElementById('svc-key');
      if (serviceId) {
        const svc = latestServices.find((s) => s.id === serviceId);
        if (!svc) return;
        title.textContent = 'Edit Service: ' + svc.name;
        document.getElementById('svc-id').value = svc.id;
        document.getElementById('svc-name').value = svc.name;
        document.getElementById('svc-name-mr').value = svc.name_mr || '';
        keyInput.value = svc.service_key;
        keyInput.disabled = true;
        document.getElementById('svc-fee').value = svc.fee;
        document.getElementById('svc-duration').value = svc.duration || '';
        document.getElementById('svc-docs').value = (svc.required_docs || []).map((d) => d.label).join('\\n');
        document.getElementById('svc-notes').value = svc.notes || '';
        document.getElementById('svc-active').checked = Boolean(svc.is_active);
      } else {
        title.textContent = 'Add New Service';
        document.getElementById('svc-id').value = '';
        document.getElementById('svc-name').value = '';
        document.getElementById('svc-name-mr').value = '';
        keyInput.value = '';
        keyInput.disabled = false;
        document.getElementById('svc-fee').value = '';
        document.getElementById('svc-duration').value = '7-10 working days';
        document.getElementById('svc-docs').value = '';
        document.getElementById('svc-notes').value = '';
        document.getElementById('svc-active').checked = true;
      }
      modal.classList.remove('hidden');
    }

    function closeServiceModal() {
      document.getElementById('service-modal').classList.add('hidden');
    }

    async function saveService(event) {
      event.preventDefault();
      const id = document.getElementById('svc-id').value;
      const docsText = document.getElementById('svc-docs').value;
      const existingSvc = id ? latestServices.find((s) => String(s.id) === String(id)) : null;
      const lines = docsText.split(/\\r?\\n/).map((l) => l.trim()).filter(Boolean);
      const required_docs = lines.map((line) => {
        const match = existingSvc?.required_docs?.find((d) => d.label.toLowerCase() === line.toLowerCase());
        return match || line;
      });
      const payload = {
        name: document.getElementById('svc-name').value.trim(),
        name_mr: document.getElementById('svc-name-mr').value.trim(),
        service_key: document.getElementById('svc-key').value.trim(),
        fee: Number(document.getElementById('svc-fee').value),
        duration: document.getElementById('svc-duration').value.trim(),
        required_docs,
        notes: document.getElementById('svc-notes').value.trim(),
        is_active: document.getElementById('svc-active').checked
      };
      const url = id ? '/api/services/' + encodeURIComponent(id) : '/api/services';
      const method = id ? 'PUT' : 'POST';
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (res.status === 401) { window.location.href = '/login'; return; }
      const data = await res.json();
      if (!res.ok) { showToast(data.error || 'Error saving service', true); return; }
      closeServiceModal();
      await refreshDashboard();
    }

    async function toggleService(id) {
      const res = await fetch('/api/services/' + encodeURIComponent(id) + '/toggle', { method: 'POST' });
      if (res.status === 401) { window.location.href = '/login'; return; }
      await refreshDashboard();
    }

    async function toggleServiceMenu(id, checkboxEl) {
      try {
        const res = await fetch('/api/services/' + encodeURIComponent(id) + '/menu-toggle', { method: 'POST' });
        if (res.status === 401) { window.location.href = '/login'; return; }
        const data = await res.json();
        if (!res.ok) {
          if (checkboxEl) checkboxEl.checked = !checkboxEl.checked;
          showToast(data.error || 'Could not update WhatsApp menu slot', true);
          await refreshDashboard();
          return;
        }
        showToast(data.service.show_in_menu ? 'Added to WhatsApp Option 1 menu!' : 'Removed from WhatsApp Option 1 menu.');
        await refreshDashboard();
      } catch {
        if (checkboxEl) checkboxEl.checked = !checkboxEl.checked;
        showToast('Network error updating WhatsApp menu', true);
      }
    }

    async function resetCustomerSession(phone) {
      if (!confirm('Reset active session for +' + phone + '?')) return;
      const res = await fetch('/api/sessions/' + encodeURIComponent(phone) + '/reset', { method: 'POST' });
      if (res.status === 401) { window.location.href = '/login'; return; }
      await refreshDashboard();
    }

    async function resetManualPhone() {
      const input = document.getElementById('manual-reset-phone');
      const phone = input.value.replace(/\\D/g, '');
      if (!phone) { showToast('Enter customer phone digits', true); return; }
      await resetCustomerSession(phone);
      input.value = '';
    }

    async function saveOrderStatus(orderId) {
      const statusEl = document.getElementById('status-' + orderId);
      const remarksEl = document.getElementById('remarks-' + orderId);
      if (!statusEl) return;
      const status = statusEl.value;
      const remarks = remarksEl ? remarksEl.value.trim() : '';

      const res = await fetch('/api/orders/' + encodeURIComponent(orderId) + '/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, remarks })
      });
      if (res.status === 401) { window.location.href = '/login'; return; }
      const data = await res.json();
      if (!res.ok) { showToast(data.error || 'Failed updating order', true); return; }
      if (status === 'Ready' || status === 'Approved - Ready to Collect' || status === 'Completed') {
        if (data.notified) showToast('Order updated & WhatsApp notification sent!');
        else showToast('Order updated (WhatsApp alert skipped: ' + (data.notifyError || 'disconnected') + ')');
      } else {
        showToast('Order updated.');
      }
      await refreshDashboard();
    }

    async function refreshDashboard() {
      try {
        const res = await fetch('/api/dashboard?_ts=' + Date.now(), { cache: 'no-store' });
        if (res.status === 401) { window.location.href = '/login'; return; }
        const data = await res.json();
        latestServices = data.services || [];
        renderWaStatus(data.whatsapp || {});

        const t = data.tenant || {};
        if (data.impersonating) {
          document.getElementById('impersonate-banner').classList.remove('hidden');
          document.getElementById('impersonate-text').textContent = 'Super Admin View — Managing: ' + (t.business_name || t.id) + ' (' + t.id + ')';
        }
        document.getElementById('hdr-biz-name').textContent = (t.business_name || 'Client') + ' — WhatsApp AI CRM';
        document.getElementById('hdr-biz-sub').textContent = (t.office_address || 'e-Seva & Citizen Services') + ' • Plan: ' + (t.plan_name || 'Starter') + ' (Exp: ' + (t.expiry_date || '—') + ')';
        const subBadge = document.getElementById('hdr-sub-badge');
        if (t.is_locked) {
          subBadge.textContent = t.status === 'suspended' ? 'Suspended' : 'Expired';
          subBadge.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-500/20 text-rose-200 border border-rose-400/40';
        } else {
          subBadge.textContent = 'Active • Exp ' + (t.expiry_date || '');
          subBadge.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500/20 text-emerald-200 border border-emerald-400/40';
        }

        // Monthly AI Quota Progress Bar
        const modePill = document.getElementById('quota-mode-pill');
        const qText = document.getElementById('quota-text');
        const qBar = document.getElementById('quota-bar');
        if (t.api_mode === 'byok' && t.has_byok_key) {
          modePill.textContent = 'BYOK Unlimited';
          qText.textContent = (t.ai_calls_used || 0) + ' calls (Your Key)';
          qBar.style.width = '100%';
          qBar.className = 'h-full bg-emerald-500 transition-all';
        } else {
          modePill.textContent = 'Managed Quota';
          const used = Number(t.ai_calls_used || 0);
          const rawLimit = Number(t.monthly_ai_limit ?? 600);
          const pct = rawLimit <= 0 ? (used > 0 ? 100 : 0) : Math.min(100, Math.round((used / rawLimit) * 100));
          qText.textContent = used + ' / ' + rawLimit + ' (' + pct + '%)';
          qBar.style.width = pct + '%';
          qBar.className = 'h-full transition-all ' + (pct >= 95 ? 'bg-rose-600' : (pct >= 80 ? 'bg-amber-500' : 'bg-indigo-600'));
        }

        if (!settingsInitialized && t.id) {
          document.getElementById('set-office-phones').value = t.office_phones || '';
          document.getElementById('set-office-hours').value = t.office_hours || '';
          document.getElementById('set-office-address').value = t.office_address || '';
          document.getElementById('set-upi-id').value = t.upi_id || '';
          document.getElementById('set-api-mode').value = t.api_mode || 'managed';
          const byokInput = document.getElementById('set-byok-key');
          byokInput.value = '';
          const last4 = t.byok_gemini_key_masked ? t.byok_gemini_key_masked.slice(-4) : '';
          const savedLabel = t.byok_gemini_key_masked && t.byok_gemini_key_masked.startsWith('AIza')
            ? 'AIza••••' + last4
            : (t.byok_gemini_key_masked || 'Configured');
          byokInput.placeholder = t.has_byok_key
            ? 'Saved key: ' + savedLabel + ' (leave blank to keep existing)'
            : 'Paste your Gemini API Key';
          document.getElementById('byok-status-hint').textContent = t.has_byok_key
            ? 'Saved key: ' + savedLabel + ' (leave blank to keep existing)'
            : 'No BYOK key saved yet.';
          toggleByokBox();
          settingsInitialized = true;
        }

        document.getElementById('stat-orders').textContent = data.stats.totalOrders;
        document.getElementById('stat-revenue').textContent = '₹' + data.stats.totalRevenue;
        document.getElementById('stat-sessions').textContent = data.stats.activeSessions;
        document.getElementById('stat-docs').textContent = data.stats.totalDocs;

        // Services Table & Menu Counter
        const svcBody = document.getElementById('services-body');
        const menuBadge = document.getElementById('menu-counter-badge');
        const activeMenuServices = latestServices.filter((s) => s.is_active && s.show_in_menu);
        const menuCount = activeMenuServices.length;
        if (menuBadge) {
          menuBadge.textContent = 'WhatsApp Menu Selected: ' + menuCount + ' / 9';
          menuBadge.className = menuCount >= 9
            ? 'px-2.5 py-0.5 rounded-full bg-amber-50 text-amber-800 text-xs font-semibold border border-amber-300'
            : 'px-2.5 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-xs font-semibold border border-indigo-200';
        }

        if (!latestServices.length) {
          svcBody.innerHTML = '<tr><td colspan="7" class="px-4 py-6 text-center text-slate-400">No services configured.</td></tr>';
        } else {
          let menuPos = 0;
          svcBody.innerHTML = latestServices.map((svc) => {
            const docsHtml = (svc.required_docs || [])
              .map((d) => '<span class="inline-block bg-slate-100 text-slate-700 px-2 py-0.5 rounded mr-1 mb-1">' + esc(d.label) + '</span>')
              .join('');
            const isChecked = Boolean(svc.is_active && svc.show_in_menu);
            if (isChecked) menuPos += 1;
            const limitBlocked = !isChecked && menuCount >= 9;
            const isDisabled = !svc.is_active || limitBlocked;
            const menuToggleHtml =
              '<div class="inline-flex flex-col items-center gap-1">' +
                '<label class="relative inline-flex items-center ' + (isDisabled ? 'cursor-not-allowed opacity-45' : 'cursor-pointer') + '">' +
                  '<input type="checkbox" class="sr-only peer" ' +
                    (isChecked ? 'checked ' : '') +
                    (isDisabled ? 'disabled ' : '') +
                    'onchange="toggleServiceMenu(' + svc.id + ', this)" />' +
                  '<div class="w-9 h-5 bg-slate-200 rounded-full peer peer-checked:bg-indigo-600 after:content-[&quot;&quot;] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border after:border-slate-300 after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:after:translate-x-4"></div>' +
                '</label>' +
                (isChecked ? '<span class="text-[10px] font-bold text-indigo-700">Slot #' + menuPos + '</span>' : '') +
              '</div>';
            const statusBadge = svc.is_active
              ? '<span class="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-semibold">Active</span>'
              : '<span class="px-2 py-0.5 rounded-full bg-slate-200 text-slate-600 font-semibold">Inactive</span>';
            return '<tr class="hover:bg-slate-50 align-top">' +
              '<td class="px-4 py-3"><div class="font-semibold text-slate-900">' + esc(svc.name) + '</div><div class="text-[11px] text-slate-500">' + esc(svc.name_mr) + ' • <code>' + esc(svc.service_key) + '</code></div></td>' +
              '<td class="px-4 py-3 font-bold text-emerald-700">₹' + esc(svc.fee) + '</td>' +
              '<td class="px-4 py-3 text-slate-700">' + esc(svc.duration) + '</td>' +
              '<td class="px-4 py-3 max-w-xs">' + (docsHtml || '<span class="text-slate-400">None</span>') + '</td>' +
              '<td class="px-4 py-3 text-center">' + menuToggleHtml + '</td>' +
              '<td class="px-4 py-3">' + statusBadge + '</td>' +
              '<td class="px-4 py-3 text-right space-x-1 whitespace-nowrap">' +
                '<button onclick="openServiceModal(' + svc.id + ')" class="px-2.5 py-1 rounded bg-indigo-50 text-indigo-700 hover:bg-indigo-100 font-semibold border border-indigo-200">Edit</button>' +
                '<button onclick="toggleService(' + svc.id + ')" class="px-2.5 py-1 rounded bg-slate-100 text-slate-700 hover:bg-slate-200 font-semibold border border-slate-300">' + (svc.is_active ? 'Disable' : 'Enable') + '</button>' +
              '</td>' +
            '</tr>';
          }).join('');
        }

        // Sessions Table
        const sBody = document.getElementById('sessions-body');
        if (!data.sessions.length) {
          sBody.innerHTML = '<tr><td colspan="6" class="px-4 py-6 text-center text-slate-400">No customer sessions yet.</td></tr>';
        } else {
          sBody.innerHTML = data.sessions.map((s) => {
            const collected = (s.collected_docs || []).length;
            const total = (s.required_docs || []).length;
            return '<tr class="hover:bg-slate-50">' +
              '<td class="px-4 py-3"><div class="font-semibold text-slate-900">' + esc(s.customer_name || 'Customer') + '</div><div class="text-slate-500">+' + esc(s.phone) + ' (' + esc(s.preferred_lang) + ')</div></td>' +
              '<td class="px-4 py-3">' + statePill(s.state) + '</td>' +
              '<td class="px-4 py-3">' + (s.service_name ? '<div class="font-medium">' + esc(s.service_name) + '</div><div>₹' + esc(s.service_fee) + '</div>' : '—') + '</td>' +
              '<td class="px-4 py-3">' + (total ? collected + ' / ' + total + ' verified' : '—') + '</td>' +
              '<td class="px-4 py-3 max-w-xs truncate text-slate-600">' + esc(s.last_message || '—') + '</td>' +
              '<td class="px-4 py-3 text-right"><button onclick="resetCustomerSession(\\'' + esc(s.phone) + '\\')" class="px-2.5 py-1 rounded bg-rose-50 text-rose-700 border border-rose-200 font-semibold">Reset</button></td>' +
            '</tr>';
          }).join('');
        }

        // Orders Table
        const oBody = document.getElementById('orders-body');
        const activeEl = document.activeElement;
        const isEditingOrder = activeEl && oBody.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'SELECT');
        if (!isEditingOrder) {
          if (!data.orders.length) {
            oBody.innerHTML = '<tr><td colspan="6" class="px-4 py-6 text-center text-slate-400">No confirmed orders yet.</td></tr>';
          } else {
            const statusOptions = [
              'Pending',
              'Applied',
              'Ready',
              'Completed',
              'Paid - Ready for Form',
              'Under Process',
              'Approved - Ready to Collect',
              'Rejected / Docs Issue'
            ];
            oBody.innerHTML = data.orders.map((o) => {
              const ex = o.extracted_data || {};
              return '<tr class="hover:bg-slate-50 align-top">' +
                '<td class="px-4 py-3 font-mono font-semibold text-indigo-700">' + esc(o.order_id) + '<div class="text-[11px] font-sans text-slate-400">' + esc(new Date(o.created_at).toLocaleString()) + '</div></td>' +
                '<td class="px-4 py-3"><div class="font-semibold">' + esc(o.customer_name) + '</div><div class="text-slate-500">+' + esc(o.phone) + '</div></td>' +
                '<td class="px-4 py-3 font-medium">' + esc(o.service_name) + '</td>' +
                '<td class="px-4 py-3"><div class="font-bold text-emerald-700">₹' + esc(o.amount) + '</div><div class="text-[11px] text-slate-500 font-mono">UTR: ' + esc(o.utr_number) + '</div></td>' +
                '<td class="px-4 py-3 text-[11px] text-slate-600 max-w-xs"><div><b>Name:</b> ' + esc(ex.full_name || 'N/A') + '</div><div><b>ID:</b> ' + esc(ex.id_number || 'N/A') + '</div></td>' +
                '<td class="px-4 py-3 space-y-1.5 min-w-[230px]">' +
                  '<select id="status-' + esc(o.order_id) + '" onchange="saveOrderStatus(\\'' + esc(o.order_id) + '\\')" class="w-full px-2 py-1 rounded border border-slate-300 bg-white text-xs font-medium">' +
                    statusOptions.map((st) => '<option value="' + esc(st) + '"' + (o.status === st ? ' selected' : '') + '>' + esc(st) + '</option>').join('') +
                  '</select>' +
                  '<div class="flex items-center gap-1">' +
                    '<input id="remarks-' + esc(o.order_id) + '" type="text" value="' + esc(o.remarks || '') + '" placeholder="Remarks..." class="flex-1 px-2 py-1 rounded border border-slate-300 text-[11px]" />' +
                    '<button type="button" onclick="saveOrderStatus(\\'' + esc(o.order_id) + '\\')" class="px-2 py-1 rounded bg-indigo-600 text-white text-[11px] font-semibold">Save</button>' +
                  '</div>' +
                '</td>' +
              '</tr>';
            }).join('');
          }
        }

        // Documents Table
        const dBody = document.getElementById('docs-body');
        if (!data.documents.length) {
          dBody.innerHTML = '<tr><td colspan="6" class="px-4 py-6 text-center text-slate-400">No documents uploaded yet.</td></tr>';
        } else {
          dBody.innerHTML = data.documents.map((d) => {
            const ex = d.extracted_data || {};
            const badgeHtml = d.is_valid
              ? '<span class="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-semibold">Verified</span>'
              : '<span class="px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 font-semibold">Rejected</span>';
            return '<tr class="hover:bg-slate-50">' +
              '<td class="px-4 py-3 font-mono">+' + esc(d.phone) + '</td>' +
              '<td class="px-4 py-3 font-medium">' + esc(d.detected_doc_type) + '</td>' +
              '<td class="px-4 py-3">' + badgeHtml + '</td>' +
              '<td class="px-4 py-3 text-[11px] text-slate-600">' + esc(ex.full_name || '—') + '</td>' +
              '<td class="px-4 py-3"><a href="' + esc(d.file_url) + '" target="_blank" class="text-indigo-600 hover:underline font-medium">' + esc(d.file_name) + '</a></td>' +
              '<td class="px-4 py-3 text-slate-500">' + esc(new Date(d.created_at).toLocaleString()) + '</td>' +
            '</tr>';
          }).join('');
        }
      } catch (err) {
        console.error('Dashboard poll error:', err);
      }
    }

    refreshDashboard();
    setInterval(refreshDashboard, 4000);
    setInterval(pollWaStatusOnly, 2000);
  </script>
</body>
</html>`);
});

async function bootstrap() {
  await ensurePaymentQr();

  app.listen(PORT, () => {
    console.log(`\n[Server] Abhimex Multi-Tenant SaaS Portal running at http://localhost:${PORT}`);
  });

  if (process.env.SKIP_WA_BOT !== 'true') {
    startAllActiveTenantBots().catch((err) => {
      console.error('[WA] Multi-tenant startup error:', err.message);
    });
  }
}

bootstrap().catch((err) => {
  console.error('[Bootstrap] Fatal startup error:', err);
  process.exit(1);
});
