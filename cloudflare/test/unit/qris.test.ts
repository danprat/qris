import { describe, expect, it } from 'vitest';
import { crc16, extractMerchantName, parse, serialize, toDynamic, validateStatic, ErrInvalidCRC, ErrInvalidAmount, ErrMalformed, ErrNotStatic } from '../../src/qris';

// Vektor uji yang sama dengan qris_test.go — kalau salah satu sisi berubah, test ini gagal.
const STATIC =
  '00020101021126650014COM.GO-JEK.WWW01189360091400000000000215000000000000000303UMI51440014ID.CO.QRIS.WWW0215ID10200000000000303UMI5204581253033605802ID5909TOKO DEMO6007JAKARTA61051234062070703A0163048748';

describe('qris', () => {
  it('menerima QRIS statis contoh', () => {
    expect(() => validateStatic(STATIC)).not.toThrow();
  });

  it('menolak payload dengan CRC rusak', () => {
    const broken = STATIC.replace('5909TOKO', '5909ROKO');
    expect(() => validateStatic(broken)).toThrow(ErrInvalidCRC);
  });

  it('menolak payload terlalu pendek', () => {
    expect(() => validateStatic('0002')).toThrow(ErrMalformed);
  });

  it('menolak QRIS dinamis', () => {
    const dynamic = toDynamic(STATIC, 50137);
    expect(() => validateStatic(dynamic)).toThrow(ErrNotStatic);
  });

  it('toDynamic: tag 01→12, tag 54, identitas merchant tetap, CRC konsisten', () => {
    const out = toDynamic(STATIC, 50137);
    const items = parse(out);
    expect(items.find((t) => t.tag === '01')?.value).toBe('12');
    expect(items.find((t) => t.tag === '54')?.value).toBe('50137');
    expect(items.find((t) => t.tag === '59')?.value).toBe('TOKO DEMO');
    expect(items.find((t) => t.tag === '58')?.value).toBe('ID');
    const body = out.slice(0, -4);
    expect(body.endsWith('6304')).toBe(true);
    expect(crc16(body)).toBe(out.slice(-4));
  });

  it('toDynamic menolak nominal 0 / negatif', () => {
    expect(() => toDynamic(STATIC, 0)).toThrow(ErrInvalidAmount);
    expect(() => toDynamic(STATIC, -1)).toThrow(ErrInvalidAmount);
  });

  it('extractMerchantName membaca tag 59', () => {
    expect(extractMerchantName(STATIC)).toBe('TOKO DEMO');
    expect(extractMerchantName('bukan payload')).toBe('');
  });

  it('parse/serialize bolak-balik stabil', () => {
    expect(serialize(parse(STATIC))).toBe(STATIC);
  });

  it('CRC16 cocok dengan nilai referensi independen', () => {
    expect(crc16('6304')).toBe('6007');
  });
});
