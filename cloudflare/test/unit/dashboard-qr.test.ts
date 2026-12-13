// Memastikan QR yang ditampilkan dashboard benar-benar bisa dipindai.
//
// Dashboard memakai bundel `public/qrcode.min.js` (dibangun oleh scripts/build-qr-browser.mjs)
// untuk merender QR dinamis sebagai SVG. Test ini mengekstrak modul dari SVG itu, menyusunnya
// jadi bitmap, lalu men-decodenya kembali dengan jsQR — jadi bukan sekadar "string SVG tidak
// kosong", melainkan payload yang sama benar-benar terbaca dari gambar.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import jsQR from 'jsqr';

const STATIC =
  '00020101021126650014COM.GO-JEK.WWW01189360091400000000000215000000000000000303UMI51440014ID.CO.QRIS.WWW0215ID10200000000000303UMI5204581253033605802ID5909TOKO DEMO6007JAKARTA61051234062070703A0163048748';

const bundlePath = fileURLToPath(new URL('../../public/qrcode.min.js', import.meta.url));

function loadQRCode(): { toString: (text: string, opts?: Record<string, unknown>) => Promise<string> } {
  const src = readFileSync(bundlePath, 'utf8');
  const stub = { createElement: () => ({ getContext: () => null }) };
  // Bundel IIFE mendefinisikan `var QRCode` di scope fungsi → kembalikan nilainya.
  const factory = new Function(
    'window',
    'document',
    'self',
    'navigator',
    'Promise',
    'console',
    `${src}; return QRCode;`,
  );
  return factory({}, stub, {}, {}, Promise, console);
}

interface Grid {
  size: number;
  modules: boolean[][];
}

/** Ekstrak modul dari SVG keluaran qrcode: tiap baris = `M1 y.5h{w}` lalu `m{dx} 0h{w}`. */
function svgToGrid(svg: string): Grid {
  const vb = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
  if (!vb) throw new Error('viewBox tidak ditemukan');
  const size = Number(vb[1]);
  const path = /stroke="#000000" d="([^"]+)"/.exec(svg);
  if (!path) throw new Error('path QR tidak ditemukan');

  const modules = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  let x = 0;
  let y = 0;
  const token = /([Mm])(\d+)\s+(\d+(?:\.\d+)?)h(\d+)/g;
  let m: RegExpExecArray | null;
  while ((m = token.exec(path[1])) !== null) {
    const rel = m[1] === 'm';
    x = rel ? x + Number(m[2]) : Number(m[2]);
    y = rel ? y : Math.floor(Number(m[3])); // 'm' selalu "0" vertikal
    const start = y;
    const width = Number(m[4]);
    for (let i = 0; i < width; i++) modules[start][x + i] = true;
    x += width;
  }
  return { size, modules };
}

/** Render grid jadi RGBA dengan quiet zone, lalu decode pakai jsQR. */
function decodeGrid(grid: Grid, scale = 8, quiet = 4): string | null {
  const dim = (grid.size + quiet * 2) * scale;
  const data = new Uint8ClampedArray(dim * dim * 4).fill(255);
  for (let y = 0; y < grid.size; y++) {
    for (let x = 0; x < grid.size; x++) {
      if (!grid.modules[y][x]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const px = (x + quiet) * scale + dx;
          const py = (y + quiet) * scale + dy;
          const o = (py * dim + px) * 4;
          data[o] = 0;
          data[o + 1] = 0;
          data[o + 2] = 0;
        }
      }
    }
  }
  const res = jsQR(data, dim, dim, { inversionAttempts: 'dontInvert' });
  return res ? res.data : null;
}

describe('QR dashboard', () => {
  it('bundel qrcode.min.js ada dan mengekspos toString', () => {
    const QRCode = loadQRCode();
    expect(typeof QRCode.toString).toBe('function');
  });

  it('SVG dari bundel dashboard bisa dipindai kembali menjadi payload yang sama', async () => {
    const QRCode = loadQRCode();
    const svg = await QRCode.toString(STATIC, { type: 'svg', margin: 1, width: 240, errorCorrectionLevel: 'M' });
    expect(svg).toContain('<svg');
    expect(decodeGrid(svgToGrid(svg))).toBe(STATIC);
  });

  it('QR untuk payload dinamis (nominal besar) juga terbaca', async () => {
    const QRCode = loadQRCode();
    const dynamic = STATIC.replace('010211', '010212').replace('63048748', '540610000005802ID6304');
    const payload = `${dynamic.slice(0, -4)}${'0000'}`; // bukan payload sah, hanya menguji ukuran
    const svg = await QRCode.toString(payload, { type: 'svg', margin: 1, width: 240 });
    expect(decodeGrid(svgToGrid(svg))).toBe(payload);
  });
});
