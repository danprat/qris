-- Index hot queries and retention ranges.
CREATE INDEX IF NOT EXISTS merchant_api_key_hash ON merchant(api_key_hash);
CREATE INDEX IF NOT EXISTS charge_status_expires ON charge(status, expires_at);
CREATE INDEX IF NOT EXISTS charge_merchant_expires ON charge(merchant_id, status, expires_at);
CREATE INDEX IF NOT EXISTS charge_created_at ON charge(created_at DESC);
CREATE INDEX IF NOT EXISTS notification_posted_at ON notification(posted_at DESC);
-- Global cron cleanup cannot efficiently use (api_key, at).
CREATE INDEX IF NOT EXISTS rate_hit_at ON rate_hit(at);
