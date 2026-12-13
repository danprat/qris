// Lapisan penyimpanan D1 — padanan 1:1 dari cmd/qris-server/store.go.

export const ChargePending = 'pending';
export const ChargePaid = 'paid';
export const ChargeExpired = 'expired';

export interface Merchant {
  id: number;
  name: string;
  payload: string;
  image_file: string;
  created_at: number;
}

export interface Charge {
  id: number;
  merchant_id: number;
  base_amount: number;
  unique_code: number;
  amount: number;
  payload: string;
  status: string;
  created_at: number;
  expires_at: number;
  paid_at: number | null;
}

export interface Notification {
  id?: number;
  package_name: string;
  title: string;
  text: string;
  posted_at: number;
  amount: number | null;
  charge_id: number | null;
  received_at: number;
}

const CHARGE_COLS =
  'id, merchant_id, base_amount, unique_code, amount, payload, status, created_at, expires_at, paid_at';

export async function hashAPIKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function authenticateMerchant(db: D1Database, key: string): Promise<Merchant | null> {
  if (!key) return null;
  return db
    .prepare('SELECT id, name, payload, image_file, created_at FROM merchant WHERE api_key_hash = ?')
    .bind(await hashAPIKey(key))
    .first<Merchant>();
}

/**
 * SaveMerchant menyimpan QRIS statis. Payload unik: mengunggah ulang QRIS yang sama
 * memperbarui baris lama (nama, gambar, API key) dan mengembalikan id yang sama.
 */
export async function saveMerchant(
  db: D1Database,
  m: { name: string; payload: string; imageFile: string; apiKeyHash: string },
): Promise<{ id: number; previousImage: string | null }> {
  const now = Date.now();
  const previous = await db
    .prepare('SELECT id, image_file FROM merchant WHERE payload = ?')
    .bind(m.payload)
    .first<{ id: number; image_file: string }>();
  await db
    .prepare(
      `INSERT INTO merchant (name, payload, image_file, api_key_hash, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(payload) DO UPDATE SET name = excluded.name, image_file = excluded.image_file,
         api_key_hash = excluded.api_key_hash`,
    )
    .bind(m.name, m.payload, m.imageFile, m.apiKeyHash, now)
    .run();
  if (previous) return { id: previous.id, previousImage: previous.image_file };
  const row = await db.prepare('SELECT id FROM merchant WHERE payload = ?').bind(m.payload).first<{ id: number }>();
  return { id: row?.id ?? 0, previousImage: null };
}

export async function merchants(db: D1Database): Promise<Merchant[]> {
  const { results } = await db
    .prepare('SELECT id, name, payload, image_file, created_at FROM merchant ORDER BY id')
    .all<Merchant>();
  return results ?? [];
}

export async function expireMerchantDue(db: D1Database, merchantID: number, now: number): Promise<void> {
  await db
    .prepare('UPDATE charge SET status = ? WHERE merchant_id = ? AND status = ? AND expires_at <= ?')
    .bind(ChargeExpired, merchantID, ChargePending, now)
    .run();
}

export async function pendingCounts(db: D1Database, merchantID: number, base: number): Promise<{ total: number; same: number }> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN base_amount = ? THEN 1 ELSE 0 END), 0) AS same
       FROM charge WHERE merchant_id = ? AND status = ?`,
    )
    .bind(base, merchantID, ChargePending)
    .first<{ total: number; same: number }>();
  return { total: Number(row?.total ?? 0), same: Number(row?.same ?? 0) };
}

/** Nominal tagihan yang masih pending, dipakai uniq.Pick supaya nominal tak pernah kembar. */
export async function takenAmounts(db: D1Database, merchantID: number, base: number): Promise<number[]> {
  const { results } = await db
    .prepare('SELECT amount FROM charge WHERE merchant_id = ? AND status = ? AND amount >= ?')
    .bind(merchantID, ChargePending, base)
    .all<{ amount: number }>();
  return (results ?? []).map((r) => Number(r.amount));
}

export type InsertChargeResult = { ok: true; id: number } | { ok: false; reason: 'cap' | 'collision' };

/**
 * Menyimpan tagihan dengan dua penjagaan yang ATOMIK di dalam satu statement:
 *
 *  1. Batas pending (total & per nominal dasar) diperiksa di klausa WHERE, bukan lewat
 *     SELECT terpisah. Dulu delapan request bersamaan bisa menembus batas 5 karena semuanya
 *     membaca hitungan yang sama sebelum ada yang INSERT.
 *  2. Nominal final yang sudah dipakai tagihan pending lain ditolak oleh unique index parsial
 *     (migrasi 0004). Pemanggil lalu mencoba kode unik lain — reason 'collision'.
 */
export async function insertCharge(
  db: D1Database,
  c: Omit<Charge, 'id' | 'paid_at' | 'status'>,
  caps: { total: number; perAmount: number },
): Promise<InsertChargeResult> {
  try {
    const res = await db
      .prepare(
        `INSERT INTO charge (merchant_id, base_amount, unique_code, amount, payload, status, created_at, expires_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?
          WHERE (SELECT COUNT(*) FROM charge WHERE merchant_id = ? AND status = ?) < ?
            AND (SELECT COUNT(*) FROM charge WHERE merchant_id = ? AND base_amount = ? AND status = ?) < ?`,
      )
      .bind(
        c.merchant_id,
        c.base_amount,
        c.unique_code,
        c.amount,
        c.payload,
        ChargePending,
        c.created_at,
        c.expires_at,
        c.merchant_id,
        ChargePending,
        caps.total,
        c.merchant_id,
        c.base_amount,
        ChargePending,
        caps.perAmount,
      )
      .run();
    const id = Number(res.meta.last_row_id ?? 0);
    if (Number(res.meta.changes ?? 0) === 0 || id === 0) return { ok: false, reason: 'cap' };
    return { ok: true, id };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('UNIQUE constraint failed')) return { ok: false, reason: 'collision' };
    throw err;
  }
}

/**
 * Retensi: notifikasi dan tagihan lama dibuang supaya D1 tidak tumbuh selamanya.
 * Dijalankan dari cron; batasnya sengaja longgar (tagihan 90 hari, notifikasi 30 hari).
 */
export async function prune(db: D1Database, now: number, chargeDays = 90, notificationDays = 30): Promise<{ charges: number; notifications: number }> {
  const chargeCut = now - chargeDays * 86_400_000;
  const noteCut = now - notificationDays * 86_400_000;
  const c = await db.prepare("DELETE FROM charge WHERE status != 'pending' AND created_at < ?").bind(chargeCut).run();
  const n = await db.prepare('DELETE FROM notification WHERE posted_at < ?').bind(noteCut).run();
  return { charges: Number(c.meta.changes ?? 0), notifications: Number(n.meta.changes ?? 0) };
}

/** SaveNotification mengabaikan duplikat — pengiriman ulang harus tetap dijawab 2xx. */

export async function charges(db: D1Database, limit: number): Promise<Charge[]> {
  const { results } = await db
    .prepare(`SELECT ${CHARGE_COLS} FROM charge ORDER BY created_at DESC LIMIT ?`)
    .bind(limit)
    .all<Charge>();
  return results ?? [];
}

export async function charge(db: D1Database, id: number): Promise<Charge | null> {
  return db.prepare(`SELECT ${CHARGE_COLS} FROM charge WHERE id = ?`).bind(id).first<Charge>();
}

/** ExpireDue menandai tagihan pending yang sudah lewat waktu. */
export async function expireDue(db: D1Database, now: number): Promise<void> {
  await db
    .prepare('UPDATE charge SET status = ? WHERE status = ? AND expires_at < ?')
    .bind(ChargeExpired, ChargePending, now)
    .run();
}

/**
 * MatchCharge mencari tagihan pending bernominal PERSIS sama, yang paling lama menunggu
 * (FIFO), lalu menandainya lunas. Return null bila tidak ada yang cocok.
 *
 * UPDATE ... WHERE id = (subselect) AND status = 'pending' membuat klaim tagihan tetap
 * atomik walau dua notifikasi kembar diproses bersamaan — yang kalah dapat changes = 0.
 */
export async function matchCharge(db: D1Database, amount: number, now: number): Promise<number | null> {
  const { results } = await db
    .prepare(
      `UPDATE charge SET status = ?, paid_at = ?
        WHERE id = (SELECT id FROM charge WHERE status = ? AND amount = ? ORDER BY created_at ASC, id ASC LIMIT 1)
          AND status = ?
        RETURNING id`,
    )
    .bind(ChargePaid, now, ChargePending, amount, ChargePending)
    .all<{ id: number }>();
  const id = results?.[0]?.id;
  return id == null ? null : Number(id);
}

/**
 * SaveNotification mengabaikan duplikat — pengiriman ulang harus tetap dijawab 2xx.
 */
export async function saveNotification(db: D1Database, n: Notification): Promise<void> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO notification (package_name, title, text, posted_at, amount, charge_id, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(n.package_name, n.title, n.text, n.posted_at, n.amount, n.charge_id, n.received_at)
    .run();
}

export async function notifications(db: D1Database, limit: number): Promise<Notification[]> {
  const { results } = await db
    .prepare(
      `SELECT id, package_name, title, text, posted_at, amount, charge_id, received_at
       FROM notification ORDER BY posted_at DESC LIMIT ?`,
    )
    .bind(limit)
    .all<Notification>();
  return results ?? [];
}

/**
 * Rate limit pembuatan charge per API key. Server Go menyimpannya di memori proses;
 * Worker berjalan di banyak isolate, jadi hitungannya disimpan di D1 (sliding window).
 */
/**
 * Rate limit pembuatan charge per API key, sliding window 1 menit.
 *
 * Hitungannya dilakukan DI DALAM statement INSERT (klausa WHERE), bukan lewat
 * DELETE→SELECT→INSERT terpisah: burst paralel dulu bisa lolos karena semua request membaca
 * jumlah yang sama sebelum ada yang mencatat dirinya.
 */
export async function allowCharge(
  db: D1Database,
  key: string,
  now: number,
  limit: number,
  windowMs: number,
): Promise<boolean> {
  const cut = now - windowMs;
  await db.prepare('DELETE FROM rate_hit WHERE api_key = ? AND at <= ?').bind(key, cut).run();
  const res = await db
    .prepare(
      `INSERT INTO rate_hit (api_key, at)
       SELECT ?, ? WHERE (SELECT COUNT(*) FROM rate_hit WHERE api_key = ? AND at > ?) < ?`,
    )
    .bind(key, now, key, cut, limit)
    .run();
  return Number(res.meta.changes ?? 0) > 0;
}
