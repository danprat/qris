// qris-cloudflare — port penuh qris-server (Go) ke Cloudflare Workers + D1 + R2.
//
// Kontrak API, status code, dan pesan error dijaga identik dengan cmd/qris-server
// supaya aplikasi Android yang sudah ada tidak perlu diubah.

import gateways from './gateways.json';
import { compilePatterns, findAmount, findTransactionId, parseAmount, pickUniqueCode } from './notif';
import { all, allPatterns, patternsForPackage } from './catalog';
import { decodeImage } from './decode';
import { extractMerchantName, toDynamic, validateStatic } from './qris';
import {
  allowCharge,
  authenticateMerchant,
  Charge,
  ChargeExpired,
  ChargePaid,
  charge as getCharge,
  charges as listCharges,
  expireDue,
  expireMerchantDue,
  hashAPIKey,
  insertCharge,
  matchCharge,
  merchantById,
  merchants as listMerchants,
  notifications as listNotifications,
  prune,
  rotateMerchantKey,
  saveMerchant,
  saveNotification,
  takenAmounts,
} from './store';

export interface Env {
  DB: D1Database;
  QRIS_IMAGES: R2Bucket;
  ASSETS: Fetcher;
  PENDING_TOTAL?: string;
  PENDING_PER_AMOUNT?: string;
  CHARGE_RATE?: string;
  NOTIFICATION_SECRET?: string;
  /** Wajib diisi di produksi: mengunci endpoint baca & endpoint mahal dari internet terbuka. */
  ADMIN_TOKEN?: string;
  /** Default "0" (hemat D1 write): hanya simpan notifikasi bernominal; set "1" untuk debug promo/gateway baru. */
  SAVE_UNMATCHED_NOTIFICATIONS?: string;
}

const MAX_JSON = 1 << 20; // 1 MB
const MAX_IMAGE = 5 << 20; // 5 MB
const RATE_WINDOW_MS = 60_000;

/** Batas input supaya tagihan tidak bisa dibuat dengan nominal/TTL absurd. */
const MAX_AMOUNT = 1_000_000_000_000; // Rp 1 triliun
const MAX_TTL_SECONDS = 86_400; // 24 jam
const MAX_UNIQUE_CODE = 9_999;

/** Jendela `posted_at` notifikasi: lebih tua = antrean basi, lebih baru = jam HP meleset. */
const MAX_NOTE_AGE_MS = 10 * 60_000;
const MAX_NOTE_FUTURE_MS = 5 * 60_000;

/** Batas input /parse (pola regex dari klien bisa memicu ReDoS). */
const MAX_PATTERNS = 20;
const MAX_PATTERN_LEN = 200;
const MAX_PARSE_TEXT = 2_000;

const json = (body: unknown, status = 200, extraHeaders?: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });

/**
 * Cache in-memory di isolate Worker khusus tagihan berstatus final (paid/expired).
 * Status final tidak pernah berubah lagi, sehingga polling ulang pada ID yang sama = 0 rows_read D1.
 */
const MAX_FINAL_CACHE = 500;
const finalChargeCache = new Map<number, Charge>();

function cacheFinalCharge(c: Charge): void {
  if (c.status !== ChargePaid && c.status !== ChargeExpired) return;
  if (finalChargeCache.size >= MAX_FINAL_CACHE) {
    const oldest = finalChargeCache.keys().next().value;
    if (oldest !== undefined) finalChargeCache.delete(oldest);
  }
  finalChargeCache.set(c.id, c);
}

const fail = (err: unknown, status = 400) =>
  json({ error: err instanceof Error ? err.message : String(err) }, status);

const notFound = () => new Response('Not found', { status: 404 });

const num = (v: string | undefined, def: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : def;
};

function limitParam(url: URL, def: number, max: number): number {
  const v = url.searchParams.get('limit');
  if (v) {
    const n = Number(v);
    if (Number.isInteger(n) && n > 0 && n <= max) return n;
  }
  return def;
}

async function readJSON<T>(r: Request): Promise<T> {
  const buf = new Uint8Array(await r.arrayBuffer());
  // Dihitung dalam byte, bukan karakter: body UTF-8 multibyte dulu lolos dari batas 1 MB.
  if (buf.byteLength > MAX_JSON) throw new Error('body terlalu besar');
  try {
    return JSON.parse(new TextDecoder().decode(buf)) as T;
  } catch {
    throw new Error('body JSON tidak valid');
  }
}

async function readImage(r: Request): Promise<Uint8Array> {
  const buf = new Uint8Array(await r.arrayBuffer());
  if (buf.byteLength > MAX_IMAGE) throw new Error('ukuran gambar maksimal 5 MB');
  if (buf.byteLength === 0) throw new Error('body gambar kosong');
  return buf;
}

function bearer(r: Request): string {
  const h = r.headers.get('Authorization') ?? '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}

function newAPIKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return 'qris_' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** HMAC-SHA256 hex atas body — sama dengan webhook.Sign / header X-Signature di server Go. */
async function hmacHex(secret: string, body: ArrayBuffer): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, body);
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Perbandingan constant-time sederhana (panjang sama, XOR menyeluruh). */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Endpoint admin: membaca data pembeli, menulis merchant, dan operasi mahal (decode/parse).
 *
 * Sebelumnya semua ini terbuka di internet: siapa pun bisa membaca seluruh tagihan + teks
 * notifikasi, membuat merchant baru beserta API key-nya, dan membakar CPU lewat /decode & /parse.
 * ADMIN_TOKEN kosong = penjagaan mati (hanya untuk dev lokal).
 */
function adminToken(r: Request): string {
  return r.headers.get('x-admin-token') ?? bearer(r);
}

function requireAdmin(r: Request, env: Env): Response | null {
  if (!env.ADMIN_TOKEN) return null;
  if (timingSafeEqual(adminToken(r), env.ADMIN_TOKEN)) return null;
  return json({ error: 'butuh ADMIN_TOKEN (header x-admin-token)' }, 401);
}

const IMAGE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg' };

async function uploadQRIS(r: Request, env: Env): Promise<Response> {
  const bytes = await readImage(r);

  // Aplikasi Android bisa mengirim payload langsung (header) supaya tidak perlu decode
  // gambar di Worker. Tanpa header, gambar di-decode persis seperti server Go.
  const headerPayload = (r.headers.get('x-qris-payload') ?? '').trim();
  const payload = headerPayload || (await decodeImage(bytes));
  validateStatic(payload);

  const name = extractMerchantName(payload);
  const ext = IMAGE_EXT[(r.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()] ?? 'png';
  const file = `qris-${Date.now()}.${ext}`;
  await env.QRIS_IMAGES.put(file, bytes, {
    httpMetadata: { contentType: r.headers.get('content-type') || 'image/png' },
  });

  // Key hanya dibuat untuk merchant BARU. Mengunggah ulang QRIS yang sama (mis. gambar lebih
  // jelas) tidak lagi merotasi key — dulu itu mematikan integrasi klien tanpa peringatan.
  // Rotasi key sekarang tindakan eksplisit: POST /qris/{id}/rotate-key.
  const apiKey = newAPIKey();
  const saved = await saveMerchant(env.DB, {
    name,
    payload,
    imageFile: file,
    apiKeyHash: await hashAPIKey(apiKey),
  });
  if (saved.previousImage && saved.previousImage !== file) {
    // Ganti gambar lama supaya R2 tidak menumpuk berkas yatim.
    await env.QRIS_IMAGES.delete(saved.previousImage).catch(() => {});
  }

  if (!saved.created) {
    return json({ id: saved.id, name, image_file: file, payload, api_key: null, key_created: false });
  }
  return json({ id: saved.id, name, image_file: file, payload, api_key: apiKey, key_created: true });
}

/** POST /qris/{id}/rotate-key — tindakan eksplisit untuk mengganti API key merchant. */
async function rotateKey(id: number, env: Env): Promise<Response> {
  const merchant = await merchantById(env.DB, id);
  if (!merchant) return json({ error: 'merchant tidak ditemukan' }, 404);
  const apiKey = newAPIKey();
  const ok = await rotateMerchantKey(env.DB, id, await hashAPIKey(apiKey));
  if (!ok) return json({ error: 'merchant tidak ditemukan' }, 404);
  return json({ id, name: merchant.name, api_key: apiKey, key_created: true });
}

async function createCharge(r: Request, env: Env): Promise<Response> {
  const key = bearer(r);
  if (!key) return json({ error: 'Authorization Bearer API key wajib diisi' }, 401);
  const merchant = await authenticateMerchant(env.DB, key);
  if (!merchant) return json({ error: 'API key tidak valid' }, 401);

  const body = await readJSON<{ amount?: number; unique_min?: number; unique_max?: number; expires_in_seconds?: number }>(r);
  const amount = Number(body.amount);
  if (!Number.isInteger(amount) || amount <= 0) throw new Error('nominal tidak valid');
  if (amount > MAX_AMOUNT) throw new Error('nominal melebihi batas Rp 1.000.000.000.000');

  const ttl = Number(body.expires_in_seconds ?? 900);
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TTL_SECONDS) {
    throw new Error(`masa berlaku harus 1..${MAX_TTL_SECONDS} detik`);
  }

  const min = Number(body.unique_min ?? 1);
  const max = Number(body.unique_max ?? 999);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < min || max > MAX_UNIQUE_CODE) {
    throw new Error(`rentang kode unik tidak valid (0..${MAX_UNIQUE_CODE})`);
  }

  const now = Date.now();
  const limit = num(env.CHARGE_RATE, 10);
  if (!(await allowCharge(env.DB, merchant.id, now, limit, RATE_WINDOW_MS))) {
    return json({ error: 'rate limit pembuatan charge tercapai' }, 429);
  }

  const caps = { total: num(env.PENDING_TOTAL, 100), perAmount: num(env.PENDING_PER_AMOUNT, 5) };
  const expiresAt = now + ttl * 1000;
  const minAmount = amount + min;
  const maxAmount = amount + max;
  let expiredCleaned = false;
  let taken = await takenAmounts(env.DB, merchant.id, minAmount, maxAmount);

  // Kode unik bisa "kalah balapan" dengan request lain yang menyimpan nominal sama. Unique
  // index parsial menolaknya, lalu kita pilih kode lain — bukan mengembalikan tagihan kembar.
  // `expireMerchantDue` hanya dipanggil lazy saat mentok cap/collision/exhausted (hemat 1 query pada 99% request).
  for (let attempt = 0; attempt < 10; attempt++) {
    let code: number;
    try {
      code = pickUniqueCode(amount, min, max, taken);
    } catch (err) {
      if (!expiredCleaned) {
        expiredCleaned = true;
        const swept = await expireMerchantDue(env.DB, merchant.id, now);
        if (swept > 0) {
          taken = await takenAmounts(env.DB, merchant.id, minAmount, maxAmount);
          continue;
        }
      }
      throw err;
    }
    const final = amount + code;
    const payload = toDynamic(merchant.payload, final);
    const result = await insertCharge(
      env.DB,
      {
        merchant_id: merchant.id,
        base_amount: amount,
        unique_code: code,
        amount: final,
        payload,
        created_at: now,
        expires_at: expiresAt,
      },
      caps,
    );
    if (result.ok) {
      return json({
        id: result.id,
        merchant_id: merchant.id,
        base_amount: amount,
        unique_code: code,
        amount: final,
        payload,
        status: 'pending',
        created_at: now,
        expires_at: expiresAt,
        paid_at: null,
      });
    }
    if (result.reason === 'cap') {
      if (!expiredCleaned) {
        expiredCleaned = true;
        const swept = await expireMerchantDue(env.DB, merchant.id, now);
        if (swept > 0) {
          taken = await takenAmounts(env.DB, merchant.id, minAmount, maxAmount);
          continue;
        }
      }
      return json({ error: 'batas pending payment tercapai' }, 429);
    }
    if (!expiredCleaned) {
      expiredCleaned = true;
      await expireMerchantDue(env.DB, merchant.id, now);
    }
    taken = await takenAmounts(env.DB, merchant.id, minAmount, maxAmount);
  }
  throw new Error('gagal memilih kode unik, coba lagi');
}

async function handleNotification(r: Request, env: Env): Promise<Response> {
  const raw = await r.arrayBuffer();
  if (raw.byteLength > MAX_JSON) return fail('body terlalu besar');

  if (env.NOTIFICATION_SECRET) {
    const provided = r.headers.get('X-Signature') ?? '';
    const expected = await hmacHex(env.NOTIFICATION_SECRET, raw);
    if (!timingSafeEqual(provided.toLowerCase(), expected)) {
      return json({ error: 'tanda tangan tidak cocok' }, 401);
    }
  }

  let req: {
    package_name?: string;
    title?: string;
    text?: string;
    posted_at?: number;
    tx_id?: string | null;
    merchant_id?: number;
  };
  try {
    req = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return fail('body JSON tidak valid');
  }

  const url = new URL(r.url);

  // Cakupan merchant: ?merchant_id=N (atau field merchant_id di body). Tanpa itu, pencocokan
  // bersifat global seperti sebelumnya — notifikasi tidak membawa identitas merchant, jadi dengan
  // lebih dari satu merchant bernominal sama, pembayaran bisa melunasi tagihan yang salah.
  const rawScope = url.searchParams.get('merchant_id') ?? req.merchant_id;
  let scopedMerchant: number | null = null;
  if (rawScope !== null && rawScope !== undefined && String(rawScope).trim() !== '') {
    const n = Number(rawScope);
    if (!Number.isInteger(n) || n <= 0) return json({ error: 'merchant_id tidak valid' }, 400);
    scopedMerchant = n;
  }

  const res: Record<string, unknown> = {
    package_name: req.package_name,
    posted_at: req.posted_at,
    tx_id: null,
    matched: false,
    amount: null,
    charge_id: null,
    verified: false,
    gateway: null,
    scoped_merchant_id: scopedMerchant,
    reason: null,
  };

  const now = Date.now();

  // `posted_at` WAJIB berupa angka yang bisa dibaca. Dulu field yang hilang atau bertipe string
  // diam-diam diganti `now`, sehingga jendela 10 menit di bawah tak pernah berlaku dan notifikasi
  // basi (antrean outbox berhari-hari) tetap bisa melunasi tagihan.
  const postedAt = Number(req.posted_at);
  const postedValid =
    req.posted_at !== undefined && req.posted_at !== null && Number.isFinite(postedAt) && postedAt > 0;

  let amount: number | null = null;
  let chargeID: number | null = null;
  const bodyText = `${req.title ?? ''} ${req.text ?? ''}`;
  const txID = typeof req.tx_id === 'string' && req.tx_id.trim() ? req.tx_id.trim().toUpperCase() : findTransactionId(req.package_name ?? '', bodyText);
  res.tx_id = txID;

  // Pola yang dipakai adalah pola gateway pemilik `package_name`, bukan gabungan semuanya.
  // Kalau tidak, notifikasi Mitra Bukalapak bisa "terbaca" oleh pola longgar gateway lain —
  // nominal dari teks promo ikut lolos — dan memperketat satu gateway ikut mengubah gateway lain.
  const own = patternsForPackage(req.package_name ?? '');
  if (own) res.gateway = { key: own.gateway.key, label: own.gateway.label };

  // Package di luar katalog TIDAK dicocokkan sama sekali. Dulu ia jatuh ke gabungan pola semua
  // gateway, sehingga notifikasi dari aplikasi mana pun (termasuk paket asing/palsu) bisa
  // melunasi tagihan pending yang nominalnya kebetulan sama.
  if (!own) {
    res.reason = 'gateway tidak ada di katalog';
  } else if (!postedValid) {
    res.reason = 'posted_at tidak valid (harus epoch milidetik)';
  } else if (postedAt < now - MAX_NOTE_AGE_MS || postedAt > now + MAX_NOTE_FUTURE_MS) {
    // Antrean lama di HP (outbox Room) bisa ter-flush berhari-hari kemudian. Tanpa jendela waktu,
    // notifikasi basi bisa melunasi tagihan yang baru dibuat — uang belum tentu masuk.
    res.reason = 'posted_at di luar jendela 10 menit';
  } else {
    // Nominal tak terbaca BUKAN error: notifikasi promo ikut terkirim dan harus dijawab 2xx,
    // kalau tidak aplikasi mengirim ulang selamanya.
    amount = findAmount(own.patterns, bodyText);
    if (amount === null) res.reason = 'nominal tidak ditemukan di notifikasi';
  }

  if (amount !== null) {
    res.matched = true;
    res.amount = amount;
    // `matchCharge` langsung memfilter `expires_at > now` pada covering partial index,
    // sehingga tidak perlu `expireDue` UPDATE di setiap notifikasi masuk.
    chargeID = await matchCharge(env.DB, amount, now, scopedMerchant);
    if (chargeID !== null) {
      res.charge_id = chargeID;
      res.verified = true;
      finalChargeCache.delete(chargeID);
    }
  }

  // Hemat kuota rows_written D1 Free: default hanya simpan notifikasi yang bernominal.
  // Set SAVE_UNMATCHED_NOTIFICATIONS="1" bila butuh melacak teks promo/gateway baru di dashboard.
  const saveAll = env.SAVE_UNMATCHED_NOTIFICATIONS === '1' || env.SAVE_UNMATCHED_NOTIFICATIONS === 'true';
  if (amount !== null || saveAll) {
    await saveNotification(env.DB, {
      package_name: req.package_name ?? '',
      title: req.title ?? '',
      text: req.text ?? '',
      // Pakai 0 (bukan `now`) saat invalid agar kiriman ulang tetap kena `notification_dedup`.
      posted_at: postedValid ? postedAt : 0,
      tx_id: txID,
      amount,
      charge_id: chargeID,
      received_at: now,
    });
  }

  return json(res);
}

const DOCS_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>qris-server API</title>
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5.32.12/swagger-ui.css"></head>
<body><div id="ui"></div>
<script src="https://unpkg.com/swagger-ui-dist@5.32.12/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url: "openapi.yaml", dom_id: "#ui"})</script>
</body></html>`;

export default {
  async fetch(r: Request, env: Env): Promise<Response> {
    const url = new URL(r.url);
    const p = url.pathname;
    const method = r.method;

    try {
      if (p === '/') return env.ASSETS.fetch(r);
      if (p === '/health') return json({ status: 'ok' });
      if (p === '/gateways') return json(gateways);
      if (p === '/openapi.yaml') return env.ASSETS.fetch(r);
      if (p === '/docs') return new Response(DOCS_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });

      if (p === '/to-dynamic' && method === 'POST') {
        const body = await readJSON<{ payload?: string; amount?: number }>(r);
        return json({ payload: toDynamic(String(body.payload ?? ''), Number(body.amount)) });
      }

      if (p === '/validate' && method === 'POST') {
        const body = await readJSON<{ payload?: string }>(r);
        try {
          validateStatic(String(body.payload ?? ''));
          return json({ valid: true, error: null });
        } catch (err) {
          return json({ valid: false, error: err instanceof Error ? err.message : String(err) });
        }
      }

      if (p === '/merchant' && method === 'POST') {
        const body = await readJSON<{ payload?: string }>(r);
        return json({ name: extractMerchantName(String(body.payload ?? '')) });
      }

      if (p === '/decode' && method === 'POST') {
        // Mahal (CPU + memori) dan tidak dipakai klien mana pun selain dashboard → wajib admin.
        const denied = requireAdmin(r, env);
        if (denied) return denied;
        return json({ payload: await decodeImage(await readImage(r)) });
      }

      if (p === '/parse' && method === 'POST') {
        const body = await readJSON<{ patterns?: string[]; text?: string; title?: string; package_name?: string }>(r);
        // Mode lama: pola eksplisit. Regex dari klien bisa memicu ReDoS (mis. `^(a+)+$` memakan
        // puluhan detik CPU dan di produksi berakhir Error 1102), jadi wajib admin + dibatasi.
        if (Array.isArray(body.patterns)) {
          const denied = requireAdmin(r, env);
          if (denied) return denied;
          if (body.patterns.length > MAX_PATTERNS) throw new Error(`maksimal ${MAX_PATTERNS} pola`);
          for (const pat of body.patterns) {
            if (typeof pat !== 'string' || pat.length > MAX_PATTERN_LEN) {
              throw new Error(`pola maksimal ${MAX_PATTERN_LEN} karakter`);
            }
          }
          const text = String(body.text ?? '').slice(0, MAX_PARSE_TEXT);
          return json({ amount: parseAmount(compilePatterns(body.patterns), text) });
        }
        // Mode diagnostik: pakai katalog yang sedang aktif. Tidak menulis apa pun ke D1.
        // Berguna untuk menebak pola gateway baru dari teks notifikasi asli, alih-alih menebak.
        const pkg = String(body.package_name ?? '').slice(0, 200);
        const text = `${body.title ?? ''} ${body.text ?? ''}`.trim().slice(0, MAX_PARSE_TEXT);
        const own = patternsForPackage(pkg);
        return json({
          package_name: pkg || null,
          gateway: own ? { key: own.gateway.key, label: own.gateway.label } : null,
          text,
          amount: own ? findAmount(own.patterns, text) : findAmount(allPatterns(), text),
          // Gateway mana saja yang akan cocok dengan teks ini — menunjukkan tabrakan antar-gateway.
          matches: all
            .map((g) => ({ key: g.key, label: g.label, amount: findAmount(compilePatterns(g.patterns), text) }))
            .filter((m) => m.amount !== null),
        });
      }

      // Endpoint baca di bawah ini menampilkan data pembeli (nominal, payload, teks notifikasi),
      // jadi wajib admin — dulu semuanya 200 tanpa kredensial di internet terbuka.
      if (p === '/qris' && method === 'POST') {
        const denied = requireAdmin(r, env);
        if (denied) return denied;
        return await uploadQRIS(r, env);
      }
      if (p === '/qris' && method === 'GET') {
        const denied = requireAdmin(r, env);
        if (denied) return denied;
        return json({ merchants: await listMerchants(env.DB) });
      }
      // Rotasi API key merchant — tindakan eksplisit, key lama langsung mati.
      if (p.startsWith('/qris/') && p.endsWith('/rotate-key') && method === 'POST') {
        const denied = requireAdmin(r, env);
        if (denied) return denied;
        const id = Number(p.slice('/qris/'.length, -'/rotate-key'.length));
        if (!Number.isInteger(id) || id <= 0) throw new Error('id merchant tidak valid');
        return await rotateKey(id, env);
      }

      if (p.startsWith('/qris-images/') && method === 'GET') {
        const file = decodeURIComponent(p.slice('/qris-images/'.length));
        if (!file || file.includes('/')) return notFound();
        const obj = await env.QRIS_IMAGES.get(file);
        if (!obj) return notFound();
        const headers = new Headers();
        obj.writeHttpMetadata(headers);
        headers.set('etag', obj.httpEtag);
        headers.set('cache-control', 'public, max-age=86400');
        return new Response(obj.body, { headers });
      }

      if (p === '/charges' && method === 'POST') return await createCharge(r, env);
      if (p === '/charges' && method === 'GET') {
        const denied = requireAdmin(r, env);
        if (denied) return denied;
        const compact = url.searchParams.get('compact') === '1';
        return json({ charges: await listCharges(env.DB, limitParam(url, 50, 500), Date.now(), compact) });
      }
      if (p.startsWith('/charges/') && method === 'GET') {
        const denied = requireAdmin(r, env);
        if (denied) return denied;
        const id = Number(p.slice('/charges/'.length));
        if (!Number.isInteger(id) || id <= 0) throw new Error('id tagihan tidak valid');
        const cached = finalChargeCache.get(id);
        if (cached) {
          return json(cached, 200, { 'cache-control': 'private, max-age=86400, immutable' });
        }
        const now = Date.now();
        const c = await getCharge(env.DB, id, now);
        if (!c) return json({ error: 'tagihan tidak ditemukan' }, 404);
        if (c.status === ChargePaid || c.status === ChargeExpired) {
          cacheFinalCharge(c);
          return json(c, 200, { 'cache-control': 'private, max-age=86400, immutable' });
        }
        const maxAge = Math.max(0, Math.min(2, Math.floor((c.expires_at - now) / 1000)));
        return json(c, 200, { 'cache-control': maxAge > 0 ? `private, max-age=${maxAge}` : 'no-store' });
      }

      if (p === '/notification' && method === 'POST') return await handleNotification(r, env);
      if (p === '/notifications' && method === 'GET') {
        const denied = requireAdmin(r, env);
        if (denied) return denied;
        return json({ notifications: await listNotifications(env.DB, limitParam(url, 50, 500)) });
      }

      // Aset statis (dashboard di /, openapi.yaml) — 404 dari ASSETS untuk berkas yang tidak ada.
      if (method === 'GET' || method === 'HEAD') return env.ASSETS.fetch(r);
      return notFound();
    } catch (err) {
      return fail(err);
    }
  },

  async scheduled(event: ScheduledController, env: Env): Promise<void> {
    const now = Date.now();
    if (event.cron === '0 20 * * *') {
      const expired = await expireDue(env.DB, now);
      const pruned = await prune(env.DB, now);
      await env.DB
        .prepare(
          `INSERT INTO cron_run (id, ran_at, expired, pruned_notifications) VALUES (1, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             ran_at = excluded.ran_at,
             expired = excluded.expired,
             pruned_notifications = excluded.pruned_notifications`,
        )
        .bind(now, expired, pruned.notifications)
        .run();
      return;
    }
    const expired = await expireDue(env.DB, now);
    // Hanya tulis heartbeat `cron_run` saat ada perubahan agar idle tidak membakar kuota write harian.
    if (expired > 0) {
      await env.DB
        .prepare(
          'INSERT INTO cron_run (id, ran_at, expired) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET ran_at = excluded.ran_at, expired = excluded.expired',
        )
        .bind(now, expired)
        .run();
    }
  },
};
