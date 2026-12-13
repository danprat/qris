-- Rate limit pembuatan charge per API key (pengganti map in-memory di server Go).
CREATE TABLE IF NOT EXISTS rate_hit (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  api_key TEXT    NOT NULL,
  at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_hit_key ON rate_hit (api_key, at);
