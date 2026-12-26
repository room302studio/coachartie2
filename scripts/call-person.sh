#!/bin/bash
# Run call-person.ts on the VPS with the four Twilio values it needs. .env.production has inline
# comments, so they are read out of it one by one instead of sourcing the file.
#
# Usage: scripts/call-person.sh --name EJ [--brief-file /abs/path.txt] [--channel ID] [--record]

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
if ! command -v npx >/dev/null 2>&1; then
  set +u # nvm.sh reads unset variables
  # shellcheck source=/dev/null
  . "$HOME/.nvm/nvm.sh"
  set -u
fi

value() {
  grep -E "^$1=" "$ROOT_DIR/.env.production" | tail -1 | cut -d= -f2- | sed -E "s/ +#.*$//; s/^[\"']//; s/[\"']\$//"
}

for key in TWILIO_ACCOUNT_SID TWILIO_AUTH_TOKEN TWILIO_FROM_NUMBER SMS_WEBHOOK_URL; do
  export "$key=$(value "$key")"
done
export DATABASE_PATH="$ROOT_DIR/data/coachartie.db"

cd "$ROOT_DIR/packages/artie"
exec npx tsx ../../scripts/call-person.ts "$@"
