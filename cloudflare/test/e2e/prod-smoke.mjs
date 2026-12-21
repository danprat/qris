// Smoke test terhadap Worker yang SUDAH DEPLOY (produksi).
//
//   BASE_URL=https://<worker>.workers.dev \
//   NOTIFICATION_SECRET=<secret> ADMIN_TOKEN=<token> node test/e2e/prod-smoke.mjs
//
// Alur: merchant baru → unggah ulang (key harus tetap) → charge → rotasi key → notifikasi
// bertanda tangan (termasuk uji anti-bypass & scope merchant) → tagihan paid.
// Di akhir dicetak perintah pembersihan data uji.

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

const notify = (payload, { signed = true, merchantId = null } = {}) => {
  const body = JSON.stringify(payload);
  const headers = { 'content-type': 'application/json' };
  if (signed) headers['X-Signature'] = crypto.createHmac('sha256', SECRET).update(body).digest('hex');
  const path = merchantId === null ? '/notification' : `/notification?merchant_id=${merchantId}`;
  return req(path, { method: 'POST', headers, body });
};

const note = (amount, extra = {}) => ({
  package_name: 'id.dana',
  title: 'Pembayaran Masuk',
  text: `Rp${amount.toLocaleString('id-ID')} diterima DANA Bisnis.`,
  posted_at: Date.now(),
  ...extra,
});

const STARTED_AT = Date.now();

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
  check('GET /openapi.yaml memuat rotate-key', r.status === 200 && String(r.body).includes('rotate-key'), r.status);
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

  console.log('\nmerchant + API key');
  r = await admin('/qris', { method: 'POST', headers: { 'content-type': 'image/png' }, body: png });
  const merchantId = r.body.id;
  const apiKey = r.body.api_key;
  check('POST /qris (D1 + R2) memberi API key sekali', r.status === 200 && /^qris_[0-9a-f]{64}$/.test(apiKey || ''), r.body);
  const imageFile = r.body.image_file;

  r = await req(`/qris-images/${imageFile}`);
  check('GET /qris-images (R2)', r.status === 200 && r.headers.get('content-type')?.startsWith('image/png'), r.status);

  r = await admin('/qris', { method: 'POST', headers: { 'content-type': 'image/png' }, body: png });
  check('unggah ulang TIDAK merotasi key', r.status === 200 && r.body.id === merchantId && r.body.api_key === null && r.body.key_created === false, r.body);

  r = await postJSON('/charges', { amount: 50000 }, { authorization: `Bearer ${apiKey}` });
  check('API key lama tetap berlaku setelah unggah ulang', r.status === 200 && r.body.status === 'pending', r.body);

  r = await req(`/qris/${merchantId}/rotate-key`, { method: 'POST' });
  check('rotate-key tanpa admin = 401', r.status === 401, r.status);
  r = await admin('/qris/999999/rotate-key', { method: 'POST' });
  check('rotate-key merchant asing = 404', r.status === 404, r.body);
  r = await admin(`/qris/${merchantId}/rotate-key`, { method: 'POST' });
  const rotatedKey = r.body.api_key;
  check('rotate-key menghasilkan key baru', r.status === 200 && /^qris_[0-9a-f]{64}$/.test(rotatedKey || ''), r.body);
  r = await postJSON('/charges', { amount: 51000 }, { authorization: `Bearer ${apiKey}` });
  check('key lama mati setelah rotasi', r.status === 401, r.body);

  r = await postJSON('/charges', { amount: 51000 }, { authorization: `Bearer ${rotatedKey}` });
  const charge = r.body;
  check('key baru berlaku', r.status === 200 && charge.status === 'pending', r.body);

  console.log('\nbatas input');
  r = await postJSON('/charges', { amount: 1_000_000_000_001 }, { authorization: `Bearer ${rotatedKey}` });
  check('amount > Rp 1 triliun ditolak', r.status === 400, r.body);
  r = await postJSON('/charges', { amount: 1000, expires_in_seconds: 86_401 }, { authorization: `Bearer ${rotatedKey}` });
  check('TTL > 24 jam ditolak', r.status === 400, r.body);

  console.log('\nnotifikasi: penjagaan + scope');
  r = await notify(note(charge.amount), { signed: false });
  check('tanpa tanda tangan = 401', r.status === 401, r.status);

  r = await notify({ package_name: 'com.contoh.asing', title: 'x', text: `Rp${charge.amount.toLocaleString('id-ID')} berhasil`, posted_at: Date.now() });
  check('package di luar katalog tidak dicocokkan', r.body.verified === false && r.body.reason === 'gateway tidak ada di katalog', r.body);

  const missingPosted = note(charge.amount);
  delete missingPosted.posted_at;
  r = await notify(missingPosted);
  check('posted_at hilang tidak dicocokkan', r.body.verified === false && /posted_at tidak valid/.test(r.body.reason), r.body);

  r = await notify(note(charge.amount, { posted_at: Date.now() - 30 * 24 * 3600 * 1000 }));
  check('posted_at basi tidak dicocokkan', r.body.verified === false && /posted_at/.test(r.body.reason), r.body);

  r = await admin(`/charges/${charge.id}`);
  check('tagihan masih pending setelah 3 percobaan di atas', r.body.status === 'pending', r.body.status);

  r = await notify(note(charge.amount), { merchantId });
  check('notifikasi ter-scope melaporkan scoped_merchant_id', r.body.scoped_merchant_id === merchantId, r.body);
  check('POST /notification HMAC sah melunasi tagihan', r.status === 200 && r.body.verified === true && r.body.charge_id === charge.id, r.body);

  r = await admin(`/charges/${charge.id}`);
  check('tagihan jadi paid', r.body.status === 'paid', r.body.status);

  r = await admin('/notifications?limit=5');
  check('GET /notifications', r.status === 200 && Array.isArray(r.body.notifications), r.status);

  console.log(`\n== ${pass} lolos, ${failures.length} gagal ==`);
  console.log(`\nbersihkan data uji (jalankan dari cloudflare/):`);
  console.log(
    `  npx wrangler d1 execute qris --remote --command "DELETE FROM notification WHERE received_at >= ${STARTED_AT}; DELETE FROM charge WHERE merchant_id=${merchantId}; DELETE FROM merchant WHERE id=${merchantId}; DELETE FROM rate_limit WHERE merchant_id=${merchantId};"`,
  );
  console.log(`  npx wrangler r2 object delete "qris-images/${imageFile}" --remote`);

  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error('smoke error:', e);
  process.exit(1);
});
