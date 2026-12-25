#!/usr/bin/env bash
# Il metro delle correzioni (apps/api/qualita). Accende il database di prova e
# passa le opzioni cosi' come sono. Senza --avvia non spende nulla.
#   scripts/agenti/qualita.sh raccolta.json                      controlla e stima
#   scripts/agenti/qualita.sh raccolta.json --avvia --tetto 2    corregge davvero
#   scripts/agenti/qualita.sh --prova                            giro finto, gratis
#   scripts/agenti/qualita.sh confronta giro-a.json giro-b.json
set -euo pipefail
cd "$(dirname "$0")/../.."
[ -d node_modules ] || pnpm install --frozen-lockfile >/dev/null
DATABASE_URL="$(scripts/agenti/db-prova.sh)"; export DATABASE_URL
if [ "${1:-}" != confronta ]; then
  LOG="$(mktemp)"; pnpm db:setup >"$LOG" 2>&1 || { echo "Preparazione del database non riuscita"; tail -20 "$LOG"; exit 1; }
fi
[ "${1:-}" = --prova ] && { shift; set -- apps/api/qualita/esempio.json --simula "$@"; }
exec apps/api/node_modules/.bin/tsx apps/api/qualita/esegui.ts "$@"
