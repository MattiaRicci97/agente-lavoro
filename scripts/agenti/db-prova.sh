#!/usr/bin/env bash
# Accende un Postgres locale di prova e ne stampa l'indirizzo. Non tocca mai
# il database vero: gira su 127.0.0.1 con dati usa e getta.
set -euo pipefail
PORT="${SILLABO_TEST_PORT:-5434}"
DATA="${SILLABO_TEST_DATA:-/tmp/sillabo-db-prova}"
BIN="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)"
[ -n "$BIN" ] || { echo "Postgres non installato: apt-get install -y postgresql" >&2; exit 1; }
URL="postgresql://pguser@127.0.0.1:$PORT/sillabo_test"

# Postgres rifiuta di girare come root: in quel caso si usa l'utente postgres.
as_pg() { if [ "$(id -u)" = 0 ]; then su postgres -s /bin/bash -c "$1"; else bash -c "$1"; fi; }

if ! "$BIN/pg_isready" -q -h 127.0.0.1 -p "$PORT"; then
  mkdir -p "$DATA"; [ "$(id -u)" = 0 ] && chown postgres "$DATA"
  [ -s "$DATA/PG_VERSION" ] || as_pg "$BIN/initdb -D $DATA -U pguser --auth=trust -E UTF8 >/dev/null"
  as_pg "$BIN/pg_ctl -D $DATA -w -l $DATA/server.log -o '-p $PORT -k $DATA -c listen_addresses=127.0.0.1' start >/dev/null"
fi
"$BIN/psql" -h 127.0.0.1 -p "$PORT" -U pguser -d postgres -Atc "SELECT 1 FROM pg_database WHERE datname='sillabo_test'" | grep -q 1 \
  || "$BIN/createdb" -h 127.0.0.1 -p "$PORT" -U pguser sillabo_test
echo "$URL"
