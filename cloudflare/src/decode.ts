// Pembaca QR dari gambar PNG/JPEG. Go memakai gozxing; di Worker kita pakai jsQR
// (pure JS) dengan dua dekoder tipis:
//   - PNG: parser minimal + DecompressionStream('deflate') bawaan Workers (tanpa dependensi)
//   - JPEG: jpeg-js (pure JS, tanpa dependensi native)
//
// Batas ukuran berbeda per format karena biaya memorinya berbeda jauh:
//   - PNG hanya mengalokasi RGBA (4 byte/piksel) + buffer hasil inflate.
//   - jpeg-js mengalokasi beberapa salinan internal; pengukuran: 1,44 MP ≈ 82 MB RSS,
//     2,56 MP ≈ 119 MB, 9 MP ≈ 396 MB. Isolate Worker dibatasi 128 MB, jadi JPEG di atas
//     ~1,5 MP pasti mati dengan Error 1102 — dulu itu terjadi pada foto kamera 16 MP dan
//     klien menerima 503, bukan pesan yang bisa ditindaklanjuti.

import jsQR from 'jsqr';
import jpeg from 'jpeg-js';

export const ErrNoQR = 'QR tidak terbaca. Foto lebih jelas/lurus.';

/** Batas piksel per format (lihat catatan memori di atas). */
export const MAX_PIXELS_PNG = 4_000_000;
export const MAX_PIXELS_JPEG = 1_500_000;

/** Pesan khusus supaya klien tahu harus mengirim gambar lebih kecil, bukan "QR tidak terbaca". */
export const ErrTooLarge = 'Gambar terlalu besar. Kirim screenshot QRIS (maks ~1,5 MP untuk JPEG, ~4 MP untuk PNG).';

interface RGBA {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function isPng(b: Uint8Array): boolean {
  return PNG_SIGNATURE.every((v, i) => b[i] === v);
}

function isJpeg(b: Uint8Array): boolean {
  return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

function readU32(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

/**
 * Dimensi JPEG dibaca dari marker SOF sebelum decode, supaya gambar raksasa ditolak tanpa
 * pernah mengalokasi memori. (Dulu pemeriksaan ukuran dilakukan SETELAH decode — sudah telat.)
 */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = bytes[i + 1];
    // SOF0..SOF15, kecuali DHT (C4), JPG (C8), DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (bytes[i + 5] << 8) | bytes[i + 6], width: (bytes[i + 7] << 8) | bytes[i + 8] };
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    if (length < 2) return null;
    i += 2 + length;
  }
  return null;
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const body = new Response(data).body;
  if (!body) throw new Error(ErrNoQR);
  const stream = body.pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function decodePng(bytes: Uint8Array): Promise<RGBA> {
  let off = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat: Uint8Array[] = [];
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;

  while (off + 8 <= bytes.length) {
    const length = readU32(bytes, off);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const start = off + 8;
    const end = start + length;
    if (end + 4 > bytes.length) throw new Error(ErrNoQR);
    const chunk = bytes.subarray(start, end);
    if (type === 'IHDR') {
      width = readU32(chunk, 0);
      height = readU32(chunk, 4);
      depth = chunk[8];
      colorType = chunk[9];
      interlace = chunk[12];
    } else if (type === 'PLTE') palette = chunk;
    else if (type === 'tRNS') trns = chunk;
    else if (type === 'IDAT') idat.push(chunk);
    else if (type === 'IEND') break;
    off = end + 4; // lewati CRC
  }

  if (!width || !height || interlace !== 0) throw new Error(ErrNoQR);
  if (width * height > MAX_PIXELS_PNG) throw new Error(ErrTooLarge);
  // 8-bit saja: cukup untuk screenshot QR.
  if (depth !== 8) throw new Error(ErrNoQR);
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (!channels || (colorType === 3 && !palette)) throw new Error(ErrNoQR);

  let raw: Uint8Array;
  if (idat.length === 0) throw new Error(ErrNoQR);
  const joined = new Uint8Array(idat.reduce((n, c) => n + c.length, 0));
  let p = 0;
  for (const c of idat) {
    joined.set(c, p);
    p += c.length;
  }
  raw = await inflate(joined);

  const stride = width * channels;
  const out = new Uint8ClampedArray(width * height * 4);
  const prev = new Uint8Array(stride);
  let line: Uint8Array = new Uint8Array(stride);
  let src = 0;

  for (let y = 0; y < height; y++) {
    if (src + 1 + stride > raw.length) throw new Error(ErrNoQR);
    const filter = raw[src++];
    line = raw.subarray(src, src + stride) as Uint8Array;
    src += stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? line[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = line[x];
      switch (filter) {
        case 0:
          break;
        case 1:
          v += a;
          break;
        case 2:
          v += b;
          break;
        case 3:
          v += (a + b) >> 1;
          break;
        case 4: {
          const pa = Math.abs(b - c);
          const pb = Math.abs(a - c);
          const pc = Math.abs(a + b - 2 * c);
          v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
        default:
          throw new Error(ErrNoQR);
      }
      line[x] = v & 0xff;
    }
    prev.set(line);

    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      let r: number, g: number, bl: number, al = 255;
      if (colorType === 0) {
        r = g = bl = line[x];
      } else if (colorType === 2) {
        r = line[x * 3];
        g = line[x * 3 + 1];
        bl = line[x * 3 + 2];
      } else if (colorType === 3) {
        const idx = line[x];
        r = palette![idx * 3];
        g = palette![idx * 3 + 1];
        bl = palette![idx * 3 + 2];
        if (trns && idx < trns.length) al = trns[idx];
      } else if (colorType === 4) {
        r = g = bl = line[x * 2];
        al = line[x * 2 + 1];
      } else {
        r = line[x * 4];
        g = line[x * 4 + 1];
        bl = line[x * 4 + 2];
        al = line[x * 4 + 3];
      }
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = bl;
      out[o + 3] = al;
    }
  }
  return { data: out, width, height };
}

function decodeJpeg(bytes: Uint8Array): RGBA {
  const size = jpegSize(bytes);
  if (!size) throw new Error(ErrNoQR);
  if (size.width * size.height > MAX_PIXELS_JPEG) throw new Error(ErrTooLarge);

  let img: { data: Uint8Array; width: number; height: number };
  try {
    // maxMemoryUsageInMB diturunkan dari 512 ke 96: lebih baik gagal rapi daripada
    // menabrak batas 128 MB isolate dan menghasilkan Error 1102 tanpa pesan.
    img = jpeg.decode(bytes, { useTArray: true, maxMemoryUsageInMB: 96, formatAsRGBA: true });
  } catch {
    throw new Error(ErrTooLarge);
  }
  return { data: new Uint8ClampedArray(img.data), width: img.width, height: img.height };
}

/** Decode membaca payload QR dari bytes gambar (PNG/JPEG). */
export async function decodeImage(bytes: Uint8Array): Promise<string> {
  if (bytes.length === 0) throw new Error(ErrNoQR);
  let img: RGBA;
  if (isPng(bytes)) {
    img = await decodePng(bytes);
  } else if (isJpeg(bytes)) {
    img = decodeJpeg(bytes);
  } else {
    throw new Error(ErrNoQR);
  }
  const result = jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
  if (!result || !result.data) throw new Error(ErrNoQR);
  return result.data;
}
