// Entry untuk bundel QR encoder versi browser yang dipakai dashboard.
// Fungsi `toString` menghasilkan SVG string — tidak butuh canvas, jadi tidak ada
// ketergantungan pada <canvas> dan hasilnya tetap tajam di layar HP.
import * as QRCode from 'qrcode/lib/browser.js';

export const toString = QRCode.toString;
export const toDataURL = QRCode.toDataURL;
export const toCanvas = QRCode.toCanvas;
