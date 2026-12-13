import { describe, expect, it } from 'vitest';
import QRCode from 'qrcode';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { decodeImage, jpegSize, ErrNoQR, ErrTooLarge, MAX_PIXELS_JPEG, MAX_PIXELS_PNG } from '../../src/decode';

const STATIC =
  '00020101021126650014COM.GO-JEK.WWW01189360091400000000000215000000000000000303UMI51440014ID.CO.QRIS.WWW0215ID10200000000000303UMI5204581253033605802ID5909TOKO DEMO6007JAKARTA61051234062070703A0163048748';

const toJpeg = (width: number, height: number) =>
  new Uint8Array(jpeg.encode({ data: Buffer.alloc(width * height * 4, 255), width, height }, 70).data);

const toPng = (width: number, height: number) => {
  const p = new PNG({ width, height });
  p.data.fill(255);
  return new Uint8Array(PNG.sync.write(p));
};

describe('decode', () => {
  it('membaca payload QR dari PNG', async () => {
    const png = await QRCode.toBuffer(STATIC, { type: 'png', margin: 2, width: 400 });
    expect(await decodeImage(new Uint8Array(png))).toBe(STATIC);
  });

  it('membaca payload QR dari JPEG', async () => {
    const png = await QRCode.toBuffer(STATIC, { type: 'png', margin: 2, width: 400 });
    const rgba = PNG.sync.read(png);
    const jpg = jpeg.encode({ data: rgba.data, width: rgba.width, height: rgba.height }, 92).data;
    expect(await decodeImage(new Uint8Array(jpg))).toBe(STATIC);
  });

  it('jpegSize membaca dimensi dari header SOF tanpa decode', () => {
    expect(jpegSize(toJpeg(120, 80))).toEqual({ width: 120, height: 80 });
  });

  it('jpegSize mengembalikan null untuk data yang bukan JPEG', () => {
    expect(jpegSize(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    expect(jpegSize(new Uint8Array(0))).toBeNull();
  });

  it('menolak JPEG di atas batas piksel SEBELUM decode', async () => {
    const width = 1600;
    expect(width * width).toBeGreaterThan(MAX_PIXELS_JPEG);
    await expect(decodeImage(toJpeg(width, width))).rejects.toThrow(ErrTooLarge);
  });

  it('menolak PNG di atas batas piksel', async () => {
    const width = 2100;
    expect(width * width).toBeGreaterThan(MAX_PIXELS_PNG);
    await expect(decodeImage(toPng(width, width))).rejects.toThrow(ErrTooLarge);
  });

  it('menolak data yang bukan gambar', async () => {
    await expect(decodeImage(new TextEncoder().encode('bukan gambar'))).rejects.toThrow(ErrNoQR);
    await expect(decodeImage(new Uint8Array(0))).rejects.toThrow(ErrNoQR);
  });

  it('batas JPEG lebih ketat daripada PNG (biaya memori jpeg-js)', () => {
    expect(MAX_PIXELS_JPEG).toBeLessThan(MAX_PIXELS_PNG);
  });
});
