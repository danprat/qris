// End-to-end test terhadap Worker yang berjalan (wrangler dev, D1 + R2 lokal).
// Dijalankan oleh test/e2e/run.sh yang menyiapkan database, migrasi, dan dev server.

import crypto from 'node:crypto';
import QRCode from 'qrcode';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
const SECRET = process.env.NOTIFICATION_SECRET || 'testsecret';
const ADMIN = process.env.ADMIN_TOKEN || 'testadmin';

const STATIC =
  '00020101021126650014COM.GO-JEK.WWW01189360091400000000000215000000000000000303UMI51440014ID.CO.QRIS.WWW0215ID10200000000000303UMI5204581253033605802ID5909TOKO DEMO6007JAKARTA61051234062070703A0163048748';

let pass = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
  }
}

const ADMIN_HEADERS = { 'x-admin-token': ADMIN };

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

/** Request ke endpoint admin (menyertakan x-admin-token). */
const admin = (path, init = {}) => req(path, { ...init, headers: { ...ADMIN_HEADERS, ...(init.headers || {}) } });

const postJSON = (path, obj, headers = {}) =>
  req(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(obj) });

const adminPostJSON = (path, obj, headers = {}) => postJSON(path, obj, { ...ADMIN_HEADERS, ...headers });

const sign = (body) => crypto.createHmac('sha256', SECRET).update(body).digest('hex');

const notify = (payload, { signed = true, merchantId = null } = {}) => {
  const body = JSON.stringify(payload);
  const headers = { 'content-type': 'application/json' };
  if (signed) headers['X-Signature'] = sign(body);
  const path = merchantId === null ? '/notification' : `/notification?merchant_id=${merchantId}`;
  return req(path, { method: 'POST', headers, body });
};

function crc16(s) {
  let crc = 0xffff;
  for (const ch of Buffer.from(s, 'binary')) {
    crc ^= ch << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function staticWithName(name) {
  const body = STATIC.slice(0, -4).replace('5909TOKO DEMO', `59${String(name.length).padStart(2, '0')}${name}`);
  return body + crc16(body);
}

const rupiah = (n) => n.toLocaleString('id-ID');

async function main() {
  console.log(`\n== e2e ${BASE} ==\n`);

  console.log('dasar');
  let r = await req('/health');
  check('GET /health = 200 {status:ok}', r.status === 200 && r.body.status === 'ok', r.body);

  r = await req('/');
  check('GET / memuat dashboard', r.status === 200 && String(r.body).includes('Buat payment'), r.status);
  check('dashboard memuat encoder QR lokal', String(r.body).includes('/qrcode.min.js'), r.status);
  check('dashboard punya blok QR hasil charge', String(r.body).includes('qrbox') && String(r.body).includes('QRCode.toString'), r.status);

  r = await req('/qrcode.min.js');
  check('GET /qrcode.min.js = 200 javascript', r.status === 200 && /javascript/.test(r.headers.get('content-type') || ''), { status: r.status, ct: r.headers.get('content-type') });
  check('encoder QR mengekspos toString', String(r.body).includes('toString'), r.status);

  r = await req('/docs');
  check('GET /docs = 200 html', r.status === 200 && String(r.body).includes('SwaggerUIBundle'), r.status);

  r = await req('/openapi.yaml');
  check('GET /openapi.yaml = 200 yaml', r.status === 200 && String(r.body).includes('openapi: 3.1.0'), r.status);

  r = await req('/gateways');
  check('GET /gateways memuat katalog DANA', r.status === 200 && r.body.some((g) => g.key === 'dana' && g.packages.includes('id.dana')), r.body);

  r = await req('/tidak-ada');
  check('rute tak dikenal = 404', r.status === 404, r.status);

  console.log('\npenjagaan ADMIN_TOKEN');
  for (const [label, path] of [
    ['GET /charges', '/charges?limit=5'],
    ['GET /notifications', '/notifications?limit=5'],
    ['GET /qris', '/qris'],
    ['GET /charges/{id}', '/charges/1'],
  ]) {
    r = await req(path);
    check(`${label} tanpa admin = 401`, r.status === 401 && /ADMIN_TOKEN/.test(r.body.error), r.body);
  }
  r = await req('/qris', { method: 'POST', headers: { 'content-type': 'image/png' }, body: Buffer.from('x') });
  check('POST /qris tanpa admin = 401', r.status === 401, r.status);
  r = await req('/decode', { method: 'POST', headers: { 'content-type': 'image/png' }, body: Buffer.from('x') });
  check('POST /decode tanpa admin = 401', r.status === 401, r.status);
  r = await postJSON('/parse', { patterns: ['([0-9]+)'], text: '123' });
  check('POST /parse dengan pola sendiri tanpa admin = 401', r.status === 401, r.status);
  r = await postJSON('/parse', { package_name: 'id.dana', text: 'Rp50.137 diterima' });
  check('POST /parse mode katalog tetap publik', r.status === 200 && r.body.amount === 50137, r.body);
  r = await admin('/charges?limit=5');
  check('GET /charges dengan admin = 200', r.status === 200 && Array.isArray(r.body.charges), r.status);

  console.log('\nqris library lewat HTTP');
  r = await postJSON('/validate', { payload: STATIC });
  check('POST /validate payload statis valid', r.status === 200 && r.body.valid === true && r.body.error === null, r.body);

  r = await postJSON('/validate', { payload: STATIC.replace('5909TOKO', '5909ROKO') });
  check('POST /validate CRC rusak ditolak', r.body.valid === false && r.body.error === 'QRIS tidak valid (checksum)', r.body);

  r = await postJSON('/merchant', { payload: STATIC });
  check('POST /merchant = TOKO DEMO', r.body.name === 'TOKO DEMO', r.body);

  r = await postJSON('/to-dynamic', { payload: STATIC, amount: 50137 });
  const dyn = r.body.payload;
  check('POST /to-dynamic menyisipkan tag 54', typeof dyn === 'string' && dyn.includes('540550137'), dyn);
  check('POST /to-dynamic mengubah tag 01 menjadi 12', dyn.includes('010212'));
  r = await postJSON('/to-dynamic', { payload: STATIC, amount: 0 });
  check('POST /to-dynamic nominal 0 = 400', r.status === 400 && r.body.error === 'nominal tidak valid', r.body);

  r = await postJSON('/parse', { patterns: ['menerima Rp ?([0-9.,]+)'], text: 'DANA: Anda menerima Rp 50.137 dari BUDI' }, ADMIN_HEADERS);
  check('POST /parse (pola sendiri, admin) mengekstrak nominal', r.body.amount === 50137, r.body);

  r = await postJSON('/parse', { patterns: ['menerima Rp ?([0-9.,]+)'], text: 'promo saja' }, ADMIN_HEADERS);
  check('POST /parse tanpa nominal = 400', r.status === 400 && r.body.error === 'nominal tidak ditemukan di notifikasi', r.body);

  r = await postJSON('/parse', { patterns: ['(' .repeat(1) + 'a'.repeat(300) + ')'], text: 'x' }, ADMIN_HEADERS);
  check('POST /parse menolak pola > 200 karakter', r.status === 400 && /200 karakter/.test(r.body.error), r.body);

  console.log('\nupload QRIS (decode gambar di Worker)');
  const png = await QRCode.toBuffer(STATIC, { type: 'png', margin: 2, width: 480 });
  r = await admin('/decode', { method: 'POST', headers: { 'content-type': 'image/png' }, body: png });
  check('POST /decode membaca payload dari PNG', r.body.payload === STATIC, r.body);

  const rgba = PNG.sync.read(png);
  const jpg = jpeg.encode({ data: rgba.data, width: rgba.width, height: rgba.height }, 92).data;
  r = await admin('/decode', { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: jpg });
  check('POST /decode membaca payload dari JPEG', r.body.payload === STATIC, r.body);

  r = await admin('/decode', { method: 'POST', headers: { 'content-type': 'image/png' }, body: Buffer.from('bukan gambar') });
  check('POST /decode gambar rusak = 400', r.status === 400 && r.body.error === 'QR tidak terbaca. Foto lebih jelas/lurus.', r.body);

  // Gambar besar harus ditolak SEBELUM decode, dengan pesan yang bisa ditindaklanjuti.
  const bigJpeg = jpeg.encode({ data: Buffer.alloc(1600 * 1600 * 4, 255), width: 1600, height: 1600 }, 70).data;
  r = await admin('/decode', { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: bigJpeg });
  check('JPEG 2,56 MP ditolak rapi (bukan 503)', r.status === 400 && /terlalu besar/.test(r.body.error), r.body);

  const bigPng = (() => {
    const p = new PNG({ width: 2400, height: 2400 });
    p.data.fill(255);
    return PNG.sync.write(p);
  })();
  r = await admin('/decode', { method: 'POST', headers: { 'content-type': 'image/png' }, body: bigPng });
  check('PNG 5,76 MP ditolak rapi', r.status === 400 && /terlalu besar/.test(r.body.error), r.body);

  r = await admin('/qris', { method: 'POST', headers: { 'content-type': 'image/png', 'x-qris-payload': STATIC }, body: Buffer.from('placeholder') });
  check('POST /qris dengan header x-qris-payload tidak perlu decode', r.status === 200 && r.body.payload === STATIC, r.body);

  // Merchant baru dibuat di sini: API key hanya dikembalikan sekali.
  const apiKey = r.body.api_key;
  const merchantId = r.body.id;
  check('POST /qris menyimpan merchant + API key', r.status === 200 && /^qris_[0-9a-f]{64}$/.test(apiKey || ''), r.body);
  check('POST /qris mengisi nama merchant', r.body.name === 'TOKO DEMO', r.body.name);

  r = await admin('/qris', { method: 'POST', headers: { 'content-type': 'image/png', 'x-qris-payload': STATIC.replace('5909TOKO', '5909ROKO') }, body: Buffer.from('placeholder') });
  check('POST /qris menolak payload CRC rusak', r.status === 400 && r.body.error === 'QRIS tidak valid (checksum)', r.body);

  // Unggah ulang dengan gambar asli: key dipertahankan, gambar diganti.
  r = await admin('/qris', { method: 'POST', headers: { 'content-type': 'image/png' }, body: png });
  const imageFile = r.body.image_file;
  check('POST /qris ulang memakai baris merchant yang sama', r.body.id === merchantId && r.body.key_created === false, { id: r.body.id, created: r.body.key_created });
  check('POST /qris ulang TIDAK mengembalikan API key baru', r.body.api_key === null, r.body.api_key);
  r = await req(`/qris-images/${imageFile}`);
  check('GET /qris-images/<file> menyajikan gambar dari R2', r.status === 200 && r.headers.get('content-type')?.startsWith('image/png'), r.status);

  r = await req('/qris-images/tidak-ada.png');
  check('GET /qris-images/<asing> = 404', r.status === 404, r.status);

  r = await admin('/qris');
  check('GET /qris mendaftar merchant', r.body.merchants.length === 1 && r.body.merchants[0].id === merchantId, r.body);

  // --- rotasi key eksplisit ---
  r = await req(`/qris/${merchantId}/rotate-key`, { method: 'POST' });
  check('POST /qris/{id}/rotate-key tanpa admin = 401', r.status === 401, r.status);
  r = await admin('/qris/999999/rotate-key', { method: 'POST' });
  check('POST /qris/{id}/rotate-key merchant asing = 404', r.status === 404, r.body);
  r = await admin(`/qris/${merchantId}/rotate-key`, { method: 'POST' });
  const rotatedKey = r.body.api_key;
  check('POST /qris/{id}/rotate-key menghasilkan key baru', r.status === 200 && /^qris_[0-9a-f]{64}$/.test(rotatedKey || ''), r.body);
  r = await postJSON('/charges', { amount: 50000 }, { authorization: `Bearer ${apiKey}` });
  check('API key lama mati setelah rotasi', r.status === 401 && r.body.error === 'API key tidak valid', r.body);
  r = await postJSON('/charges', { amount: 50000 }, { authorization: `Bearer ${rotatedKey}` });
  check('API key hasil rotasi berlaku', r.status === 200 && r.body.status === 'pending', r.status);
  // Kembalikan ke key yang dipakai sisa test (key hasil rotasi).
  const apiKeyAktif = rotatedKey;

  console.log('\ncharge');
  r = await postJSON('/charges', { amount: 50000 });
  check('POST /charges tanpa API key = 401', r.status === 401 && r.body.error === 'Authorization Bearer API key wajib diisi', r.body);

  r = await postJSON('/charges', { amount: 50000 }, { authorization: 'Bearer qris_salah' });
  check('POST /charges API key salah = 401', r.status === 401 && r.body.error === 'API key tidak valid', r.body);

  r = await postJSON('/charges', { amount: 50000 }, { authorization: `Bearer ${apiKeyAktif}` });
  const charge = r.body;
  check('POST /charges membuat tagihan', r.status === 200 && charge.status === 'pending', r.body);
  check('nominal = base + kode unik', charge.amount === charge.base_amount + charge.unique_code, charge);
  check('kode unik dalam rentang 1..999', charge.unique_code >= 1 && charge.unique_code <= 999, charge.unique_code);
  const tag54 = `54${String(String(charge.amount).length).padStart(2, '0')}${charge.amount}`;
  check('payload tagihan = QRIS dinamis bernominal final', charge.payload.includes(tag54), { tag54 });
  check('expires_at = created_at + 900s', charge.expires_at - charge.created_at === 900_000, charge);

  r = await admin(`/charges/${charge.id}`);
  check('GET /charges/{id} = pending', r.body.status === 'pending', r.body);

  r = await admin('/charges/999999');
  check('GET /charges/{id} asing = 404', r.status === 404, r.status);

  r = await admin('/charges/bukan-angka');
  check('GET /charges/{id} bukan angka = 400', r.status === 400, r.status);

  r = await admin('/charges?limit=10');
  check('GET /charges mendaftar tagihan', r.body.charges.length >= 1, r.body.charges?.length);

  console.log('\nbatas input charge');
  r = await postJSON('/charges', { amount: 1_000_000_000_001 }, { authorization: `Bearer ${apiKeyAktif}` });
  check('amount > Rp 1 triliun ditolak', r.status === 400 && /melebihi batas/.test(r.body.error), r.body);
  r = await postJSON('/charges', { amount: 1000, expires_in_seconds: 86_401 }, { authorization: `Bearer ${apiKeyAktif}` });
  check('TTL > 24 jam ditolak', r.status === 400 && /masa berlaku/.test(r.body.error), r.body);
  r = await postJSON('/charges', { amount: 1000, unique_max: 99_999 }, { authorization: `Bearer ${apiKeyAktif}` });
  check('rentang kode unik di luar batas ditolak', r.status === 400 && /kode unik/.test(r.body.error), r.body);

  console.log('\nnotifikasi + verifikasi pembayaran');
  const note = {
    package_name: 'id.dana',
    title: 'Pembayaran Masuk',
    text: `Rp${rupiah(charge.amount)} diterima DANA Bisnis.`,
    posted_at: Date.now(),
  };

  r = await notify(note, { signed: false });
  check('POST /notification tanpa tanda tangan = 401', r.status === 401 && r.body.error === 'tanda tangan tidak cocok', r.body);

  const body = JSON.stringify(note);
  r = await req('/notification', { method: 'POST', headers: { 'content-type': 'application/json', 'X-Signature': 'deadbeef' }, body });
  check('POST /notification tanda tangan salah = 401', r.status === 401, r.status);

  r = await notify(note);
  check('POST /notification HMAC sah = 200', r.status === 200, r.body);
  check('notifikasi cocok ke tagihan yang benar', r.body.matched === true && r.body.verified === true && r.body.charge_id === charge.id, r.body);
  check('nominal notifikasi = nominal tagihan', r.body.amount === charge.amount, r.body.amount);
  check('gateway dilaporkan di respons', r.body.gateway?.key === 'dana', r.body.gateway);

  r = await admin(`/charges/${charge.id}`);
  check('tagihan menjadi paid', r.body.status === 'paid' && r.body.paid_at > 0, r.body);
  check('GET /charges/{id} paid memakai Cache-Control immutable', /immutable/.test(r.headers.get('cache-control') || ''), r.headers.get('cache-control'));

  r = await admin('/charges?limit=5&compact=1');
  check('GET /charges?compact=1 tidak mengirim kolom payload', r.status === 200 && r.body.charges.length > 0 && r.body.charges[0].payload === undefined, r.body.charges?.[0]);

  r = await notify(note);
  check('kiriman ulang notifikasi tetap 200', r.status === 200, r.status);
  r = await admin('/notifications?limit=50');
  const sameNote = r.body.notifications.filter((n) => n.text === note.text);
  check('notifikasi duplikat tidak disimpan dua kali', sameNote.length === 1, sameNote.length);

  r = await notify({ package_name: 'id.dana', title: 'Promo', text: 'Diskon 50% hari ini, buruan!', posted_at: Date.now() });
  check('notifikasi promo dijawab 200 matched:false', r.status === 200 && r.body.matched === false && r.body.amount === null, r.body);
  r = await admin('/notifications?limit=50');
  const promoSaved = r.body.notifications.filter((n) => n.text === 'Diskon 50% hari ini, buruan!');
  check('notifikasi promo tidak ditulis ke D1 secara default', promoSaved.length === 0, promoSaved.length);

  console.log('\npenjagaan notifikasi (integritas pembayaran)');
  // Package di luar katalog tidak boleh melunasi tagihan, walau nominalnya persis sama.
  r = await postJSON('/charges', { amount: 31000 }, { authorization: `Bearer ${apiKeyAktif}` });
  const foreignTarget = r.body;
  r = await notify({
    package_name: 'com.contoh.asing',
    title: 'Pembayaran',
    text: `Rp${rupiah(foreignTarget.amount)} berhasil`,
    posted_at: Date.now(),
  });
  check('package di luar katalog tidak dicocokkan', r.status === 200 && r.body.verified === false && r.body.reason === 'gateway tidak ada di katalog', r.body);
  r = await admin(`/charges/${foreignTarget.id}`);
  check('tagihan tidak ikut lunas oleh package asing', r.body.status === 'pending', r.body.status);

  // Notifikasi basi (antrean outbox lama) juga tidak boleh melunasi tagihan baru.
  r = await notify({
    package_name: 'id.dana',
    title: 'Pembayaran Masuk',
    text: `Rp${rupiah(foreignTarget.amount)} diterima DANA Bisnis.`,
    posted_at: Date.now() - 30 * 24 * 3600 * 1000,
  });
  check('posted_at 30 hari lalu tidak dicocokkan', r.status === 200 && r.body.verified === false && /posted_at/.test(r.body.reason), r.body);
  r = await admin(`/charges/${foreignTarget.id}`);
  check('tagihan tetap pending setelah notifikasi basi', r.body.status === 'pending', r.body.status);

  r = await notify({
    package_name: 'id.dana',
    title: 'Pembayaran Masuk',
    text: `Rp${rupiah(foreignTarget.amount)} diterima DANA Bisnis.`,
    posted_at: Date.now() + 60 * 60 * 1000,
  });
  check('posted_at 1 jam ke depan tidak dicocokkan', r.body.verified === false, r.body);

  console.log('\nvalidasi posted_at (anti-bypass)');
  r = await notify({
    package_name: 'id.dana',
    title: 'Pembayaran Masuk',
    text: `Rp${rupiah(foreignTarget.amount)} diterima DANA Bisnis.`,
  });
  check('posted_at hilang tidak dicocokkan', r.body.verified === false && /posted_at tidak valid/.test(r.body.reason), r.body);
  r = await admin(`/charges/${foreignTarget.id}`);
  check('tagihan tetap pending saat posted_at hilang', r.body.status === 'pending', r.body.status);

  r = await notify({
    package_name: 'id.dana',
    title: 'Pembayaran Masuk',
    text: `Rp${rupiah(foreignTarget.amount)} diterima DANA Bisnis.`,
    posted_at: 'kemarin',
  });
  check('posted_at bukan angka tidak dicocokkan', r.body.verified === false && /posted_at tidak valid/.test(r.body.reason), r.body);

  // Angka dalam bentuk string tetap diterima (di-coerce), dan jendela waktunya tetap berlaku.
  r = await notify({
    package_name: 'id.dana',
    title: 'Pembayaran Masuk',
    text: `Rp${rupiah(foreignTarget.amount)} diterima DANA Bisnis.`,
    posted_at: String(Date.now()),
  });
  check('posted_at sebagai string angka valid tetap dicocokkan', r.body.verified === true && r.body.charge_id === foreignTarget.id, r.body);

  console.log('\nkedaluwarsa');
  r = await postJSON('/charges', { amount: 70000, expires_in_seconds: 1 }, { authorization: `Bearer ${apiKeyAktif}` });
  const shortLived = r.body;
  check('tagihan ber-TTL 1 detik dibuat', r.status === 200 && shortLived.expires_at - shortLived.created_at === 1000, shortLived);
  await new Promise((res) => setTimeout(res, 1500));
  r = await notify({
    package_name: 'id.dana',
    title: 'Pembayaran Masuk',
    text: `Rp${rupiah(shortLived.amount)} diterima DANA Bisnis.`,
    posted_at: Date.now(),
  });
  check('pembayaran telat tidak melunasi tagihan kedaluwarsa', r.body.verified === false && r.body.charge_id === null, r.body);
  r = await admin(`/charges/${shortLived.id}`);
  check('tagihan kedaluwarsa berstatus expired', r.body.status === 'expired', r.body.status);

  console.log('\nrate limit (merchant terpisah)');
  const pngB = await QRCode.toBuffer(staticWithName('TOKO BRAVO'), { type: 'png', margin: 2, width: 480 });
  r = await admin('/qris', { method: 'POST', headers: { 'content-type': 'image/png' }, body: pngB });
  const apiKeyB = r.body.api_key;
  check('merchant kedua dibuat', r.status === 200 && r.body.name === 'TOKO BRAVO', r.body);
  let limited = null;
  let created = 0;
  for (let i = 0; i < 12; i++) {
    const resp = await postJSON('/charges', { amount: 100000 + i * 10 }, { authorization: `Bearer ${apiKeyB}` });
    if (resp.status === 429) {
      limited = resp;
      break;
    }
    created++;
  }
  check('pembuatan charge dibatasi 10 per menit per API key', limited?.body.error === 'rate limit pembuatan charge tercapai' && created === 10, { created, limited: limited?.body });

  console.log('\nbatas pending & anti-nominal-kembar (paralel)');
  const pngC = await QRCode.toBuffer(staticWithName('TOKO CHARLIE'), { type: 'png', margin: 2, width: 480 });
  r = await admin('/qris', { method: 'POST', headers: { 'content-type': 'image/png' }, body: pngC });
  const apiKeyC = r.body.api_key;
  check('merchant ketiga dibuat', r.status === 200 && r.body.name === 'TOKO CHARLIE', r.body);

  // 8 request paralel dengan nominal dasar sama: batas 5 harus tetap dipegang dan tidak boleh
  // ada dua tagihan pending bernominal identik (dulu 8 lolos dengan hitungan yang sama).
  const burst = await Promise.all(
    Array.from({ length: 8 }, () => postJSON('/charges', { amount: 42000 }, { authorization: `Bearer ${apiKeyC}` })),
  );
  const made = burst.filter((x) => x.status === 200).map((x) => x.body);
  const capped = burst.filter((x) => x.status === 429);
  const finalAmounts = made.map((c) => c.amount);
  check('batas 5 pending per nominal tetap dipegang saat paralel', made.length === 5 && capped.length === 3, { dibuat: made.length, ditolak: capped.length });
  check('tidak ada nominal pending kembar', new Set(finalAmounts).size === finalAmounts.length, finalAmounts);

  console.log('\nscope merchant (anti salah-lunas antar merchant)');
  const pngD = await QRCode.toBuffer(staticWithName('TOKO DELTA'), { type: 'png', margin: 2, width: 480 });
  r = await admin('/qris', { method: 'POST', headers: { 'content-type': 'image/png' }, body: pngD });
  const merchantD = r.body.id;
  const apiKeyD = r.body.api_key;
  check('merchant keempat dibuat', r.status === 200 && r.body.name === 'TOKO DELTA', r.body);

  // Nominal identik di dua merchant: kode unik dikunci supaya pasti kembar.
  r = await postJSON('/charges', { amount: 55000, unique_min: 555, unique_max: 555 }, { authorization: `Bearer ${apiKeyC}` });
  const chargeC = r.body;
  r = await postJSON('/charges', { amount: 55000, unique_min: 555, unique_max: 555 }, { authorization: `Bearer ${apiKeyD}` });
  const chargeD = r.body;
  check('dua merchant punya charge bernominal identik', chargeC.amount === chargeD.amount && chargeC.status === 'pending' && chargeD.status === 'pending', { c: chargeC.amount, d: chargeD.amount });

  // Notifikasi hanya untuk merchant D. Tanpa scope, yang dilunasi selalu yang paling lama (C).
  r = await notify(
    { package_name: 'id.dana', title: 'Pembayaran Masuk', text: `Rp${rupiah(chargeD.amount)} diterima DANA Bisnis.`, posted_at: Date.now() },
    { merchantId: merchantD },
  );
  check('notifikasi ter-scope melaporkan scoped_merchant_id', r.body.scoped_merchant_id === merchantD, r.body);
  check('notifikasi ter-scope melunasi charge merchant yang benar', r.body.verified === true && r.body.charge_id === chargeD.id, r.body);
  r = await admin(`/charges/${chargeD.id}`);
  check('charge merchant D menjadi paid', r.body.status === 'paid', r.body.status);
  r = await admin(`/charges/${chargeC.id}`);
  check('charge merchant C tetap pending (tidak salah-lunas)', r.body.status === 'pending', r.body.status);

  r = await notify(
    { package_name: 'id.dana', title: 'Pembayaran Masuk', text: `Rp${rupiah(chargeC.amount)} diterima DANA Bisnis.`, posted_at: Date.now() },
  );
  check('tanpa scope, notifikasi tetap mencocokkan (perilaku lama)', r.body.verified === true && r.body.charge_id === chargeC.id, r.body);

  r = await notify(
    { package_name: 'id.dana', title: 'x', text: 'Rp1 diterima', posted_at: Date.now() },
    { merchantId: 'abc' },
  );
  check('merchant_id tidak valid = 400', r.status === 400 && /merchant_id tidak valid/.test(r.body.error), r.body);

  console.log('\nlazy expiry (bebaskan slot tanpa tunggu cron)');
  r = await postJSON('/charges', { amount: 61000, unique_min: 777, unique_max: 777, expires_in_seconds: 1 }, { authorization: `Bearer ${apiKeyD}` });
  const lazyFirst = r.body;
  check('tagihan kode tetap (TTL 1s) dibuat', r.status === 200 && lazyFirst.amount === 61777, lazyFirst);
  await new Promise((res) => setTimeout(res, 1200));
  r = await postJSON('/charges', { amount: 61000, unique_min: 777, unique_max: 777 }, { authorization: `Bearer ${apiKeyD}` });
  check('slot kode unik kedaluwarsa otomatis dibebaskan secara lazy', r.status === 200 && r.body.amount === 61777 && r.body.id !== lazyFirst.id, r.body);

  console.log('\ncron');
  const cronRes = await fetch(`${BASE}/cdn-cgi/handler/scheduled`, { method: 'POST' }).catch((e) => ({ status: 0, err: e.message }));
  check('cron trigger dijalankan', cronRes.status === 200 || cronRes.status === 204, cronRes.status);

  console.log(`\n== ${pass} pemeriksaan lolos, ${failures.length} gagal ==`);
  if (failures.length) {
    console.log('gagal: ' + failures.join('; '));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('e2e error:', err);
  process.exit(1);
});
