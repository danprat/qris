#!/usr/bin/env bash
# Menjalankan e2e penuh: database lokal bersih, migrasi, wrangler dev, lalu assertions.
# Pemakaian: npm run test:e2e
set -euo pipefail

cd "$(dirname "$0")/../.."

PORT="${PORT:-8788}"
export BASE_URL="http://127.0.0.1:${PORT}"
export NOTIFICATION_SECRET="${NOTIFICATION_SECRET:-testsecret}"
export ADMIN_TOKEN="${ADMIN_TOKEN:-testadmin}"
export WRANGLER_HIDE_BANNER=true
export CI=1

cleanup() {
  if [[ -n "${DEV_PID:-}" ]]; then
    kill "${DEV_PID}" 2>/dev/null || true
    wait "${DEV_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT

rm -rf .wrangler/state/v3/d1
npx wrangler d1 migrations apply qris --local >/dev/null

npx wrangler dev --port "${PORT}" --local \
  --var "NOTIFICATION_SECRET:${NOTIFICATION_SECRET}" \
  --var "ADMIN_TOKEN:${ADMIN_TOKEN}" >/tmp/qris-e2e-wrangler.log 2>&1 &
DEV_PID=$!

for _ in $(seq 1 60); do
  if curl -sf -m 2 "${BASE_URL}/health" >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -sf -m 2 "${BASE_URL}/health" >/dev/null || { echo "wrangler dev gagal start"; tail -30 /tmp/qris-e2e-wrangler.log; exit 1; }

node test/e2e/run.mjs
