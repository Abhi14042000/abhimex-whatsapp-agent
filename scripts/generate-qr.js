import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import 'dotenv/config';

/**
 * Generates a valid scannable UPI payment QR image at `./assets/payment_qr.png`
 * when no custom QR image has been provided by the shop owner.
 */
export async function ensurePaymentQr(targetPath = process.env.PAYMENT_QR_PATH || './assets/payment_qr.png') {
  const resolvedPath = path.resolve(targetPath);
  if (fs.existsSync(resolvedPath)) {
    return resolvedPath;
  }

  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });

  const upiId = process.env.UPI_ID || 'abhimexmultiservices@upi';
  const shopName = process.env.SHOP_NAME || 'Abhimex Multiservices';
  const upiPayload = `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(shopName)}&cu=INR`;

  await QRCode.toFile(resolvedPath, upiPayload, {
    type: 'png',
    width: 512,
    margin: 3,
    color: {
      dark: '#111827',
      light: '#FFFFFF'
    }
  });

  console.log(`[QR] Generated placeholder UPI QR code at: ${resolvedPath}`);
  return resolvedPath;
}

// Allow running directly via `npm run generate-qr`
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isDirectRun) {
  ensurePaymentQr()
    .then((p) => {
      console.log(`Payment QR ready: ${p}`);
      process.exit(0);
    })
    .catch((err) => {
      console.error('Failed to generate QR:', err);
      process.exit(1);
    });
}
