// Port TypeScript dari package notif (parser.go) + uniq (uniq.go).

export const ErrNoMatch = 'nominal tidak ditemukan di notifikasi';
export const ErrNoPattern = 'tidak ada pola parser yang valid';
export const ErrRange = 'rentang kode unik tidak valid';
export const ErrExhausted = 'semua kode unik pada rentang ini sedang dipakai';

/**
 * Pola katalog ditulis untuk RE2/Java dan memakai flag inline `(?i)` di depan.
 * JavaScript tidak mendukung modifier inline, jadi flag itu dipindah ke argumen RegExp.
 */
export function compilePattern(pattern: string): RegExp | null {
  let source = pattern.trim();
  if (!source) return null;
  let flags = '';
  for (;;) {
    const m = /^\(\?([ims]+)\)/.exec(source);
    if (!m) break;
    for (const f of m[1]) if (!flags.includes(f)) flags += f;
    source = source.slice(m[0].length);
  }
  try {
    return new RegExp(source, flags);
  } catch {
    return null;
  }
}

/** Parser mengompilasi pola; pola rusak dilewati, error hanya bila tak ada yang valid. */
export function compilePatterns(patterns: string[]): RegExp[] {
  const res: RegExp[] = [];
  for (const p of patterns) {
    const re = compilePattern(p);
    if (re) res.push(re);
  }
  if (res.length === 0) throw new Error(ErrNoPattern);
  return res;
}

/**
 * "1.426" -> 1426, "1.250.000" -> 1250000, "1.426,00" -> 1426.
 *
 * Dulu seluruh `.` dan `,` dibuang tanpa pandang bulu, sehingga `Rp1.426,00` (format baku
 * Indonesia: titik = ribuan, koma = desimal) terbaca **142600** — seratus kali lipat. Nominal sen
 * itu tidak akan pernah cocok dengan tagihan mana pun, jadi pembayaran sah ditolak selamanya
 * tanpa error apa pun. Aturan yang sama dipakai aplikasi Android (`Parse.kt`) dan paket Go.
 *
 * Koma hanya pemisah desimal kalau di belakangnya ada 1-2 digit (bagian sen); 3 digit berarti
 * pemisah ribuan gaya Inggris. Titik selalu pemisah ribuan — rupiah tidak ditulis dengan titik
 * desimal.
 */
export function toRupiah(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let integer = trimmed;
  const comma = trimmed.lastIndexOf(',');
  if (comma >= 0 && /^\d{1,2}$/.test(trimmed.slice(comma + 1))) integer = trimmed.slice(0, comma);
  const digits = integer.replace(/[.,\s]/g, '');
  if (!/^\d+$/.test(digits)) return null;
  const n = Number(digits);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Extract a merchant transaction ID when the notification exposes one. */
export function findTransactionId(packageName: string, rawText: string): string | null {
  if (packageName !== 'com.bukalapak.mitra') return null;
  // ID Mitra berbentuk INV-GR-<kode>. Segmen boleh mengandung '-' (mis. INV-GR-0006-3VTZ9),
  // tapi tidak boleh diakhiri '-'. Pola harus identik dengan `parseTransactionId` di Parse.kt.
  return rawText.match(/\b(INV-GR-[A-Z0-9]+(?:-[A-Z0-9]+)*)\b/i)?.[1]?.toUpperCase() ?? null;
}

/** ParseAmount mengekstrak nominal (Rupiah bulat) dari teks notifikasi. */
export function parseAmount(patterns: RegExp[], rawText: string): number {
  const n = findAmount(patterns, rawText);
  if (n === null) throw new Error(ErrNoMatch);
  return n;
}

/** Seperti [parseAmount], tapi `null` alih-alih melempar — dipakai jalur yang tidak boleh gagal. */
export function findAmount(patterns: RegExp[], rawText: string): number | null {
  for (const re of patterns) {
    const m = re.exec(rawText);
    if (!m || m.length < 2) continue;
    const n = toRupiah(m[1]);
    if (n === null) continue;
    return n;
  }
  return null;
}

const UNIQUE_TIERS = [99, 299, 999];

/**
 * Pick memilih kode dari [min,max] yang belum menghasilkan nominal terpakai;
 * taken = nominal final (base + kode) yang masih pending. Nominal manual = min == max.
 *
 * Memakai **tiered random** (`1..99` → `1..299` → `1..999` → `max`):
 * - Di kondisi normal, kode selalu diacak di tier terkecil (`1..99`, maks Rp 99) supaya
 *   pembeli tidak kaget mendapat kode besar (mis. Rp 950).
 * - Tetap acak (bukan berurutan) agar nominal berikutnya tidak mudah ditebak.
 * - Otomatis melebar ke tier berikutnya saat ruang kosong tier saat ini < 30% (atau < 10 slot),
 *   sehingga tetap aman saat trafik tinggi tanpa kehabisan slot.
 */
export function pickUniqueCode(base: number, min: number, max: number, taken: number[]): number {
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < min) throw new Error(ErrRange);
  const used = new Set(taken);
  const caps: number[] = [];
  for (const t of UNIQUE_TIERS) {
    if (t >= min && t < max) caps.push(t);
  }
  caps.push(max);

  const free: number[] = [];
  let cursor = min;
  for (const cap of caps) {
    for (; cursor <= cap; cursor++) {
      if (!used.has(base + cursor)) free.push(cursor);
    }
    if (cap === max) {
      if (free.length === 0) throw new Error(ErrExhausted);
      return free[Math.floor(Math.random() * free.length)];
    }
    const span = cap - min + 1;
    const minFree = Math.max(10, Math.ceil(span * 0.3));
    if (free.length >= minFree) {
      return free[Math.floor(Math.random() * free.length)];
    }
  }
  throw new Error(ErrExhausted);
}
