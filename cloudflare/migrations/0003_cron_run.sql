-- Jejak eksekusi Cron Trigger. Satu baris saja (id = 1) yang diperbarui setiap menit,
-- supaya kita bisa memastikan cron benar-benar hidup di produksi:
--   npx wrangler d1 execute qris --remote --command "SELECT * FROM cron_run"
CREATE TABLE IF NOT EXISTS cron_run (
  id     INTEGER PRIMARY KEY CHECK (id = 1),
  ran_at INTEGER NOT NULL,
  expired INTEGER NOT NULL DEFAULT 0
);
