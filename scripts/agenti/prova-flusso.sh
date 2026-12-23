#!/usr/bin/env bash
# Prova l'app come la userebbe una persona: accende database, API e sito in
# locale, poi un browser fa il percorso di docenti e studente e visita ogni
# pagina. Nessun dato vero, nessuna chiamata all'esterno: accesso e assistente
# sono simulati. Resoconto e schermate finiscono in $1 (default /tmp/sillabo-flusso).
set -euo pipefail
cd "$(dirname "$0")/../.."
OUT="$(mkdir -p "${1:-/tmp/sillabo-flusso}" && cd "${1:-/tmp/sillabo-flusso}" && pwd)"
export TEST_DATABASE_URL="$(scripts/agenti/db-prova.sh)"; export DATABASE_URL="$TEST_DATABASE_URL"
pnpm db:setup >"$OUT/db-setup.log" 2>&1 || { tail -20 "$OUT/db-setup.log"; exit 1; }
export VITE_SUPABASE_URL=http://fake.local VITE_SUPABASE_ANON_KEY=finta
(cd apps/web && npx vite build --outDir "$OUT/sito" --emptyOutDir >"$OUT/build.log" 2>&1) || { tail -30 "$OUT/build.log"; exit 1; }
export SILLABO_SITO="$OUT/sito" SILLABO_FLUSSO_OUT="$OUT" LOG_LEVEL=silent
cd apps/api && npx tsx test/flusso/flusso.ts
