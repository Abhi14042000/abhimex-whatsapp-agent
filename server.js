import 'dotenv/config';
import path from 'node:path';
import express from 'express';

import {
  getAllDocuments,
  getAllSessions,
  getCrmOrders,
  getDashboardStats,
  initDb,
  resetSession,
  updateOrderStatus
} from './db.js';
import { getServicesList } from './geminiService.js';
import { ensurePaymentQr } from './scripts/generate-qr.js';
import { getWhatsAppStatus, startWhatsAppBot } from './whatsappBot.js';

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
app.use('/uploads', express.static(UPLOADS_DIR));
app.use('/assets', express.static(ASSETS_DIR));

function toUploadUrl(filePath) {
  if (!filePath) return '#';
  const rel = path.relative(UPLOADS_DIR, path.resolve(filePath));
  if (rel.startsWith('..')) return '#';
  return '/uploads/' + rel.split(path.sep).map(encodeURIComponent).join('/');
}

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    whatsapp: getWhatsAppStatus(),
    uptimeSeconds: Math.round(process.uptime())
  });
});

app.get('/api/dashboard', (_req, res) => {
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
      services: getServicesList()
    });
  } catch (err) {
    console.error('[API] Dashboard fetch error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sessions/:phone/reset', (req, res) => {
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

app.post('/api/orders/:orderId/status', (req, res) => {
  try {
    const { orderId } = req.params;
    const { status } = req.body || {};
    if (!status) {
      return res.status(400).json({ error: 'Status is required' });
    }
    const updated = updateOrderStatus(orderId, String(status));
    if (!updated) {
      return res.status(404).json({ error: 'Order not found' });
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[API] Order status update error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/', (_req, res) => {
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
        <span id="wa-badge" class="inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold bg-slate-700 text-slate-200">
          <span class="w-2 h-2 rounded-full bg-amber-400"></span>
          Checking WhatsApp...
        </span>
        <button onclick="refreshDashboard()" class="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold transition">
          Refresh
        </button>
      </div>
    </div>
  </header>

  <main class="max-w-7xl mx-auto px-4 py-6 space-y-6">
    <!-- QR / Pairing Banner if not connected -->
    <section id="qr-banner" class="hidden bg-amber-50 border border-amber-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-4">
      <div>
        <h2 class="text-sm font-bold text-amber-900">Link WhatsApp Business Number</h2>
        <p id="qr-instructions" class="text-xs text-amber-800 mt-1">
          Open WhatsApp on your phone → Linked Devices → Link a Device, and scan the QR code shown here or in your terminal.
        </p>
        <p id="pairing-code-box" class="hidden mt-2 text-base font-mono font-bold text-indigo-700"></p>
      </div>
      <img id="qr-image" src="" alt="WhatsApp QR" class="hidden w-40 h-40 rounded-lg border border-amber-300 bg-white p-1" />
    </section>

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

    <!-- Active Customer Sessions + Test Reset Session Control -->
    <section class="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
      <div class="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-base font-bold text-slate-900">Active Customer Sessions</h2>
          <p class="text-xs text-slate-500">Live workflow state, collected vs. remaining documents, and quick session reset for testing.</p>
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
              <th class="px-4 py-3">Service</th>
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
      <div class="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
        <div>
          <h2 class="text-base font-bold text-slate-900">Confirmed CRM Orders</h2>
          <p class="text-xs text-slate-500">Auto-logged after Gemini Vision UPI receipt verification & duplicate-UTR check.</p>
        </div>
        <a href="/assets/payment_qr.png" target="_blank" class="text-xs font-semibold text-indigo-600 hover:underline">
          View Payment QR
        </a>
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

  <script>
    function esc(val) {
      return String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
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

    async function resetCustomerSession(phone) {
      if (!confirm('Reset active session for +' + phone + '?')) return;
      const res = await fetch('/api/sessions/' + encodeURIComponent(phone) + '/reset', { method: 'POST' });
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

    async function updateStatus(orderId, status) {
      await fetch('/api/orders/' + encodeURIComponent(orderId) + '/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status })
      });
      await refreshDashboard();
    }

    async function refreshDashboard() {
      try {
        const res = await fetch('/api/dashboard');
        const data = await res.json();

        // WhatsApp status badge
        const wa = data.whatsapp || {};
        const badge = document.getElementById('wa-badge');
        const qrBanner = document.getElementById('qr-banner');
        const qrImg = document.getElementById('qr-image');
        const pairBox = document.getElementById('pairing-code-box');

        if (wa.status === 'connected') {
          badge.className = 'inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold bg-emerald-900/60 text-emerald-200 border border-emerald-500/40';
          badge.innerHTML = '<span class="w-2 h-2 rounded-full bg-emerald-400"></span> Connected (+' + esc(wa.connectedPhone || '') + ')';
          qrBanner.classList.add('hidden');
        } else if (wa.status === 'qr_ready') {
          badge.className = 'inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold bg-amber-900/60 text-amber-200 border border-amber-500/40';
          badge.innerHTML = '<span class="w-2 h-2 rounded-full bg-amber-400 animate-pulse"></span> Waiting for QR / Pairing';
          qrBanner.classList.remove('hidden');
          if (wa.qrDataUrl) {
            qrImg.src = wa.qrDataUrl;
            qrImg.classList.remove('hidden');
          } else {
            qrImg.classList.add('hidden');
          }
          if (wa.pairingCode) {
            pairBox.textContent = 'Pairing Code: ' + wa.pairingCode;
            pairBox.classList.remove('hidden');
          } else {
            pairBox.classList.add('hidden');
          }
        } else {
          badge.className = 'inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold bg-rose-900/60 text-rose-200 border border-rose-500/40';
          badge.innerHTML = '<span class="w-2 h-2 rounded-full bg-rose-400"></span> ' + esc(wa.status || 'disconnected');
          qrBanner.classList.add('hidden');
        }

        // Stats
        document.getElementById('stat-orders').textContent = data.stats.totalOrders;
        document.getElementById('stat-revenue').textContent = '₹' + data.stats.totalRevenue;
        document.getElementById('stat-sessions').textContent = data.stats.activeSessions;
        document.getElementById('stat-docs').textContent = data.stats.totalDocs;

        // Sessions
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
            return '<tr class="hover:bg-slate-50">' +
              '<td class="px-4 py-3"><div class="font-semibold text-slate-900">' + esc(s.customer_name || 'Customer') + '</div><div class="text-slate-500">+' + esc(s.phone) + ' (' + esc(s.preferred_lang) + ')</div></td>' +
              '<td class="px-4 py-3">' + statePill(s.state) + '</td>' +
              '<td class="px-4 py-3">' + (s.service_name ? '<div class="font-medium">' + esc(s.service_name) + '</div><div class="text-slate-500">₹' + esc(s.service_fee) + '</div>' : '<span class="text-slate-400">—</span>') + '</td>' +
              '<td class="px-4 py-3">' + (total ? '<div>' + collected + ' / ' + total + ' verified</div>' + (remaining.length ? '<div class="text-amber-700 mt-0.5">Missing: ' + esc(remaining.join(', ')) + '</div>' : '<div class="text-emerald-700 mt-0.5">All docs ready</div>') : '<span class="text-slate-400">—</span>') + '</td>' +
              '<td class="px-4 py-3 max-w-xs truncate text-slate-600" title="' + esc(s.last_message) + '">' + esc(s.last_message || '—') + '</td>' +
              '<td class="px-4 py-3 text-right"><button onclick="resetCustomerSession(\\'' + esc(s.phone) + '\\')" class="px-2.5 py-1 rounded bg-rose-50 text-rose-700 hover:bg-rose-100 font-semibold border border-rose-200">Test Reset Session</button></td>' +
            '</tr>';
          }).join('');
        }

        // Orders
        const oBody = document.getElementById('orders-body');
        if (!data.orders.length) {
          oBody.innerHTML = '<tr><td colspan="6" class="px-4 py-6 text-center text-slate-400">No confirmed CRM orders yet.</td></tr>';
        } else {
          oBody.innerHTML = data.orders.map((o) => {
            const ex = o.extracted_data || {};
            return '<tr class="hover:bg-slate-50 align-top">' +
              '<td class="px-4 py-3 font-mono font-semibold text-indigo-700">' + esc(o.order_id) + '<div class="text-[11px] text-slate-400 font-sans">' + esc(new Date(o.created_at).toLocaleString()) + '</div></td>' +
              '<td class="px-4 py-3"><div class="font-semibold">' + esc(o.customer_name) + '</div><div class="text-slate-500">+' + esc(o.phone) + '</div></td>' +
              '<td class="px-4 py-3"><div class="font-medium">' + esc(o.service_name) + '</div><div class="text-[11px] text-slate-500 truncate max-w-[200px]" title="' + esc(o.docs_folder_path) + '">' + esc(o.docs_folder_path) + '</div></td>' +
              '<td class="px-4 py-3"><div class="font-bold text-emerald-700">₹' + esc(o.amount) + ' (' + esc(o.payment_app || 'UPI') + ')</div><div class="font-mono text-slate-600">UTR: ' + esc(o.utr_number) + '</div></td>' +
              '<td class="px-4 py-3 text-[11px] text-slate-600"><div><b>Name:</b> ' + esc(ex.full_name || 'N/A') + '</div><div><b>ID:</b> ' + esc(ex.id_number || 'N/A') + '</div><div><b>DOB:</b> ' + esc(ex.dob || 'N/A') + '</div></td>' +
              '<td class="px-4 py-3"><select onchange="updateStatus(\\'' + esc(o.order_id) + '\\', this.value)" class="px-2 py-1 rounded border border-slate-300 bg-white text-xs font-medium">' +
                ['Paid - Ready for Form', 'Form Submitted', 'Completed'].map((st) => '<option value="' + st + '"' + (o.status === st ? ' selected' : '') + '>' + st + '</option>').join('') +
              '</select></td>' +
            '</tr>';
          }).join('');
        }

        // Documents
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
