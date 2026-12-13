CREATE TABLE IF NOT EXISTS merchant (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  payload TEXT NOT NULL UNIQUE,
  image_file TEXT NOT NULL,
  api_key_hash TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS charge (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merchant_id INTEGER NOT NULL,
  base_amount INTEGER NOT NULL,
  unique_code INTEGER NOT NULL,
  amount INTEGER NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  paid_at INTEGER
);
CREATE INDEX IF NOT EXISTS charge_match ON charge(status, amount);
CREATE INDEX IF NOT EXISTS charge_merchant_pending ON charge(merchant_id, status, base_amount);
CREATE TABLE IF NOT EXISTS notification (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  package_name TEXT NOT NULL,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  posted_at INTEGER NOT NULL,
  amount INTEGER,
  charge_id INTEGER,
  received_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS notification_dedup ON notification(package_name, text, posted_at);
