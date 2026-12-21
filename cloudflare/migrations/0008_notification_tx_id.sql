-- Stable merchant transaction identity for idempotent notification ingestion.
-- Existing rows remain valid with NULL; the legacy text/time dedup index is retained for them.
ALTER TABLE notification ADD COLUMN tx_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS notification_tx_id_unique
  ON notification(package_name, tx_id)
  WHERE tx_id IS NOT NULL AND tx_id <> '';
