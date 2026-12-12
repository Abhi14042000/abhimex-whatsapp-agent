# Abhimex Multiservices — WhatsApp AI Sales & Operations Agent

Production-ready Node.js WhatsApp AI agent for **Abhimex Multiservices** (e-Seva & citizen documentation center, Dhayari, Pune). Built with `@whiskeysockets/baileys`, `@google/genai` (`gemini-3.5-flash-lite`), Node.js built-in `node:sqlite`, and Express.js.

## Features
- **Bilingual Conversational AI (Marathi & English):** Automatically replies in natural Marathi (Devanagari) or English based on the customer's message, detects service requests from `services.json`, and sends exact fees & document checklists.
- **Multimodal Document OCR & Verification (Images + PDFs):** Saves all uploads under `./uploads/<customer_phone>/`, checks clarity/readability, matches against remaining required documents, and extracts KYC fields (`full_name`, `id_number`, `dob`, `address`).
- **Automated UPI Payment QR & Receipt Verification:** Automatically sends `./assets/payment_qr.png` once all documents are verified, validates UPI payment screenshots/PDFs for completion & fee match, extracts the 12-digit `utr_number` + `payment_app`, and prevents duplicate UTR reuse in SQLite.
- **CRM Auto-Entry & Owner WhatsApp Alert:** Inserts confirmed orders (`Paid - Ready for Form`) into `abhimex_agent.db`, alerts `OWNER_PHONE` on WhatsApp with customer details & local documents folder path, sends a customer receipt, and resets the active session.
- **Local Admin Dashboard (`http://localhost:4000`):** Live WhatsApp connection status & QR preview, active sessions with **"Test Reset Session"** button, confirmed CRM orders, and clickable uploaded document links.

---

## Folder Structure
```text
abhimex-whatsapp-agent/
├── assets/
│   └── payment_qr.png       # Your UPI QR code (auto-generated placeholder if missing)
├── auth_info/               # Persistent Baileys WhatsApp session (created automatically)
├── scripts/
│   └── generate-qr.js       # Placeholder UPI QR generator
├── uploads/                 # Customer documents organized by phone number
├── .env.example             # Environment variable template
├── db.js                    # SQLite schema & queries (portable to MySQL)
├── geminiService.js         # Gemini Interactions API + JSON schema enforcement
├── package.json
├── server.js                # Express dashboard + bootstrap entrypoint
├── services.json            # Editable service catalog, fees, and required docs
├── whatsappBot.js           # Baileys socket handler, media downloader, notifications
└── README.md
```

---

## 1. Local Setup on Windows

### Prerequisites
- **Node.js v22.5+** (uses built-in `node:sqlite` — zero Windows C++ native build tools required; tested on Node v22.17.0)
- A **Google Gemini API Key** from [Google AI Studio](https://aistudio.google.com/apikey)

### Step-by-Step Installation
1. Open PowerShell in the project folder:
   ```powershell
   cd C:\path\to\abhimex-whatsapp-agent
   ```
2. Install dependencies:
   ```powershell
   npm install
   ```
3. Create `.env` from `.env.example`:
   ```powershell
   Copy-Item .env.example .env
   ```
4. Edit `.env` and fill in your credentials:
   ```env
   GEMINI_API_KEY=your_actual_gemini_api_key
   GEMINI_MODEL=gemini-3.5-flash-lite
   OWNER_PHONE=918605192561
   PORT=4000
   UPI_ID=yourupi@okaxis
   SHOP_NAME=Abhimex Multiservices
   ```
5. **Add your real UPI Payment QR (`./assets/payment_qr.png`):**
   - Save your official PhonePe / GPay / BharatPe merchant QR screenshot as `assets\payment_qr.png`.
   - *(Optional)* If you want to test immediately with a generated placeholder QR, run:
     ```powershell
     npm run generate-qr
     ```
     (The server also auto-generates a placeholder if `assets/payment_qr.png` is missing.)

6. Start the agent and local admin dashboard:
   ```powershell
   npm start
   ```
7. **Link WhatsApp:**
   - **Option A (QR Scan - Default):** Scan the QR code printed in the terminal (or open `http://localhost:4000` to scan it in the browser) via **WhatsApp → Linked Devices → Link a Device**.
   - **Option B (Pairing Code):** Set `PAIRING_PHONE=91XXXXXXXXXX` in `.env`, restart `npm start`, and enter the 8-character code shown in the terminal/dashboard inside **WhatsApp → Linked Devices → Link with phone number**.

8. Open the Admin Dashboard at **`http://localhost:4000`**.

---

## 2. Deploying on an Ubuntu Linux VPS with PM2

1. **Install Node.js 22 LTS & PM2 on Ubuntu:**
   ```bash
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
   sudo apt-get install -y nodejs build-essential python3
   sudo npm install -g pm2
   ```
2. **Upload or clone the project to `/opt/abhimex-whatsapp-agent`:**
   ```bash
   cd /opt/abhimex-whatsapp-agent
   npm ci --omit=dev
   cp .env.example .env
   nano .env   # Add GEMINI_API_KEY, OWNER_PHONE, UPI_ID
   ```
3. **Copy your real `payment_qr.png` into `./assets/payment_qr.png`:**
   ```bash
   mkdir -p assets
   # scp payment_qr.png user@vps:/opt/abhimex-whatsapp-agent/assets/payment_qr.png
   ```
4. **First-time WhatsApp link (interactive terminal QR or pairing code):**
   ```bash
   npm start
   ```
   Scan the QR code in the terminal (or enter pairing code). Once you see `[WA] Connected as +91...`, press `Ctrl+C`. Your `auth_info/` folder now stores the session persistently.
5. **Run persistently in the background with PM2:**
   ```bash
   pm2 start server.js --name abhimex-wa-agent
   pm2 save
   pm2 startup
   ```
6. **Monitor logs and status:**
   ```bash
   pm2 status
   pm2 logs abhimex-wa-agent
   ```
7. *(Optional)* Restrict port `4000` via UFW or SSH tunnel so the local CRM dashboard isn't exposed publicly:
   ```bash
   sudo ufw deny 4000
   # Access safely from your Windows PC via SSH tunnel:
   # ssh -L 4000:localhost:4000 user@your-vps-ip
   ```

---

## Notes
- **Model Selection:** `geminiService.js` uses `ai.models.generateContent` with `gemini-3.5-flash-lite` (`GEMINI_MODEL` in `.env`) and `responseMimeType: 'application/json'` structured schemas (replaces deprecated `gemini-2.5-flash`, which returns `404 NOT_FOUND` for new API keys).
- **Migrating SQLite to MySQL later:** All database tables and queries live exclusively in `db.js` with standard scalar columns and JSON text fields, so swapping Node's built-in `node:sqlite` to `mysql2` only requires updating `db.js`.
