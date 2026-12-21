-- Optimasi D1 untuk Free Tier:
-- 1. Hapus secondary index penuh di `charge` (mayoritas baris adalah historis paid/expired
--    yang sebelumnya memicu 5-6x write amplification pada INSERT/UPDATE/DELETE).
DROP INDEX IF EXISTS charge_match;
DROP INDEX IF EXISTS charge_merchant_pending;
DROP INDEX IF EXISTS charge_status_expires;
DROP INDEX IF EXISTS charge_merchant_expires;
DROP INDEX IF EXISTS charge_created_at;

-- 2. Ganti dengan partial index kecil hanya untuk baris `status = 'pending'`.
--    `charge_pending_amount_unique(merchant_id, amount) WHERE status = 'pending'` (0004)
--    tetap dipertahankan untuk unique guard, takenAmounts (covering), & scoped matchCharge.
CREATE INDEX IF NOT EXISTS charge_pending_base
  ON charge (merchant_id, base_amount)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS charge_pending_match
  ON charge (amount, created_at, id, expires_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS charge_pending_expires
  ON charge (expires_at, merchant_id)
  WHERE status = 'pending';

-- 3. Hapus index `posted_at` di `notification` (list & prune memakai PK id).
DROP INDEX IF EXISTS notification_posted_at;

-- 4. Ganti `rate_hit` (multi-baris + 2 index + cleanup cron) dengan `rate_limit`
--    1 baris per merchant (`WITHOUT ROWID`, 0 secondary index, 0 cleanup cron).
DROP TABLE IF EXISTS rate_hit;
CREATE TABLE IF NOT EXISTS rate_limit (
  merchant_id  INTEGER PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL
) WITHOUT ROWID;
