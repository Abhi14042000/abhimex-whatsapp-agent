import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import express from 'express';
import session from 'express-session';

import {
  createService,
  generateDailyOrdersExcel,
  getAllDocuments,
  getAllSessions,
  getCrmOrders,
  getDashboardStats,
  getServices,
  initDb,
  resetSession,
  toggleServiceActive,
  toggleServiceMenu,
  updateOrderStatus,
  updateService
} from './db.js';
import { ensurePaymentQr } from './scripts/generate-qr.js';
import {
  getWhatsAppStatus,
  logoutAndResetWhatsApp,
  requestPairingCode,
  sendOrderStatusNotification,
  startWhatsAppBot
} from './whatsappBot.js';

const PORT = Number(process.env.PORT || 4000);
const UPLOADS_DIR = path.resolve(process.env.UPLOADS_DIR || './uploads');
const ASSETS_DIR = path.resolve('./assets');

// Prevent unhandled errors in socket/media callbacks from crashing Node
process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Process] Unhandled Rejection:', reason);
});

initDb();

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

app.use(
  session({
    name: 'abhimex.sid',
    secret: process.env.SESSION_SECRET || 'abhimex_secret_key_change_me',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: 24 * 60 * 60 * 1000
    }
  })
);

function safeEqualString(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const hashB = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function requireAuth(req, res, next) {
  if (req.session?.authenticated) {
    return next();
  }
  if (req.path.startsWith('/api/') || req.headers.accept?.includes('application/json')) {
    return res.status(401).json({ error: 'Unauthorized. Please log in.' });
  }
  return res.redirect('/login');
}

function toUploadUrl(filePath) {
  if (!filePath) return '#';
  const rel = path.relative(UPLOADS_DIR, path.resolve(filePath));
  if (rel.startsWith('..')) return '#';
  return '/uploads/' + rel.split(path.sep).map(encodeURIComponent).join('/');
}

// Public health check (unprotected)
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    whatsapp: getWhatsAppStatus(),
    uptimeSeconds: Math.round(process.uptime())
  });
});

// Login & Logout routes
app.get('/login', (req, res) => {
  if (req.session?.authenticated) {
    return res.redirect('/');
  }
  const hasError = req.query.error === '1';
  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Login — Abhimex Multiservices CRM</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-slate-900 min-h-screen flex items-center justify-center p-4">
  <div class="w-full max-w-md bg-white rounded-2xl shadow-xl p-8 space-y-6">
    <div class="text-center">
      <h1 class="text-2xl font-bold text-slate-900">Abhimex Multiservices</h1>
      <p class="text-xs text-slate-500 mt-1">Admin CRM & Services Manager • Dhayari, Pune</p>
    </div>
    ${
      hasError
        ? '<div class="bg-rose-50 border border-rose-200 text-rose-700 text-xs font-medium px-3 py-2.5 rounded-lg">Invalid username or password. Please try again.</div>'
        : ''
    }
    <form method="POST" action="/login" class="space-y-4">
      <div>
        <label class="block text-xs font-semibold text-slate-700 mb-1">Username</label>
        <input type="text" name="username" required autofocus placeholder="admin"
          class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500" />
      </div>
      <div>
        <label class="block text-xs font-semibold text-slate-700 mb-1">Password</label>
        <input type="password" name="password" required placeholder="••••••••"
          class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500" />
      </div>
      <button type="submit"
        class="w-full py-2.5 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-semibold transition">
        Sign In to Dashboard
      </button>
    </form>
  </div>
</body>
</html>`);
});

app.post('/login', (req, res) => {
  const expectedUser = process.env.ADMIN_USER || 'admin';
  const expectedPass = process.env.ADMIN_PASS || 'Abhimex@2026';
  const { username = '', password = '' } = req.body || {};

  if (safeEqualString(username, expectedUser) && safeEqualString(password, expectedPass)) {
    req.session.authenticated = true;
    req.session.username = username;
    if (req.headers.accept?.includes('application/json') && !req.headers.accept?.includes('text/html')) {
      return res.json({ ok: true });
    }
    return res.redirect('/');
  }

  if (req.headers.accept?.includes('application/json') && !req.headers.accept?.includes('text/html')) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  return res.redirect('/login?error=1');
});

app.post('/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('abhimex.sid');
    if (req.headers.accept?.includes('application/json') && !req.headers.accept?.includes('text/html')) {
      return res.json({ ok: true });
    }
    return res.redirect('/login');
  });
});

app.get('/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('abhimex.sid');
    res.redirect('/login');
  });
});

// Protected static assets & customer uploads
app.use('/uploads', requireAuth, express.static(UPLOADS_DIR));
app.use('/assets', requireAuth, express.static(ASSETS_DIR));

// Protected Admin APIs
app.get('/api/dashboard', requireAuth, (_req, res) => {
  try {
    const documents = getAllDocuments(150).map((doc) => ({
      ...doc,
      file_url: toUploadUrl(doc.file_path)
    }));

    res.json({
      whatsapp: getWhatsAppStatus(),
      stats: getDashboardStats(),
      sessions: getAllSessions(),
      documents,
      orders: getCrmOrders(100),
      services: getServices({ includeInactive: true })
    });
  } catch (err) {
    console.error('[API] Dashboard fetch error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/services', requireAuth, (_req, res) => {
  try {
    res.json({ services: getServices({ includeInactive: true }) });
  } catch (err) {
    console.error('[API] Services list error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/services', requireAuth, (req, res) => {
  try {
    const { service_key, name, name_mr, fee, duration, required_docs, notes, is_active } = req.body || {};
    const created = createService({
      service_key,
      name,
      name_mr,
      fee: Number(fee || 0),
      duration,
      required_docs,
      notes,
      is_active: is_active !== undefined ? Boolean(is_active) : true
    });
    res.status(201).json({ ok: true, service: created });
  } catch (err) {
    console.error('[API] Create service error:', err);
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/services/:id', requireAuth, (req, res) => {
  try {
    const updated = updateService(req.params.id, req.body || {});
    if (!updated) {
      return res.status(404).json({ error: 'Service not found' });
    }
    res.json({ ok: true, service: updated });
  } catch (err) {
    console.error('[API] Update service error:', err);
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/services/:id/toggle', requireAuth, (req, res) => {
  try {
    const toggled = toggleServiceActive(req.params.id);
    if (!toggled) {
      return res.status(404).json({ error: 'Service not found' });
    }
    res.json({ ok: true, service: toggled });
  } catch (err) {
    console.error('[API] Toggle service error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/services/:id/menu-toggle', requireAuth, (req, res) => {
  try {
    const toggled = toggleServiceMenu(req.params.id);
    if (!toggled) {
      return res.status(404).json({ error: 'Service not found' });
    }
    res.json({ ok: true, service: toggled });
  } catch (err) {
    console.error('[API] Menu toggle error:', err);
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/sessions/:phone/reset', requireAuth, (req, res) => {
  try {
    const phone = String(req.params.phone || '').replace(/\D/g, '');
    if (!phone) {
      return res.status(400).json({ error: 'Valid phone number is required' });
    }
    const session = resetSession(phone);
    res.json({ ok: true, session });
  } catch (err) {
    console.error('[API] Session reset error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/orders/:orderId/status', requireAuth, async (req, res) => {
  try {
    const { orderId } = req.params;
    const { status, remarks } = req.body || {};
    if (!status) {
      return res.status(400).json({ error: 'Status is required' });
    }
    const updatedOrder = updateOrderStatus(orderId, String(status), remarks);
    if (!updatedOrder) {
      return res.status(404).json({ error: 'Order not found' });
    }

    let notifyResult = { sent: false };
    if (status === 'Approved - Ready to Collect' || status === 'Completed') {
      notifyResult = await sendOrderStatusNotification(updatedOrder);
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

// Protected Daily Excel (.xlsx) Export Route
app.get('/api/export-excel', requireAuth, (req, res) => {
  try {
    const requestedDate = req.query?.date ? String(req.query.date).trim() : undefined;
    const report = generateDailyOrdersExcel(requestedDate);
    res.download(report.filePath, report.fileName);
  } catch (err) {
    console.error('[API] Excel export error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Protected WhatsApp Connection Manager APIs
app.get('/api/whatsapp/status', requireAuth, (_req, res) => {
  res.json(getWhatsAppStatus());
});

app.post('/api/whatsapp/pairing-code', requireAuth, async (req, res) => {
  try {
    const phone = req.body?.phone;
    if (!phone) {
      return res.status(400).json({ error: 'Phone number is required (e.g. 918605192561)' });
    }
    const result = await requestPairingCode(phone);
    res.json({ ok: true, ...result, status: getWhatsAppStatus() });
  } catch (err) {
    console.error('[API] Pairing code error:', err.message);
    res.status(400).json({ error: err.message, status: getWhatsAppStatus() });
  }
});

app.post('/api/whatsapp/reset', requireAuth, async (_req, res) => {
  try {
    const status = await logoutAndResetWhatsApp();
    res.json({ ok: true, status });
  } catch (err) {
    console.error('[API] WhatsApp reset error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Protected Dashboard UI
app.get('/', requireAuth, (_req, res) => {
  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Abhimex Multiservices — WhatsApp AI Agent Dashboard</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-slate-50 text-slate-900 min-h-screen">
  <header class="bg-slate-900 text-white shadow">
    <div class="max-w-7xl mx-auto px-4 py-4 flex flex-wrap items-center justify-between gap-4">
      <div>
        <h1 class="text-xl font-bold tracking-tight">Abhimex Multiservices — WhatsApp AI CRM</h1>
        <p class="text-xs text-slate-300">e-Seva & Citizen Documentation Center • Dhayari, Pune</p>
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
        <form method="POST" action="/logout" class="inline">
          <button type="submit" class="px-3 py-1.5 rounded-lg bg-slate-700 hover:bg-rose-600 text-xs font-semibold transition">
            Logout
          </button>
        </form>
      </div>
    </div>
  </header>

  <main class="max-w-7xl mx-auto px-4 py-6 space-y-6">
    <!-- KPI Cards -->
    <section class="grid grid-cols-2 md:grid-cols-4 gap-4">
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
    </section>

    <!-- WhatsApp Device Connection Manager -->
    <section id="wa-connection-panel" class="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
      <div class="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-slate-50">
        <div>
          <h2 class="text-base font-bold text-slate-900">WhatsApp Device Connection</h2>
          <p id="wa-panel-subtitle" class="text-xs text-slate-500">Link your Abhimex WhatsApp number via QR Code or Phone Pairing Code.</p>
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

      <!-- Connected View -->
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
          <p class="text-xs text-slate-500">Session stored persistently in <code>./auth_info</code>.</p>
        </div>
        <button type="button" onclick="resetWhatsAppDevice(true)" class="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold transition">
          Logout WhatsApp Device
        </button>
      </div>

      <!-- Disconnected / Linking Tabs View -->
      <div id="wa-linking-view" class="p-5 space-y-4">
        <div id="wa-error-box" class="hidden bg-rose-50 border border-rose-200 text-rose-700 text-xs px-3 py-2 rounded-lg"></div>

        <div class="flex border-b border-slate-200 gap-2">
          <button id="tab-btn-qr" type="button" onclick="switchWaTab('qr')" class="px-4 py-2 text-xs font-semibold border-b-2 border-indigo-600 text-indigo-600">
            Scan QR Code
          </button>
          <button id="tab-btn-pair" type="button" onclick="switchWaTab('pair')" class="px-4 py-2 text-xs font-semibold border-b-2 border-transparent text-slate-500 hover:text-slate-700">
            Link with Phone Number (Pairing Code)
          </button>
        </div>

        <!-- Tab 1: QR Code -->
        <div id="tab-panel-qr" class="flex flex-wrap items-center gap-6">
          <div class="w-56 h-56 rounded-xl border border-slate-200 bg-slate-50 flex items-center justify-center p-2">
            <img id="qr-image" src="" alt="WhatsApp QR" class="hidden w-full h-full object-contain rounded-lg" />
            <p id="qr-placeholder" class="text-xs text-slate-500 text-center px-3">Waiting for QR code... Click "Generate New QR / Reset Session" if needed.</p>
          </div>
          <div class="space-y-2 max-w-md text-xs text-slate-600">
            <p class="font-semibold text-slate-800">How to link via QR Code:</p>
            <ol class="list-decimal list-inside space-y-1">
              <li>Open <strong>WhatsApp</strong> on your business phone.</li>
              <li>Go to <strong>Settings / Menu → Linked Devices → Link a Device</strong>.</li>
              <li>Point your phone camera at this QR code (refreshes automatically).</li>
            </ol>
          </div>
        </div>

        <!-- Tab 2: Phone Pairing Code -->
        <div id="tab-panel-pair" class="hidden space-y-4 max-w-xl">
          <form onsubmit="requestWaPairingCode(event)" class="flex flex-wrap items-center gap-2">
            <input id="pairing-phone-input" type="text" required placeholder="Enter 10 or 12-digit WhatsApp number (e.g. 918605192561)"
              class="flex-1 min-w-[240px] px-3 py-2 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500" />
            <button id="get-pairing-btn" type="submit" class="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition">
              Get Pairing Code
            </button>
          </form>
          <div id="pairing-code-card" class="hidden bg-indigo-50 border border-indigo-200 rounded-xl p-4 space-y-1.5">
            <p class="text-xs font-semibold text-indigo-900">Your 8-Digit WhatsApp Pairing Code:</p>
            <p id="pairing-code-value" class="text-3xl font-mono font-extrabold tracking-widest text-indigo-700"></p>
            <p class="text-xs text-indigo-800">On your phone: <strong>WhatsApp → Linked Devices → Link a Device → Link with phone number instead</strong>, then enter this code.</p>
          </div>
        </div>
      </div>
    </section>

    <!-- Toast Notification Banner -->
    <div id="dashboard-toast" class="hidden fixed top-5 right-5 z-50 max-w-sm px-4 py-3 rounded-xl shadow-lg text-xs font-semibold text-white transition-all"></div>

    <!-- Manage Services (Fee, Duration & Docs) -->
    <section class="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
      <div class="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div class="flex flex-wrap items-center gap-2.5">
            <h2 class="text-base font-bold text-slate-900">Manage Services (Fee, Duration & Docs)</h2>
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
          <input id="manual-reset-phone" type="text" placeholder="e.g. 919876543210" class="px-3 py-1.5 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500" />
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
              <th class="px-4 py-3">Service & Fee</th>
              <th class="px-4 py-3">Docs Progress</th>
              <th class="px-4 py-3">Last Message</th>
              <th class="px-4 py-3 text-right">Action</th>
            </tr>
          </thead>
          <tbody id="sessions-body" class="divide-y divide-slate-100"></tbody>
        </table>
      </div>
    </section>

    <!-- CRM Confirmed Orders -->
    <section class="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
      <div class="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-base font-bold text-slate-900">Confirmed CRM Orders</h2>
          <p class="text-xs text-slate-500">Auto-logged after strict receiver, date, amount & duplicate-UTR verification.</p>
        </div>
        <div class="flex items-center gap-3">
          <a href="/api/export-excel" class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition">
            📥 Download Today's Excel
          </a>
          <a href="/assets/payment_qr.png" target="_blank" class="text-xs font-semibold text-indigo-600 hover:underline">
            View Payment QR
          </a>
        </div>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="bg-slate-50 text-slate-600 uppercase">
            <tr>
              <th class="px-4 py-3">Order ID</th>
              <th class="px-4 py-3">Customer</th>
              <th class="px-4 py-3">Service</th>
              <th class="px-4 py-3">Payment / UTR</th>
              <th class="px-4 py-3">Extracted KYC</th>
              <th class="px-4 py-3">Status</th>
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
        <p class="text-xs text-slate-500">All customer images and PDFs saved under <code>./uploads/&lt;phone&gt;/</code>.</p>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="bg-slate-50 text-slate-600 uppercase">
            <tr>
              <th class="px-4 py-3">Phone</th>
              <th class="px-4 py-3">Detected Type</th>
              <th class="px-4 py-3">Quality / Status</th>
              <th class="px-4 py-3">Extracted Name / ID</th>
              <th class="px-4 py-3">File Link</th>
              <th class="px-4 py-3">Timestamp</th>
            </tr>
          </thead>
          <tbody id="docs-body" class="divide-y divide-slate-100"></tbody>
        </table>
      </div>
    </section>
  </main>

  <!-- Add/Edit Service Modal -->
  <div id="service-modal" class="hidden fixed inset-0 bg-slate-900/60 flex items-center justify-center p-4 z-50">
    <div class="bg-white rounded-2xl shadow-xl w-full max-w-lg p-6 space-y-4">
      <div class="flex items-center justify-between border-b border-slate-200 pb-3">
        <h3 id="svc-modal-title" class="text-base font-bold text-slate-900">Add Service</h3>
        <button onclick="closeServiceModal()" class="text-slate-400 hover:text-slate-700 text-lg font-bold">&times;</button>
      </div>
      <form id="service-form" onsubmit="saveService(event)" class="space-y-3 text-xs">
        <input type="hidden" id="svc-id" />
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Service Name (English)*</label>
            <input id="svc-name" type="text" required placeholder="e.g. Caste Certificate" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Marathi Name</label>
            <input id="svc-name-mr" type="text" placeholder="e.g. जातीचा दाखला" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
        </div>
        <div class="grid grid-cols-3 gap-3">
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Key (slug)</label>
            <input id="svc-key" type="text" placeholder="auto-generated" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Fee (₹)*</label>
            <input id="svc-fee" type="number" min="0" required placeholder="250" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
          <div>
            <label class="block font-semibold text-slate-700 mb-1">Duration*</label>
            <input id="svc-duration" type="text" required placeholder="7-10 working days" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
          </div>
        </div>
        <div>
          <label class="block font-semibold text-slate-700 mb-1">Required Documents (one per line)*</label>
          <textarea id="svc-docs" rows="4" required placeholder="Aadhaar Card&#10;Ration Card or Electricity Bill&#10;School Leaving Certificate" class="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"></textarea>
        </div>
        <div>
          <label class="block font-semibold text-slate-700 mb-1">Notes (optional)</label>
          <input id="svc-notes" type="text" placeholder="Any special instructions for customers" class="w-full px-3 py-2 border border-slate-300 rounded-lg" />
        </div>
        <label class="inline-flex items-center gap-2 font-semibold text-slate-700">
          <input id="svc-active" type="checkbox" checked class="rounded border-slate-300" />
          Active (visible to WhatsApp AI Agent)
        </label>
        <div class="flex justify-end gap-2 pt-2 border-t border-slate-200">
          <button type="button" onclick="closeServiceModal()" class="px-4 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold">Cancel</button>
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

    function esc(val) {
      return String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function switchWaTab(tab) {
      activeWaTab = tab;
      const isQr = tab === 'qr';
      document.getElementById('tab-panel-qr').classList.toggle('hidden', !isQr);
      document.getElementById('tab-panel-pair').classList.toggle('hidden', isQr);
      document.getElementById('tab-btn-qr').className = isQr
        ? 'px-4 py-2 text-xs font-semibold border-b-2 border-indigo-600 text-indigo-600'
        : 'px-4 py-2 text-xs font-semibold border-b-2 border-transparent text-slate-500 hover:text-slate-700';
      document.getElementById('tab-btn-pair').className = !isQr
        ? 'px-4 py-2 text-xs font-semibold border-b-2 border-indigo-600 text-indigo-600'
        : 'px-4 py-2 text-xs font-semibold border-b-2 border-transparent text-slate-500 hover:text-slate-700';
    }

    function toggleConnectionPanel(explicitState = null) {
      const panel = document.getElementById('wa-connection-panel');
      if (explicitState === false) {
        forcePanelOpen = false;
        if (latestWaStatus.status === 'connected') {
          panel.classList.add('hidden');
        }
        return;
      }
      if (latestWaStatus.status === 'connected') {
        forcePanelOpen = panel.classList.contains('hidden');
        panel.classList.toggle('hidden', !forcePanelOpen);
      } else {
        forcePanelOpen = true;
        panel.classList.remove('hidden');
        panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }

    function renderWaStatus(wa) {
      latestWaStatus = wa || {};
      const badge = document.getElementById('wa-badge');
      const panel = document.getElementById('wa-connection-panel');
      const connectedView = document.getElementById('wa-connected-view');
      const linkingView = document.getElementById('wa-linking-view');
      const collapseBtn = document.getElementById('wa-collapse-btn');
      const resetBtn = document.getElementById('wa-reset-btn');
      const qrImg = document.getElementById('qr-image');
      const qrPlaceholder = document.getElementById('qr-placeholder');
      const errBox = document.getElementById('wa-error-box');
      const pairCard = document.getElementById('pairing-code-card');
      const pairVal = document.getElementById('pairing-code-value');

      if (wa.status === 'connected') {
        const namePart = wa.connectedName ? ' • ' + wa.connectedName : '';
        badge.className = 'inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold bg-emerald-900/60 text-emerald-200 border border-emerald-500/40 hover:opacity-90 cursor-pointer transition';
        badge.innerHTML = '<span class="w-2 h-2 rounded-full bg-emerald-400"></span> Connected (+' + esc(wa.connectedPhone || '') + esc(namePart) + ')';

        document.getElementById('wa-connected-phone').textContent = '+' + (wa.connectedPhone || 'unknown');
        document.getElementById('wa-connected-name').textContent = wa.connectedName ? ' (' + wa.connectedName + ')' : '';
        connectedView.classList.remove('hidden');
        linkingView.classList.add('hidden');
        collapseBtn.classList.remove('hidden');
        resetBtn.classList.add('hidden');
        panel.classList.toggle('hidden', !forcePanelOpen);
      } else {
        connectedView.classList.add('hidden');
        linkingView.classList.remove('hidden');
        collapseBtn.classList.add('hidden');
        resetBtn.classList.remove('hidden');
        panel.classList.remove('hidden');

        if (wa.status === 'qr_ready' || wa.status === 'pairing_ready') {
          badge.className = 'inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold bg-amber-900/60 text-amber-200 border border-amber-500/40 hover:opacity-90 cursor-pointer transition';
          badge.innerHTML = '<span class="w-2 h-2 rounded-full bg-amber-400 animate-pulse"></span> ' + (wa.status === 'pairing_ready' ? 'Pairing Code Ready' : 'Scan QR to Link');
        } else if (wa.status === 'connecting') {
          badge.className = 'inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold bg-sky-900/60 text-sky-200 border border-sky-500/40 hover:opacity-90 cursor-pointer transition';
          badge.innerHTML = '<span class="w-2 h-2 rounded-full bg-sky-400 animate-pulse"></span> Connecting...';
        } else {
          badge.className = 'inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold bg-rose-900/60 text-rose-200 border border-rose-500/40 hover:opacity-90 cursor-pointer transition';
          badge.innerHTML = '<span class="w-2 h-2 rounded-full bg-rose-400"></span> ' + esc(wa.status || 'disconnected');
        }

        if (wa.qrDataUrl) {
          qrImg.src = wa.qrDataUrl;
          qrImg.classList.remove('hidden');
          qrPlaceholder.classList.add('hidden');
        } else {
          qrImg.classList.add('hidden');
          qrPlaceholder.classList.remove('hidden');
        }

        if (wa.pairingCode) {
          pairVal.textContent = wa.pairingCode;
          pairCard.classList.remove('hidden');
        } else {
          pairCard.classList.add('hidden');
        }

        if (wa.lastError) {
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
        if (!res.ok) {
          alert('Pairing failed: ' + (data.error || 'Unknown error'));
        }
        if (data.status) renderWaStatus(data.status);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Get Pairing Code';
      }
    }

    async function resetWhatsAppDevice(isLogout = false) {
      const msg = isLogout
        ? 'Log out this WhatsApp device and clear auth_info? You will need to re-link via QR or Pairing Code.'
        : 'Clear current auth_info session and generate a fresh QR / Pairing session?';
      if (!confirm(msg)) return;
      const res = await fetch('/api/whatsapp/reset', { method: 'POST' });
      if (res.status === 401) { window.location.href = '/login'; return; }
      const data = await res.json();
      if (!res.ok) {
        alert('Reset error: ' + (data.error || 'Failed'));
        return;
      }
      forcePanelOpen = true;
      if (data.status) renderWaStatus(data.status);
      setTimeout(pollWaStatusOnly, 1200);
    }

    async function pollWaStatusOnly() {
      try {
        if (latestWaStatus.status === 'connected') return;
        const res = await fetch('/api/whatsapp/status');
        if (res.status === 401) { window.location.href = '/login'; return; }
        if (res.ok) {
          const wa = await res.json();
          renderWaStatus(wa);
        }
      } catch {
        // ignore transient poll error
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

      // Preserve existing doc keys/Marathi labels if label matches, otherwise create fresh doc objects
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
      if (!res.ok) {
        alert('Error saving service: ' + (data.error || 'Failed'));
        return;
      }
      closeServiceModal();
      await refreshDashboard();
    }

    let toastTimer = null;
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
      } catch (err) {
        if (checkboxEl) checkboxEl.checked = !checkboxEl.checked;
        showToast('Network error updating WhatsApp menu', true);
      }
    }

    async function resetCustomerSession(phone) {
      if (!confirm('Reset active session for +' + phone + '?')) return;
      const res = await fetch('/api/sessions/' + encodeURIComponent(phone) + '/reset', { method: 'POST' });
      if (res.status === 401) { window.location.href = '/login'; return; }
      const data = await res.json();
      if (!res.ok) {
        alert('Error: ' + (data.error || 'Reset failed'));
        return;
      }
      await refreshDashboard();
    }

    async function resetManualPhone() {
      const input = document.getElementById('manual-reset-phone');
      const phone = input.value.replace(/\\D/g, '');
      if (!phone) {
        alert('Please enter a customer phone number (digits only, e.g. 919876543210).');
        return;
      }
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
      if (!res.ok) {
        alert('Failed to update order: ' + (data.error || 'Unknown error'));
        return;
      }
      if (status === 'Approved - Ready to Collect' || status === 'Completed') {
        if (data.notified) {
          alert('Order ' + orderId + ' updated and WhatsApp notification sent to customer!');
        } else if (data.notifyError) {
          alert('Order ' + orderId + ' updated, but WhatsApp alert could not be sent: ' + data.notifyError);
        }
      }
      if (document.activeElement && document.getElementById('orders-body').contains(document.activeElement)) {
        document.activeElement.blur();
      }
      await refreshDashboard();
    }

    async function refreshDashboard() {
      try {
        const res = await fetch('/api/dashboard');
        if (res.status === 401) {
          window.location.href = '/login';
          return;
        }
        const data = await res.json();
        latestServices = data.services || [];
        renderWaStatus(data.whatsapp || {});

        document.getElementById('stat-orders').textContent = data.stats.totalOrders;
        document.getElementById('stat-revenue').textContent = '₹' + data.stats.totalRevenue;
        document.getElementById('stat-sessions').textContent = data.stats.activeSessions;
        document.getElementById('stat-docs').textContent = data.stats.totalDocs;

        // Services Table & WhatsApp Menu Counter Badge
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
            const disableReason = !svc.is_active
              ? 'Enable service first'
              : (limitBlocked ? 'Max 9 services reached' : 'Toggle WhatsApp Menu visibility');
            const menuToggleHtml =
              '<div class="inline-flex flex-col items-center gap-1" title="' + esc(disableReason) + '">' +
                '<label class="relative inline-flex items-center ' + (isDisabled ? 'cursor-not-allowed opacity-45' : 'cursor-pointer') + '">' +
                  '<input type="checkbox" class="sr-only peer" ' +
                    (isChecked ? 'checked ' : '') +
                    (isDisabled ? 'disabled ' : '') +
                    'onchange="toggleServiceMenu(' + svc.id + ', this)" />' +
                  '<div class="w-9 h-5 bg-slate-200 rounded-full peer peer-checked:bg-indigo-600 after:content-[&quot;&quot;] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border after:border-slate-300 after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:after:translate-x-4"></div>' +
                '</label>' +
                (isChecked
                  ? '<span class="text-[10px] font-bold text-indigo-700">Slot #' + menuPos + '</span>'
                  : (limitBlocked
                      ? '<span class="text-[10px] text-amber-700">Max 9</span>'
                      : (!svc.is_active ? '<span class="text-[10px] text-slate-400">Inactive</span>' : ''))) +
              '</div>';
            const statusBadge = svc.is_active
              ? '<span class="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-semibold">Active</span>'
              : '<span class="px-2 py-0.5 rounded-full bg-slate-200 text-slate-600 font-semibold">Inactive</span>';
            return '<tr class="hover:bg-slate-50 align-top">' +
              '<td class="px-4 py-3"><div class="font-semibold text-slate-900">' + esc(svc.name) + '</div><div class="text-[11px] text-slate-500">' + esc(svc.name_mr) + ' • <code>' + esc(svc.service_key) + '</code></div>' + (svc.notes ? '<div class="text-[11px] text-indigo-600 mt-0.5">' + esc(svc.notes) + '</div>' : '') + '</td>' +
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
            const remaining = (s.required_docs || [])
              .filter((r) => !(s.collected_docs || []).some((c) => c.doc_key === r.key))
              .map((r) => r.label);
            const feeDisplay = s.extra_fee > 0
              ? '₹' + esc(s.service_fee) + ' <span class="text-[11px] text-amber-700">(Base ₹' + esc(s.base_fee) + ' + ₹' + esc(s.extra_fee) + ' Rent Add-on)</span>'
              : '₹' + esc(s.service_fee);
            return '<tr class="hover:bg-slate-50">' +
              '<td class="px-4 py-3"><div class="font-semibold text-slate-900">' + esc(s.customer_name || 'Customer') + '</div><div class="text-slate-500">+' + esc(s.phone) + ' (' + esc(s.preferred_lang) + ')</div></td>' +
              '<td class="px-4 py-3">' + statePill(s.state) + '</td>' +
              '<td class="px-4 py-3">' + (s.service_name ? '<div class="font-medium">' + esc(s.service_name) + '</div><div class="text-slate-600">' + feeDisplay + '</div>' : '<span class="text-slate-400">—</span>') + '</td>' +
              '<td class="px-4 py-3">' + (total ? '<div>' + collected + ' / ' + total + ' verified</div>' + (remaining.length ? '<div class="text-amber-700 mt-0.5">Missing: ' + esc(remaining.join(', ')) + '</div>' : '<div class="text-emerald-700 mt-0.5">All docs ready</div>') : '<span class="text-slate-400">—</span>') + '</td>' +
              '<td class="px-4 py-3 max-w-xs truncate text-slate-600" title="' + esc(s.last_message) + '">' + esc(s.last_message || '—') + '</td>' +
              '<td class="px-4 py-3 text-right"><button onclick="resetCustomerSession(\\'' + esc(s.phone) + '\\')" class="px-2.5 py-1 rounded bg-rose-50 text-rose-700 hover:bg-rose-100 font-semibold border border-rose-200">Test Reset Session</button></td>' +
            '</tr>';
          }).join('');
        }

        // Orders Table (skip overwrite while admin is actively editing a remarks/status field)
        const oBody = document.getElementById('orders-body');
        if (!oBody.contains(document.activeElement)) {
          if (!data.orders.length) {
            oBody.innerHTML = '<tr><td colspan="6" class="px-4 py-6 text-center text-slate-400">No confirmed CRM orders yet.</td></tr>';
          } else {
            const orderStatuses = [
              'Paid - Ready for Form',
              'Under Process',
              'Approved - Ready to Collect',
              'Completed',
              'Rejected / Docs Issue'
            ];
            oBody.innerHTML = data.orders.map((o) => {
              const ex = o.extracted_data || {};
              const statusOptions = orderStatuses.includes(o.status) ? orderStatuses : [o.status, ...orderStatuses];
              return '<tr class="hover:bg-slate-50 align-top">' +
                '<td class="px-4 py-3 font-mono font-semibold text-indigo-700">' + esc(o.order_id) + '<div class="text-[11px] text-slate-400 font-sans">' + esc(new Date(o.created_at).toLocaleString()) + '</div></td>' +
                '<td class="px-4 py-3"><div class="font-semibold">' + esc(o.customer_name) + '</div><div class="text-slate-500">+' + esc(o.phone) + '</div></td>' +
                '<td class="px-4 py-3"><div class="font-medium">' + esc(o.service_name) + '</div><div class="text-[11px] text-slate-500 truncate max-w-[200px]" title="' + esc(o.docs_folder_path) + '">' + esc(o.docs_folder_path) + '</div></td>' +
                '<td class="px-4 py-3"><div class="font-bold text-emerald-700">₹' + esc(o.amount) + ' (' + esc(o.payment_app || 'UPI') + ')</div><div class="font-mono text-slate-600">UTR: ' + esc(o.utr_number) + '</div></td>' +
                '<td class="px-4 py-3 text-[11px] text-slate-600"><div><b>Name:</b> ' + esc(ex.full_name || 'N/A') + '</div><div><b>ID:</b> ' + esc(ex.id_number || 'N/A') + '</div><div><b>DOB:</b> ' + esc(ex.dob || 'N/A') + '</div></td>' +
                '<td class="px-4 py-3 space-y-1.5 min-w-[230px]">' +
                  '<div class="flex items-center gap-1">' +
                    '<select id="status-' + esc(o.order_id) + '" onchange="saveOrderStatus(\\'' + esc(o.order_id) + '\\')" class="flex-1 px-2 py-1 rounded border border-slate-300 bg-white text-xs font-medium">' +
                      statusOptions.map((st) => '<option value="' + esc(st) + '"' + (o.status === st ? ' selected' : '') + '>' + esc(st) + '</option>').join('') +
                    '</select>' +
                  '</div>' +
                  '<div class="flex items-center gap-1">' +
                    '<input id="remarks-' + esc(o.order_id) + '" type="text" value="' + esc(o.remarks || '') + '" placeholder="Add remarks (e.g. Ready at counter)" class="flex-1 px-2 py-1 rounded border border-slate-300 text-[11px]" />' +
                    '<button type="button" onclick="saveOrderStatus(\\'' + esc(o.order_id) + '\\')" class="px-2 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-semibold">Save</button>' +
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
              : '<span class="px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 font-semibold" title="' + esc(d.rejection_reason) + '">Rejected</span>';
            return '<tr class="hover:bg-slate-50">' +
              '<td class="px-4 py-3 font-mono">+' + esc(d.phone) + (d.order_id ? '<div class="text-[11px] text-indigo-600">' + esc(d.order_id) + '</div>' : '') + '</td>' +
              '<td class="px-4 py-3 font-medium">' + esc(d.detected_doc_type) + (d.doc_key ? '<div class="text-[11px] text-slate-400">' + esc(d.doc_key) + '</div>' : '') + '</td>' +
              '<td class="px-4 py-3">' + badgeHtml + (d.rejection_reason ? '<div class="text-[11px] text-rose-600 mt-0.5">' + esc(d.rejection_reason) + '</div>' : '') + '</td>' +
              '<td class="px-4 py-3 text-[11px] text-slate-600">' + esc(ex.full_name || '—') + (ex.id_number ? ' • ' + esc(ex.id_number) : '') + '</td>' +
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
    console.log(`\n[Server] Abhimex Admin Dashboard running at http://localhost:${PORT}`);
  });

  if (process.env.SKIP_WA_BOT !== 'true') {
    startWhatsAppBot().catch((err) => {
      console.error('[WA] Initial startup error:', err.message);
    });
  }
}

bootstrap().catch((err) => {
  console.error('[Bootstrap] Fatal startup error:', err);
  process.exit(1);
});
