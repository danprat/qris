// Menyalin spec OpenAPI dari server Go ke aset Worker, lalu menyesuaikan:
//   1. blok `servers` agar Swagger UI memakai origin Worker itu sendiri;
//   2. security scheme `AdminToken` + penandaan endpoint yang dijaga ADMIN_TOKEN;
//   3. field `reason` pada respons /notification.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../../cmd/qris-server/openapi.yaml', import.meta.url));
const target = fileURLToPath(new URL('../public/openapi.yaml', import.meta.url));

const ADMIN_NOTE = `
    ### Endpoint yang butuh \`ADMIN_TOKEN\`

    Worker ini berjalan di internet terbuka, jadi endpoint yang menampilkan data pembeli atau
    memakan CPU besar dijaga header \`x-admin-token\` (atau \`Authorization: Bearer <ADMIN_TOKEN>\`):

    \`GET /qris\`, \`POST /qris\`, \`GET /charges\`, \`GET /charges/{id}\`, \`GET /notifications\`,
    \`POST /decode\`, dan \`POST /parse\` (mode \`patterns\`). Endpoint lain tetap publik.

    Bila \`ADMIN_TOKEN\` tidak diset, penjagaan mati — hanya untuk pengembangan lokal.`;

/** Operasi yang dijaga ADMIN_TOKEN, dikenali dari baris `summary:` uniknya. */
const PROTECTED_SUMMARIES = [
  '      summary: Unggah QRIS statis',
  '      summary: Daftar QRIS statis tersimpan',
  '      summary: Daftar tagihan',
  '      summary: Status satu tagihan',
  '      summary: Daftar notifikasi tersimpan',
  '      summary: Baca payload QR dari gambar',
];

const SECURITY_BLOCK = '\n      security:\n        - AdminToken: []';
const SECURITY_SCHEMES = `
  securitySchemes:
    AdminToken:
      type: apiKey
      in: header
      name: x-admin-token
      description: Isi dengan ADMIN_TOKEN Worker (secret). Berlaku juga lewat Authorization Bearer.
`;

let spec = readFileSync(source, 'utf8');
const before = spec;

spec = spec.replace(
  'servers:\n  - url: http://localhost:8080\n',
  'servers:\n  - url: /\n    description: Worker yang sama (hosting Cloudflare)\n  - url: http://localhost:8787\n    description: wrangler dev\n',
);

// 1. Catatan ADMIN_TOKEN di deskripsi utama.
spec = spec.replace(
  '    Sumber: https://github.com/saquone/qris\n',
  `    Sumber: https://github.com/saquone/qris\n${ADMIN_NOTE}\n`,
);

// 2. Tandai operasi yang dijaga.
let marked = 0;
for (const summary of PROTECTED_SUMMARIES) {
  const next = spec.replace(summary, summary + SECURITY_BLOCK);
  if (next !== spec) marked++;
  spec = next;
}

// 3. Field `reason` pada respons /notification.
spec = spec.replace(
  '                  verified:\n                    type: boolean\n                    description: Nominal cocok persis dengan tagihan pending, dan tagihan itu ditandai lunas',
  '                  verified:\n                    type: boolean\n                    description: Nominal cocok persis dengan tagihan pending, dan tagihan itu ditandai lunas\n                  reason:\n                    type: [string, "null"]\n                    description: |\n                      Alasan tidak dicocokkan: `gateway tidak ada di katalog`, `posted_at di luar jendela 10 menit`, atau `nominal tidak ditemukan di notifikasi`.',
);

// 4. securitySchemes di komponen.
spec = spec.replace('\ncomponents:\n  responses:', `\ncomponents:${SECURITY_SCHEMES}  responses:`);

if (spec === before) {
  console.warn('tidak ada bagian yang berubah — spec disalin apa adanya');
}
if (marked !== PROTECTED_SUMMARIES.length) {
  console.warn(`peringatan: hanya ${marked}/${PROTECTED_SUMMARIES.length} operasi yang berhasil ditandai`);
}

writeFileSync(target, spec);
console.log(`openapi.yaml disalin ke ${target} (${marked} operasi dijaga ADMIN_TOKEN)`);
