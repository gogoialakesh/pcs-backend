#!/usr/bin/env bash
# Starts a second backend for the end-to-end test, on port 4100, against a
# disposable database. Emails, live-class recording and real payments are off,
# so a test run cannot message real people or spend money.
#
#   E2E_DATABASE_URL=postgresql://user@localhost:5432/civil_services_e2e ./test/e2e/start-backend.sh
#
# Build first (npm run build) — this runs the compiled dist/.
set -euo pipefail
cd "$(dirname "$0")/../.."

DB="${E2E_DATABASE_URL:?Set E2E_DATABASE_URL to a disposable database (name must contain e2e or test)}"
case "${DB%%\?*}" in
  *e2e*|*test*) ;;
  *) echo "Refusing: E2E_DATABASE_URL must point at a database whose name contains e2e or test." >&2; exit 2 ;;
esac

export PORT=4100
export NODE_ENV=development
export DATABASE_URL="$DB" DIRECT_URL="$DB"
export RESEND_API_KEY=""                 # no real emails; links are logged instead
export LIVE_RECORDING_ENABLED=false      # no LiveKit Egress minutes
export ALLOW_MOCK_PAYMENTS=true
export RAZORPAY_KEY_ID=rzp_test_e2e RAZORPAY_KEY_SECRET=e2e_key_secret_123 RAZORPAY_WEBHOOK_SECRET=e2e_webhook_secret_123
export CRON_SECRET=e2e_cron_secret
export AUTH_RATE_LIMIT_MAX=200 RATE_LIMIT_MAX_REQUESTS=5000
export MAX_DEVICES_PER_STUDENT=2 MAX_CONCURRENT_PLAYBACK=1
exec node dist/main.js
