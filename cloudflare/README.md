# qris-cloudflare — hosting penuh di Cloudflare

Port lengkap `cmd/qris-server` (Go) ke **Cloudflare Workers**, dengan **D1** sebagai database
dan **R2** untuk gambar QRIS. Kontrak API, status code, dan pesan error dibuat identik, jadi
aplikasi Android (`android-notification-listener`) dan dashboard yang sudah ada langsung jalan.

| Komponen | Cloudflare | Padanan di server Go |
|---|---|---|
| HTTP API + dashboard | Worker (`src/index.ts`) | `net/http` mux |
| Database | D1 (`merchant`, `charge`, `notification`, `rate_limit`) | SQLite `qris.db` |
| Gambar QRIS | R2 bucket `QRIS_IMAGES` | folder `-qris-dir` |
| Expire pending & retensi | Cron Trigger (`*/15` & harian `0 20`) + proyeksi real-time | ticker `time.NewTicker(time.Minute)` |
| Decode QR dari gambar | `src/decode.ts` (jsQR + PNG/JPEG decoder) | `qrimage` (gozxing) |
| Rate limit charge | tabel `rate_limit` 1 baris/merchant di D1 (fixed window 1 menit) | map in-memory |
| Dashboard | `public/index.html` (Workers Assets) | `dashboard.html` |

## Keamanan: `ADMIN_TOKEN`

Worker ini hidup di internet terbuka, jadi endpoint yang menampilkan data pembeli atau memakan
CPU besar dijaga header `x-admin-token` (atau `Authorization: Bearer <ADMIN_TOKEN>`):

| Wajib `ADMIN_TOKEN` | Tetap publik |
|---|---|
| `GET /qris`, `POST /qris`, `POST /qris/{id}/rotate-key` | `GET /health`, `GET /gateways`, `GET /docs`, `GET /openapi.yaml` |
| `GET /charges`, `GET /charges/{id}` | `POST /to-dynamic`, `POST /validate`, `POST /merchant` |
| `GET /notifications` | `POST /notification` (dijaga HMAC `X-Signature`) |
| `POST /decode` | `POST /parse` mode katalog (`package_name`/`text`) |
| `POST /parse` mode `patterns` (regex dari klien) | |

```bash
npx wrangler secret put ADMIN_TOKEN
```

Bila `ADMIN_TOKEN` kosong, penjagaan mati — hanya untuk dev lokal.

## Endpoint (paritas 1:1)

`GET /` · `GET /health` · `GET /gateways` · `GET /docs` · `GET /openapi.yaml` ·
`POST /to-dynamic` · `POST /validate` · `POST /merchant` · `POST /decode` · `POST /parse` ·
`POST /qris` · `GET /qris` · `GET /qris-images/{file}` · `POST /charges` · `GET /charges` ·
`GET /charges/{id}` · `POST /notification` · `GET /notifications`

`POST /qris` menerima bytes gambar PNG/JPEG dan men-decode payload-nya di Worker, sama seperti
server Go. Untuk klien yang sudah punya payload teks (aplikasi Android), kirim header
`x-qris-payload: <payload>` agar decode gambar dilewati. Payload selalu divalidasi
(`ValidateStatic`: CRC, tag wajib, statis, IDR) sebelum disimpan.

## Dashboard

`GET /` menyajikan dashboard (`public/index.html`) dengan dua kolom kredensial:

- **Admin token** — membuka daftar tagihan/notifikasi dan tombol **Rotasi key**.
- **Merchant API key** — dipakai saat membuat charge.

Setelah charge dibuat, dashboard menampilkan **QR dinamis sebagai SVG** supaya langsung bisa
dipindai, plus payload teksnya. QR dirender di browser oleh `public/qrcode.min.js` (bundel dari
paket `qrcode`), bukan lewat layanan pihak ketiga — payload pembayaran tidak pernah dikirim ke
server lain. Bangun ulang bundel itu bila versi `qrcode` berubah:

```bash
npm run build:qr
```

Test `test/unit/dashboard-qr.test.ts` memastikan QR hasil bundel **benar-benar terbaca**: modul
dari SVG diekstrak, dirasterisasi, lalu di-decode kembali dengan jsQR dan hasilnya harus sama
dengan payload aslinya.

## Status deploy

| Item | Nilai |
|---|---|
| Worker | https://qris-cloudflare.dany-dto.workers.dev |
| Dashboard | https://qris-cloudflare.dany-dto.workers.dev/ |
| Swagger UI | https://qris-cloudflare.dany-dto.workers.dev/docs |
| D1 | `qris` (`e7fb9b2c-3074-4e96-be6b-efc2784b22f4`, region APAC) |
| R2 | `qris-images` |
| Cron | `*/15 * * * *` (expire pending) + `0 20 * * *` (retensi harian 03:00 WIB) |

## Prasyarat

```bash
npm install
npx wrangler login
```

## Setup resource (sekali)

```bash
npx wrangler d1 create qris
npx wrangler r2 bucket create qris-images
```

Salin `database_id` dari output D1 ke `wrangler.toml` (ganti `REPLACE_WITH_D1_DATABASE_ID`),
lalu terapkan migrasi:

```bash
npm run db:migrate:remote
```

Set secret HMAC untuk `/notification` (wajib untuk produksi):

```bash
npx wrangler secret put NOTIFICATION_SECRET
```

## Jalankan lokal

```bash
npm run db:migrate:local
npm run dev            # http://localhost:8787
```

Secret lokal bisa ditaruh di `.dev.vars`:

```
NOTIFICATION_SECRET=secret_rahasia_kamu
```

## Test

```bash
npm test          # unit: QRIS TLV/CRC, parser notifikasi, katalog, kode unik
npm run typecheck # tsc strict untuk src/
npm run test:e2e  # D1+R2 lokal: upload QR → charge → notifikasi HMAC → paid/expired/rate limit
```

`npm run test:e2e` memakai database lokal yang bersih, menjalankan `wrangler dev`, lalu
memeriksa 55 perilaku end-to-end (termasuk decode PNG/JPEG, cron, dan batas pending).

Smoke test terhadap Worker yang sudah live (butuh secret HMAC yang sama dengan produksi):

```bash
BASE_URL=https://qris-cloudflare.dany-dto.workers.dev \
NOTIFICATION_SECRET=$(grep -o '=.*' .dev.vars | cut -c2-) \
npm run test:smoke
```

Skrip ini membuat satu merchant + charge + notifikasi bertanda tangan, memastikan tagihan
berubah menjadi `paid`, lalu mencetak perintah SQL/R2 untuk membersihkan data uji.

## Deploy

```bash
npm run deploy
```

Verifikasi setelah deploy:

```bash
curl -s https://<worker>.workers.dev/health
curl -s https://<worker>.workers.dev/gateways
```

## Migrasi data dari server Go (opsional)

Kalau `qris-server` sudah berjalan dengan data nyata, ekspor `qris.db` ke D1 dan unggah
gambarnya ke R2:

```bash
node scripts/export-sqlite.mjs --db ../qris.db --out ../qris-export.sql
npx wrangler d1 execute qris --remote --file ../qris-export.sql
./scripts/upload-images.sh ../qris-images
```

## Batas & penjagaan

| Hal | Nilai |
|---|---|
| Nominal tagihan | 1 .. Rp 1.000.000.000.000 |
| Masa berlaku tagihan | 1 .. 86.400 detik (24 jam) |
| Rentang kode unik | 0 .. 9.999 |
| Body JSON | 1 MB (dihitung dalam byte) |
| Body gambar | 5 MB |
| Gambar PNG | maks 4 MP |
| Gambar JPEG | maks 1,5 MP — `jpeg-js` butuh ~82 MB RSS untuk 1,44 MP, sedangkan isolate Worker 128 MB |
| Jendela `posted_at` notifikasi | 10 menit ke belakang, 5 menit ke depan |
| Retensi | notifikasi 30 hari, tagihan non-pending 90 hari |

## API key merchant

- Dibuat **sekali** saat merchant baru diunggah (`POST /qris`); hanya hash SHA-256 yang disimpan,
  jadi nilainya tidak bisa dibaca ulang dari server.
- Dipakai klien hanya untuk `POST /charges` (`Authorization: Bearer qris_…`).
- **Unggah ulang QRIS yang sama tidak merotasi key** — hanya nama + gambar yang diperbarui.
- Rotasi eksplisit: `POST /qris/{id}/rotate-key` (butuh `ADMIN_TOKEN`). Key lama langsung mati,
  key baru ditampilkan sekali di respons. Tombol **Rotasi key** tersedia di dashboard.

Dua penjagaan integritas pembayaran yang wajib diketahui:

1. **Package di luar katalog tidak dicocokkan.** Dulu notifikasi dari paket apa pun diparse dengan
   gabungan pola semua gateway, sehingga aplikasi asing bisa melunasi tagihan yang nominalnya
   kebetulan sama. Sekarang `package_name` harus ada di `gateways.json`; kalau tidak, respons
   berisi `verified: false` + `reason: "gateway tidak ada di katalog"`.
2. **`posted_at` basi tidak dicocokkan.** Antrean outbox di HP bisa ter-flush berhari-hari kemudian
   (pernah terjadi: 8 notifikasi bertanggal bulan lalu masuk sekaligus). Tanpa jendela waktu,
   notifikasi lama bisa melunasi tagihan baru.

Keduanya tetap dijawab `200` supaya aplikasi tidak mengirim ulang selamanya; lihat field `reason`.

3. **`posted_at` wajib berupa epoch milidetik yang valid.** Field yang hilang atau bukan angka
   dijawab `200` dengan `reason: "posted_at tidak valid (harus epoch milidetik)"` dan **tidak**
   dicocokkan. Dulu field yang hilang diam-diam diganti `now`, sehingga jendela 10 menit di atas
   tidak pernah berlaku — notifikasi basi tetap bisa melunasi tagihan.

4. **`tx_id` adalah kunci idempoten (migrasi 0008).** ID transaksi merchant (`INV-GR-...`) diambil
   dari field `tx_id` bila klien mengirimnya, atau diekstrak dari teks notifikasi bila tidak.
   Unique index parsial `notification_tx_id_unique(package_name, tx_id)` membuat pengiriman ulang
   transaksi yang sama **tidak** menambah baris — termasuk saat `posted_at`-nya berbeda karena
   notifikasi di-sweep ulang setelah listener rebind. Notifikasi lama tanpa ID tetap dijamin oleh
   index lama `notification_dedup(package_name, text, posted_at)`.

   Nominal unik **tidak** bisa menggantikan `tx_id`: dua transaksi berbeda bisa bernominal sama
   (kode unik kebetulan sama pada hari berbeda), dan nominal unik hanya tersedia untuk tagihan yang
   memang dibuat lewat `POST /charges`.

### Scope merchant (bila lebih dari satu merchant)

Notifikasi pembayaran tidak membawa identitas merchant, jadi default-nya pencocokan bersifat
global (FIFO): tagihan pending **tertua** dengan nominal sama yang dilunasi. Itu bisa salah bila
ada lebih dari satu merchant. Batasi dengan query param pada URL endpoint listener:

```
https://<worker>.workers.dev/notification?merchant_id=3
```

Respons memuat `scoped_merchant_id` supaya mudah diverifikasi. Tanpa parameter, perilaku lama
tetap berlaku (aman untuk deployment satu merchant).

## Catatan operasional

- `PENDING_TOTAL` (100), `PENDING_PER_AMOUNT` (5), dan `CHARGE_RATE` (10/menit) diatur di
  `[vars]` `wrangler.toml`.
- Cron Trigger `*/15 * * * *` menandai tagihan pending yang lewat waktu menjadi `expired`,
  dan cron harian `0 20 * * *` (03:00 WIB) menjalankan retensi bertahap. Status `expired`
  tetap akurat secara real-time di `GET /charges` dan `POST /notification` tanpa menunggu cron.
  Tabel `cron_run` hanya diperbarui saat ada tagihan yang di-expire atau pada cron harian
  (menghemat kuota write D1 saat idle):

  ```bash
  npx wrangler d1 execute qris --remote \
    --command "SELECT ran_at, expired, pruned_notifications, (strftime('%s','now')*1000 - ran_at)/1000 AS age_seconds FROM cron_run"
  ```

- Default `SAVE_UNMATCHED_NOTIFICATIONS` kosong/mati agar notifikasi promo atau paket asing
  tidak menghabiskan kuota `rows_written` D1. Set `SAVE_UNMATCHED_NOTIFICATIONS = "1"` sementara
  bila perlu melacak notifikasi non-nominal di dashboard.
- `NOTIFICATION_SECRET` kosong = tanda tangan `X-Signature` **tidak** diperiksa (sama seperti
  `-secret` kosong di server Go). Isi secret ini di produksi.
- Rate limit memakai D1 supaya konsisten antar-isolate (bukan per-isolate seperti server Go).
- Gambar QRIS disajikan dari R2 lewat `GET /qris-images/{file}`.
- `.dev.vars` berisi `NOTIFICATION_SECRET` produksi untuk dipakai smoke test lokal; berkas ini
  di-gitignore dan tidak ikut ter-commit.
