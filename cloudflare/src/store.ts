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
  tx_id: string | null;
  amount: number | null;
  charge_id: number | null;
  received_at: number;
}

const CHARGE_COLS =
  'id, merchant_id, base_amount, unique_code, amount, payload, status, created_at, expires_at, paid_at';
const CHARGE_COMPACT_COLS =
  'id, merchant_id, base_amount, unique_code, amount, status, created_at, expires_at, paid_at';

/** Proyeksi status expired secara real-time saat dibaca (0 write D1, akurat tanpa tunggu cron). */
export function withEffectiveStatus<T extends { status: string; expires_at: number }>(c: T, now = Date.now()): T {
  if (c.status === ChargePending && c.expires_at <= now) {
    return { ...c, status: ChargeExpired };
  }
  return c;
}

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
/**
 * SaveMerchant menyimpan QRIS statis. Payload unik: mengunggah ulang QRIS yang sama hanya
 * memperbarui nama + gambar, dan **mempertahankan API key** yang sudah ada.
 *
 * Dulu unggah ulang ikut merotasi `api_key_hash`, sehingga salah klik di dashboard langsung
 * mematikan integrasi klien tanpa peringatan. Rotasi sekarang hanya lewat tindakan eksplisit
 * (`rotateMerchantKey`).
 */
export async function saveMerchant(
  db: D1Database,
  m: { name: string; payload: string; imageFile: string; apiKeyHash: string },
): Promise<{ id: number; created: boolean; previousImage: string | null }> {
  const existing = await db
    .prepare('SELECT id, image_file FROM merchant WHERE payload = ?')
    .bind(m.payload)
    .first<{ id: number; image_file: string }>();

  if (existing) {
    await db
      .prepare('UPDATE merchant SET name = ?, image_file = ? WHERE id = ?')
      .bind(m.name, m.imageFile, existing.id)
      .run();
    return { id: existing.id, created: false, previousImage: existing.image_file };
  }

  try {
    const res = await db
      .prepare('INSERT INTO merchant (name, payload, image_file, api_key_hash, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(m.name, m.payload, m.imageFile, m.apiKeyHash, Date.now())
      .run();
    return { id: Number(res.meta.last_row_id ?? 0), created: true, previousImage: null };
  } catch (err) {
    // Balapan: request lain menyisipkan payload yang sama lebih dulu → perlakukan sebagai update.
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('UNIQUE constraint failed')) throw err;
    const row = await db.prepare('SELECT id FROM merchant WHERE payload = ?').bind(m.payload).first<{ id: number }>();
    if (!row) throw err;
    await db.prepare('UPDATE merchant SET name = ?, image_file = ? WHERE id = ?').bind(m.name, m.imageFile, row.id).run();
    return { id: row.id, created: false, previousImage: null };
  }
}

/** Rotasi API key merchant. Key lama mati seketika; hanya hash yang disimpan. */
export async function rotateMerchantKey(db: D1Database, id: number, apiKeyHash: string): Promise<boolean> {
  const res = await db.prepare('UPDATE merchant SET api_key_hash = ? WHERE id = ?').bind(apiKeyHash, id).run();
  return Number(res.meta.changes ?? 0) > 0;
}

export async function merchantById(db: D1Database, id: number): Promise<Merchant | null> {
  return db
    .prepare('SELECT id, name, payload, image_file, created_at FROM merchant WHERE id = ?')
    .bind(id)
    .first<Merchant>();
}

export async function merchants(db: D1Database): Promise<Merchant[]> {
  const { results } = await db
    .prepare('SELECT id, name, payload, image_file, created_at FROM merchant ORDER BY id')
    .all<Merchant>();
  return results ?? [];
}

export async function expireMerchantDue(db: D1Database, merchantID: number, now: number): Promise<number> {
  // Literal `status = 'pending'` wajib agar SQLite memakai partial index `charge_pending_expires`.
  // Unary `+merchant_id` menjaga planner memilih `expires_at <= ?` lebih dulu (0 baris discan bila tak ada yang kedaluwarsa).
  const res = await db
    .prepare("UPDATE charge SET status = 'expired' WHERE status = 'pending' AND expires_at <= ? AND +merchant_id = ?")
    .bind(now, merchantID)
    .run();
  return Number(res.meta.changes ?? 0);
}

/** Nominal tagihan pending pada rentang [minAmount, maxAmount], memakai covering partial index. */
export async function takenAmounts(
  db: D1Database,
  merchantID: number,
  minAmount: number,
  maxAmount: number,
): Promise<number[]> {
  const { results } = await db
    .prepare(
      "SELECT amount FROM charge WHERE merchant_id = ? AND status = 'pending' AND amount >= ? AND amount <= ?",
    )
    .bind(merchantID, minAmount, maxAmount)
    .all<{ amount: number }>();
  return (results ?? []).map((r) => Number(r.amount));
}

export type InsertChargeResult = { ok: true; id: number } | { ok: false; reason: 'cap' | 'collision' };

/**
 * Menyimpan tagihan dengan dua penjagaan yang ATOMIK di dalam satu statement:
 *
 *  1. Batas pending (total & per nominal dasar) diperiksa di klausa WHERE dengan literal
 *     `status = 'pending'` agar SQLite memakai covering partial index `charge_pending_base`.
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
         SELECT ?, ?, ?, ?, ?, 'pending', ?, ?
          WHERE (SELECT COUNT(*) FROM charge WHERE merchant_id = ? AND status = 'pending') < ?
            AND (SELECT COUNT(*) FROM charge WHERE merchant_id = ? AND base_amount = ? AND status = 'pending') < ?`,
      )
      .bind(
        c.merchant_id,
        c.base_amount,
        c.unique_code,
        c.amount,
        c.payload,
        c.created_at,
        c.expires_at,
        c.merchant_id,
        caps.total,
        c.merchant_id,
        c.base_amount,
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
 * Retensi bertahap memakai kursor PK (`id ASC`):
 * - Short-circuit 1 rows_read (0 write) bila baris tertua belum melewati batas retensi.
 * - Dibatasi `batchLimit` per eksekusi harian agar lonjakan backlog tidak menghabiskan
 *   kuota 100k rows_written D1 Free sekaligus.
 */
export async function prune(
  db: D1Database,
  now: number,
  chargeDays = 90,
  notificationDays = 30,
  batchLimit = 2000,
): Promise<{ charges: number; notifications: number }> {
  const chargeCut = now - chargeDays * 86_400_000;
  const noteCut = now - notificationDays * 86_400_000;

  let prunedCharges = 0;
  const oldestCharge = await db
    .prepare('SELECT id, created_at FROM charge ORDER BY id ASC LIMIT 1')
    .first<{ id: number; created_at: number }>();
  if (oldestCharge && Number(oldestCharge.created_at) < chargeCut) {
    const { results } = await db
      .prepare('SELECT id, created_at FROM charge ORDER BY id ASC LIMIT ?')
      .bind(batchLimit)
      .all<{ id: number; created_at: number }>();
    let maxId = 0;
    for (const row of results ?? []) {
      if (Number(row.created_at) < chargeCut) maxId = Number(row.id);
      else break;
    }
    if (maxId > 0) {
      const c = await db
        .prepare("DELETE FROM charge WHERE id <= ? AND status != 'pending' AND created_at < ?")
        .bind(maxId, chargeCut)
        .run();
      prunedCharges = Number(c.meta.changes ?? 0);
    }
  }

  let prunedNotes = 0;
  const oldestNote = await db
    .prepare('SELECT id, received_at FROM notification ORDER BY id ASC LIMIT 1')
    .first<{ id: number; received_at: number }>();
  if (oldestNote && Number(oldestNote.received_at) < noteCut) {
    const { results } = await db
      .prepare('SELECT id, received_at FROM notification ORDER BY id ASC LIMIT ?')
      .bind(batchLimit)
      .all<{ id: number; received_at: number }>();
    let maxId = 0;
    for (const row of results ?? []) {
      if (Number(row.received_at) < noteCut) maxId = Number(row.id);
      else break;
    }
    if (maxId > 0) {
      const n = await db
        .prepare('DELETE FROM notification WHERE id <= ? AND received_at < ?')
        .bind(maxId, noteCut)
        .run();
      prunedNotes = Number(n.meta.changes ?? 0);
    }
  }

  return { charges: prunedCharges, notifications: prunedNotes };
}

export async function charges(db: D1Database, limit: number, now = Date.now(), compact = false): Promise<Charge[]> {
  const cols = compact ? CHARGE_COMPACT_COLS : CHARGE_COLS;
  const { results } = await db
    .prepare(`SELECT ${cols} FROM charge ORDER BY id DESC LIMIT ?`)
    .bind(limit)
    .all<Charge>();
  return (results ?? []).map((c) => withEffectiveStatus(c, now));
}

export async function charge(db: D1Database, id: number, now = Date.now()): Promise<Charge | null> {
  const row = await db.prepare(`SELECT ${CHARGE_COLS} FROM charge WHERE id = ?`).bind(id).first<Charge>();
  return row ? withEffectiveStatus(row, now) : null;
}

/** ExpireDue menandai tagihan pending yang sudah lewat waktu. */
export async function expireDue(db: D1Database, now: number): Promise<number> {
  const res = await db
    .prepare("UPDATE charge SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?")
    .bind(now)
    .run();
  return Number(res.meta.changes ?? 0);
}

/**
 * MatchCharge mencari tagihan pending yang belum kedaluwarsa (`expires_at > now`) bernominal
 * PERSIS sama, paling lama menunggu (FIFO), lalu menandainya lunas secara atomik.
 *
 * Memakai literal `status = 'pending'` agar SQLite memakai covering partial index
 * (`charge_pending_match` untuk global, `charge_pending_amount_unique` untuk scoped) tanpa
 * TEMP B-TREE dan tanpa perlu menjalankan `expireDue` di setiap notifikasi.
 */
export async function matchCharge(
  db: D1Database,
  amount: number,
  now: number,
  merchantID: number | null = null,
): Promise<number | null> {
  const sql =
    merchantID === null
      ? `UPDATE charge SET status = 'paid', paid_at = ?
          WHERE id = (
            SELECT id FROM charge
            WHERE status = 'pending' AND amount = ? AND expires_at > ?
            ORDER BY created_at ASC, id ASC
            LIMIT 1
          )
            AND status = 'pending'
          RETURNING id`
      : `UPDATE charge SET status = 'paid', paid_at = ?
          WHERE id = (
            SELECT id FROM charge
            WHERE status = 'pending' AND merchant_id = ? AND amount = ? AND expires_at > ?
            LIMIT 1
          )
            AND status = 'pending'
          RETURNING id`;
  const bound = merchantID === null ? [now, amount, now] : [now, merchantID, amount, now];
  const { results } = await db
    .prepare(sql)
    .bind(...bound)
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
      `INSERT OR IGNORE INTO notification (package_name, title, text, posted_at, tx_id, amount, charge_id, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(n.package_name, n.title, n.text, n.posted_at, n.tx_id, n.amount, n.charge_id, n.received_at)
    .run();
}

export async function notifications(db: D1Database, limit: number): Promise<Notification[]> {
  const { results } = await db
    .prepare(
      `SELECT id, package_name, title, text, posted_at, tx_id, amount, charge_id, received_at
       FROM notification ORDER BY id DESC LIMIT ?`,
    )
    .bind(limit)
    .all<Notification>();
  return results ?? [];
}

/**
 * Rate limit pembuatan charge per merchant, fixed window 1 menit, 1 baris per merchant
 * (`WITHOUT ROWID`, 0 secondary index, 0 cleanup cron).
 *
 * Atomik dalam satu statement `INSERT ... ON CONFLICT DO UPDATE ... WHERE ... RETURNING`:
 * - 1 rows_read + 1 rows_written saat lolos (turun dari ~6 rows_written pada `rate_hit`)
 * - 0 rows_written saat ditolak (429)
 */
export async function allowCharge(
  db: D1Database,
  merchantID: number,
  now: number,
  limit: number,
  windowMs: number,
): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO rate_limit (merchant_id, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT(merchant_id) DO UPDATE SET
         count = CASE WHEN excluded.window_start - rate_limit.window_start >= ? THEN 1 ELSE rate_limit.count + 1 END,
         window_start = CASE WHEN excluded.window_start - rate_limit.window_start >= ? THEN excluded.window_start ELSE rate_limit.window_start END
       WHERE excluded.window_start - rate_limit.window_start >= ? OR rate_limit.count < ?
       RETURNING count`,
    )
    .bind(merchantID, now, windowMs, windowMs, windowMs, limit)
    .first<{ count: number }>();
  return row !== null;
}
