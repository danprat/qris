// Ekspor data SQLite qris-server (Go) ke berkas SQL yang bisa diimpor D1.
//
//   node scripts/export-sqlite.mjs [--db ../qris.db] [--out ../qris-export.sql]
//
// Setelah itu:
//   npx wrangler d1 execute qris --remote --file ../qris-export.sql
//
// Gambar QRIS tidak ikut: unggah isi folder -qris-dir ke R2 dengan nama berkas yang sama
// (lihat scripts/upload-images.sh) supaya /qris-images/{file} tetap jalan.

import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const dbPath = arg('--db', fileURLToPath(new URL('../../qris.db', import.meta.url)));
const outPath = arg('--out', fileURLToPath(new URL('../../qris-export.sql', import.meta.url)));

if (!existsSync(dbPath)) {
  console.error(`database tidak ditemukan: ${dbPath}`);
  process.exit(1);
}

const db = new DatabaseSync(dbPath, { readOnly: true });
const q = (sql) => {
  try {
    return db.prepare(sql).all();
  } catch {
    return [];
  }
};

const esc = (v) => {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return String(v);
  return `'${String(v).replaceAll("'", "''")}'`;
};

// D1 menolak BEGIN/COMMIT di dalam berkas SQL (transaksi dikelola D1 sendiri).
const lines = ['PRAGMA defer_foreign_keys = ON;'];

const merchants = q('SELECT id, name, payload, image_file, api_key_hash, created_at FROM merchant ORDER BY id');
for (const m of merchants) {
  lines.push(
    `INSERT OR IGNORE INTO merchant (id, name, payload, image_file, api_key_hash, created_at) VALUES (` +
      [m.id, m.name, m.payload, m.image_file, m.api_key_hash, m.created_at].map(esc).join(', ') +
      ');',
  );
}

const charges = q(
  'SELECT id, merchant_id, base_amount, unique_code, amount, payload, status, created_at, expires_at, paid_at FROM charge ORDER BY id',
);
for (const c of charges) {
  lines.push(
    `INSERT OR IGNORE INTO charge (id, merchant_id, base_amount, unique_code, amount, payload, status, created_at, expires_at, paid_at) VALUES (` +
      [c.id, c.merchant_id, c.base_amount, c.unique_code, c.amount, c.payload, c.status, c.created_at, c.expires_at, c.paid_at]
        .map(esc)
        .join(', ') +
      ');',
  );
}

const notifications = q(
  'SELECT id, package_name, title, text, posted_at, amount, charge_id, received_at FROM notification ORDER BY id',
);
for (const n of notifications) {
  lines.push(
    `INSERT OR IGNORE INTO notification (id, package_name, title, text, posted_at, amount, charge_id, received_at) VALUES (` +
      [n.id, n.package_name, n.title, n.text, n.posted_at, n.amount, n.charge_id, n.received_at].map(esc).join(', ') +
      ');',
  );
}

writeFileSync(outPath, lines.join('\n') + '\n');

console.log(`diekspor: ${merchants.length} merchant, ${charges.length} charge, ${notifications.length} notifikasi`);
console.log(`berkas  : ${outPath}`);
