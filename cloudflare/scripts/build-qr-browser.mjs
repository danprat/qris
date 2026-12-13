// Membangun `public/qrcode.min.js` — encoder QR untuk dashboard.
//
// Dashboard perlu menampilkan QR dinamis tanpa memanggil layanan pihak ketiga (payload
// pembayaran tidak boleh dikirim ke server lain) dan tanpa canvas (SVG lebih tajam serta bisa
// diuji di Node). Bundel ini berasal dari paket `qrcode` yang sudah dipakai test.
//
//   npm run build:qr
//
// Hasilnya di-commit karena Worker menyajikan langsung folder `public/`.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('./qr-browser-entry.mjs', import.meta.url));
const outfile = fileURLToPath(new URL('../public/qrcode.min.js', import.meta.url));

const result = await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  minify: true,
  format: 'iife',
  globalName: 'QRCode',
  target: ['es2020'],
  legalComments: 'none',
  metafile: true,
});

const [output] = Object.values(result.metafile.outputs);
console.log(`public/qrcode.min.js dibuat: ${(output.bytes / 1024).toFixed(1)} KB`);
