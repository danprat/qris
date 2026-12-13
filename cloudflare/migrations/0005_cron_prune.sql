-- Retensi: cron sekarang juga memangkas notifikasi lama, jadi heartbeat mencatatnya.
ALTER TABLE cron_run ADD COLUMN pruned_notifications INTEGER NOT NULL DEFAULT 0;
