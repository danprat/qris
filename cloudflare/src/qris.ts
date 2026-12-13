// Port TypeScript dari library Go github.com/saquone/qris (tlv.go, crc.go, validate.go,
// engine.go). Perilaku, urutan tag, dan pesan error sengaja dibuat identik supaya
// klien yang sudah ada tidak perlu diubah.

export const ErrMalformed = 'QRIS tidak terbaca (format)';
export const ErrInvalidCRC = 'QRIS tidak valid (checksum)';
export const ErrMissingTag = 'QRIS tidak lengkap';
export const ErrNotStatic = 'Ini QRIS dinamis, butuh QRIS statis';
export const ErrNotIDR = 'QRIS bukan mata uang Rupiah';
export const ErrInvalidAmount = 'nominal tidak valid';

export interface TLV {
  tag: string;
  value: string;
}

/** CRC16 CCITT-FALSE: poly 0x1021, init 0xFFFF, no reflect, xorout 0x0000. */
export function crc16(s: string): string {
  let crc = 0xffff;
  for (let i = 0; i < s.length; i++) {
    crc ^= s.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

/** Parse memecah payload EMVCo jadi daftar TLV berurutan. */
export function parse(payload: string): TLV[] {
  const out: TLV[] = [];
  let i = 0;
  while (i < payload.length) {
    if (i + 4 > payload.length) throw new Error(ErrMalformed);
    const tag = payload.slice(i, i + 2);
    const rawLength = payload.slice(i + 2, i + 4);
    if (!/^\d{2}$/.test(rawLength)) throw new Error(ErrMalformed);
    const length = Number(rawLength);
    const start = i + 4;
    const end = start + length;
    if (end > payload.length) throw new Error(ErrMalformed);
    out.push({ tag, value: payload.slice(start, end) });
    i = end;
  }
  if (out.length === 0) throw new Error(ErrMalformed);
  return out;
}

/** Serialize merangkai TLV jadi payload (Tag + Length 2 digit + Value). */
export function serialize(items: TLV[]): string {
  let b = '';
  for (const t of items) {
    b += t.tag + String(t.value.length).padStart(2, '0') + t.value;
  }
  return b;
}

export function get(items: TLV[], tag: string): string | undefined {
  for (const t of items) if (t.tag === tag) return t.value;
  return undefined;
}

function upsert(items: TLV[], tag: string, value: string): TLV[] {
  for (const t of items) {
    if (t.tag === tag) {
      t.value = value;
      return items;
    }
  }
  items.push({ tag, value });
  return items;
}

/** ValidateStatic memastikan payload = QRIS statis IDR dengan CRC benar. */
export function validateStatic(payload: string): void {
  if (payload.length < 8) throw new Error(ErrMalformed);
  const body = payload.slice(0, payload.length - 4); // CRC dihitung sampai (termasuk) "6304"
  if (body.slice(body.length - 4) !== '6304') throw new Error(ErrMalformed);
  if (crc16(body) !== payload.slice(payload.length - 4).toUpperCase()) throw new Error(ErrInvalidCRC);
  const items = parse(payload);
  for (const tag of ['00', '01', '53', '58', '59', '63']) {
    if (get(items, tag) === undefined) throw new Error(ErrMissingTag);
  }
  if (get(items, '01') !== '11') throw new Error(ErrNotStatic);
  if (get(items, '53') !== '360') throw new Error(ErrNotIDR);
}

/**
 * ToDynamic mengubah QRIS statis jadi dinamis bernominal: tag 01→12, sisip 54,
 * hitung ulang CRC. Identitas merchant tidak disentuh — tujuan dana tetap sama.
 */
export function toDynamic(staticPayload: string, amount: number): string {
  if (!Number.isInteger(amount) || amount <= 0) throw new Error(ErrInvalidAmount);
  let items = parse(staticPayload);
  items = upsert(items, '01', '12');
  items = upsert(items, '54', String(amount));
  items = items.filter((t) => t.tag !== '63');
  // sortByTag: urutan tag menaik (konvensi EMVCo — 54 sebelum 58). Sort stabil.
  items.sort((a, b) => Number(a.tag) - Number(b.tag));

  const body = serialize(items) + '6304';
  return body + crc16(body);
}

/** ExtractMerchantName mengambil nama merchant (tag 59). */
export function extractMerchantName(payload: string): string {
  try {
    return get(parse(payload), '59') ?? '';
  } catch {
    return '';
  }
}
