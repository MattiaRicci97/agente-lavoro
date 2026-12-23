#!/usr/bin/env bash
# I controlli di base, in un colpo solo: tipi, test (con database vero ma di
# prova), segreti finiti nel codice, vulnerabilita' note delle dipendenze.
# Esce con errore se tipi, test o segreti non passano; le dipendenze avvisano.
set -uo pipefail
cd "$(dirname "$0")/../.."
OUT="${1:-/tmp/sillabo-controlli}"; mkdir -p "$OUT"
[ -d node_modules ] || pnpm install --frozen-lockfile >"$OUT/install.log" 2>&1 || { tail -20 "$OUT/install.log"; exit 1; }
URL="$(scripts/agenti/db-prova.sh)" || exit 1
export DATABASE_URL="$URL" TEST_DATABASE_URL="$URL"
pnpm db:setup >"$OUT/db-setup.log" 2>&1 || { echo "NO — preparazione del database"; tail -20 "$OUT/db-setup.log"; exit 1; }

pnpm typecheck >"$OUT/tipi.log" 2>&1 & T=$!
(cd apps/api && npx vitest run) >"$OUT/test.log" 2>&1 & V=$!
wait $T; TIPI=$?; wait $V; TEST=$?
esito() { [ "$1" = 0 ] && echo "OK — $2" || echo "NO — $2"; }
esito $TIPI "tipi"; [ $TIPI = 0 ] || grep "error TS" "$OUT/tipi.log" | head -20
esito $TEST "test: $(grep -E '^ +Tests ' "$OUT/test.log" | tr -s ' ')"; [ $TEST = 0 ] || grep -E "×|AssertionError" "$OUT/test.log" | head -20
# Un test saltato non e' un test passato.
if grep -qE "Tests .*skipped" "$OUT/test.log"; then echo "NO — ci sono test saltati"; TEST=1; fi

SEGRETI=0
if git grep -nIE 'sk-ant-[a-zA-Z0-9]|sbp_[a-f0-9]{20}|service_role.{0,6}eyJ|postgres(ql)?://[^:@ ]+:[^@[ ]{6,}@[^ ]*supabase|-----BEGIN [A-Z ]*PRIVATE KEY' -- . ':!pnpm-lock.yaml' ':!scripts/agenti/controlli.sh' >"$OUT/segreti.log"; then
  SEGRETI=1; cut -d: -f1,2 "$OUT/segreti.log"
fi
esito $SEGRETI "nessun segreto nel codice"
if pnpm audit --prod --audit-level high >"$OUT/audit.log" 2>&1; then echo "OK — dipendenze"; else echo "AVVISO — dipendenze: $(tail -3 "$OUT/audit.log" | tr '\n' ' ')"; fi
[ $TIPI = 0 ] && [ $TEST = 0 ] && [ $SEGRETI = 0 ]
