// Smoke test terhadap Worker yang SUDAH DEPLOY (produksi).
//
//   BASE_URL=https://<worker>.workers.dev \
//   NOTIFICATION_SECRET=<secret> ADMIN_TOKEN=<token> node test/e2e/prod-smoke.mjs
//
// Membuat satu merchant + beberapa charge + notifikasi bertanda tangan, memverifikasi
// pembayaran tercocokkan, memastikan penjagaan keamanan aktif, lalu mencetak perintah
// pembersihan data uji.

import crypto from 'node:crypto';
import QRCode from 'qrcode';
import jpeg from 'jpeg-js';

const BASE = process.env.BASE_URL;
const SECRET = process.env.NOTIFICATION_SECRET;
const ADMIN = process.env.ADMIN_TOKEN;
if (!BASE || !SECRET || !ADMIN) {
  console.error('BASE_URL, NOTIFICATION_SECRET, dan ADMIN_TOKEN wajib diisi');
  process.exit(1);
}

const STATIC =
  '00020101021126650014COM.GO-JEK.WWW01189360091400000000000215000000000000000303UMI51440014ID.CO.QRIS.WWW0215ID10200000000000303UMI5204581253033605802ID5909TOKO DEMO6007JAKARTA61051234062070703A0163048748';

let pass = 0;
const failures = [];
const check = (name, cond, detail) => {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
  }
};

async function req(path, init = {}) {
  const r = await fetch(BASE + path, init);
  const text = await r.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: r.status, body, headers: r.headers };
}

const A = { 'x-admin-token': ADMIN };
const admin = (p, init = {}) => req(p, { ...init, headers: { ...A, ...(init.headers || {}) } });
const postJSON = (p, obj, headers = {}) =>
  req(p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(obj) });
const adminPost = (p, obj, headers = {}) => postJSON(p, obj, { ...A, ...headers });

const notify = (payload, signed = true) => {
  const body = JSON.stringify(payload);
  const headers = { 'content-type': 'application/json' };
  if (signed) headers['X-Signature'] = crypto.createHmac('sha256', SECRET).update(body).digest('hex');
  return req('/notification', { method: 'POST', headers, body });
};

async function main() {
  console.log(`\n== prod smoke ${BASE} ==\n`);

  console.log('publik');
  let r = await req('/health');
  check('GET /health', r.status === 200 && r.body.status === 'ok', r.body);
  r = await req('/');
  check('GET / dashboard', r.status === 200 && String(r.body).includes('Buat payment'), r.status);
  r = await req('/docs');
  check('GET /docs Swagger UI', r.status === 200 && String(r.body).includes('SwaggerUIBundle'), r.status);
  r = await req('/openapi.yaml');
  check('GET /openapi.yaml', r.status === 200 && String(r.body).includes('AdminToken'), r.status);
  r = await req('/gateways');
  check('GET /gateways katalog', r.status === 200 && r.body.some((g) => g.key === 'dana'), r.status);
  r = await postJSON('/validate', { payload: STATIC });
  check('POST /validate', r.body.valid === true, r.body);
  r = await postJSON('/merchant', { payload: STATIC });
  check('POST /merchant', r.body.name === 'TOKO DEMO', r.body);

  console.log('\npenjagaan ADMIN_TOKEN (harus 401 tanpa token)');
  for (const [label, path] of [
    ['GET /charges', '/charges?limit=1'],
    ['GET /notifications', '/notifications?limit=1'],
    ['GET /qris', '/qris'],
    ['GET /charges/{id}', '/charges/1'],
  ]) {
    r = await req(path);
    check(`${label} tanpa admin = 401`, r.status === 401, r.status);
  }
  r = await postJSON('/parse', { patterns: ['^(a+)+$'], text: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaab' });
  check('POST /parse pola sendiri tanpa admin = 401 (ReDoS tertutup)', r.status === 401, r.status);
  r = await req('/decode', { method: 'POST', headers: { 'content-type': 'image/png' }, body: Buffer.from('x') });
  check('POST /decode tanpa admin = 401', r.status === 401, r.status);

  console.log('\nfungsional dengan admin');
  r = await admin('/charges?limit=1');
  check('GET /charges dengan admin = 200', r.status === 200, r.status);

  r = await adminPost('/parse', { package_name: 'id.dana', text: 'Rp50.137 diterima DANA Bisnis.' });
  check('POST /parse mode katalog', r.body.amount === 50137 && r.body.gateway?.key === 'dana', r.body);

  const png = await QRCode.toBuffer(STATIC, { type: 'png', margin: 2, width: 480 });
  r = await admin('/decode', { method: 'POST', headers: { 'content-type': 'image/png' }, body: png });
  check('POST /decode PNG', r.body.payload === STATIC, r.status);

  const big = jpeg.encode({ data: Buffer.alloc(1600 * 1600 * 4, 255), width: 1600, height: 1600 }, 70).data;
  r = await admin('/decode', { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: big });
  check('JPEG besar ditolak rapi, bukan Error 1102', r.status === 400 && /terlalu besar/.test(r.body.error), r.body);

  r = await admin('/qris', { method: 'POST', headers: { 'content-type': 'image/png' }, body: png });
  const merchantId = r.body.id;
  const apiKey = r.body.api_key;
  const imageFile = r.body.image_file;
  check('POST /qris (D1 + R2)', r.status === 200 && /^qris_[0-9a-f]{64}$/.test(apiKey || ''), r.body);

  r = await req(`/qris-images/${imageFile}`);
  check('GET /qris-images (R2)', r.status === 200 && r.headers.get('content-type')?.startsWith('image/png'), r.status);

  r = await postJSON('/charges', { amount: 50000 }, { authorization: `Bearer ${apiKey}` });
  const charge = r.body;
  check('POST /charges', r.status === 200 && charge.status === 'pending', r.body);

  r = await postJSON('/charges', { amount: 1_000_000_000_001 }, { authorization: `Bearer ${apiKey}` });
  check('amount > Rp 1 triliun ditolak', r.status === 400, r.body);
  r = await postJSON('/charges', { amount: 1000, expires_in_seconds: 86_401 }, { authorization: `Bearer ${apiKey}` });
  check('TTL > 24 jam ditolak', r.status === 400, r.body);

  r = await admin(`/charges/${charge.id}`);
  check('GET /charges/{id} pending', r.body.status === 'pending', r.body);

  console.log('\nnotifikasi');
  r = await notify({ package_name: 'id.dana', title: 'Pembayaran Masuk', text: `Rp${charge.amount.toLocaleString('id-ID')} diterima DANA Bisnis.`, posted_at: Date.now() }, false);
  check('POST /notification tanpa tanda tangan = 401', r.status === 401, r.status);

  r = await notify({ package_name: 'com.contoh.asing', title: 'x', text: `Rp${charge.amount.toLocaleString('id-ID')} berhasil`, posted_at: Date.now() });
  check('package di luar katalog tidak dicocokkan', r.body.verified === false && r.body.reason === 'gateway tidak ada di katalog', r.body);
  r = await notify({ package_name: 'id.dana', title: 'x', text: `Rp${charge.amount.toLocaleString('id-ID')} diterima DANA Bisnis.`, posted_at: Date.now() - 30 * 24 * 3600 * 1000 });
  check('posted_at basi tidak dicocokkan', r.body.verified === false && /posted_at/.test(r.body.reason), r.body);
  r = await admin(`/charges/${charge.id}`);
  check('tagihan masih pending setelah dua percobaan di atas', r.body.status === 'pending', r.body.status);

  r = await notify({ package_name: 'id.dana', title: 'Pembayaran Masuk', text: `Rp${charge.amount.toLocaleString('id-ID')} diterima DANA Bisnis.`, posted_at: Date.now() });
  check('POST /notification HMAC sah', r.status === 200 && r.body.verified === true && r.body.charge_id === charge.id, r.body);

  r = await admin(`/charges/${charge.id}`);
  check('tagihan jadi paid', r.body.status === 'paid', r.body.status);

  r = await admin('/notifications?limit=5');
  check('GET /notifications', r.status === 200 && Array.isArray(r.body.notifications), r.status);

  console.log(`\n== ${pass} lolos, ${failures.length} gagal ==`);
  console.log(`\nbersihkan data uji (jalankan dari cloudflare/):`);
  console.log(
    `  npx wrangler d1 execute qris --remote --command "DELETE FROM notification WHERE charge_id IN (SELECT id FROM charge WHERE merchant_id=${merchantId}); DELETE FROM charge WHERE merchant_id=${merchantId}; DELETE FROM merchant WHERE id=${merchantId}; DELETE FROM rate_hit;"`,
  );
  console.log(`  npx wrangler r2 object delete "qris-images/${imageFile}" --remote`);

  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error('smoke error:', e);
  process.exit(1);
});
