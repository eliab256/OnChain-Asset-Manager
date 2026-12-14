#!/usr/bin/env bash
# make start: the whole protocol on this machine, until Ctrl-C.
#   1. Postgres (docker-compose.yml), then the dev DB reset and migrated (KEEP_DB=1 skips the reset);
#   2. the chain with contracts and funded accounts, as make dev (DEV_PROFILE=anvil or fork);
#   3. indexer, API and front-end, each a process of its own with its log in $STATE_DIR/.
# Ctrl-C stops the three services and anvil; Postgres keeps running (make db-down stops it).
#
# The DB is reset because the chain restarts too: from the snapshot on anvil, from scratch on the fork. The
# indexer's checkpoint of the previous session would point past the new head (CheckpointAheadOfHeadError).
# With KEEP_DB=1 the data stay, which is right only when the chain is the same one the DB was written from.
set -euo pipefail
cd "$(dirname "$0")/.."
source bin/anvil-common.sh

DEV_PROFILE="${DEV_PROFILE:-anvil}"
POSTGRES_PORT="${POSTGRES_PORT:-5434}"
API_PORT="${API_PORT:-3001}"
WEB_PORT="${WEB_PORT:-5173}"
[ -f .env ] && { set -a; source .env; set +a; }

require_tools docker anvil forge cast jq npm curl
require_port_free

# Every service reads its own .env: without one it would stop at startup with a less clear message.
missing=()
for env_file in packages/db/.env apps/indexer/.env apps/api/.env; do
  [ -f "$env_file" ] || missing+=("$env_file")
done
if [ "${#missing[@]}" -gt 0 ]; then
  echo "Missing ${missing[*]}: copy each from its .env.example next to it." >&2
  exit 1
fi
[ -d node_modules ] || { echo "node_modules is missing: run make install first." >&2; exit 1; }

# Each service runs in a process group of its own, so Ctrl-C stops it with its children (tsx watch, vite).
SERVICE_PIDS=()
stop_all() {
  for pid in "${SERVICE_PIDS[@]}"; do
    kill -TERM -- "-$pid" 2>/dev/null || true
  done
  for pid in "${SERVICE_PIDS[@]}"; do
    wait "$pid" 2>/dev/null || true
  done
  SERVICE_PIDS=()
  stop_anvil
}
trap stop_all EXIT
trap 'echo; echo "Stopping..."; stop_all; exit 0' INT TERM

# start_service <name> <command...>: log in $STATE_DIR/<name>.log. stdin from /dev/null: a service must never read
# or reconfigure the terminal of make start (vite binds its keyboard shortcuts to a terminal on stdin).
# Job control is on only while the service is put in the background, which gives it a process group of its own.
# Left on for the whole script, bash would also run its foreground commands (cat, sleep, curl) as jobs and hand
# them the terminal: the script itself ended up in the background, and the end of the summary (the front-end
# link) showed up only after Ctrl-C.
start_service() {
  local name="$1"
  shift
  set -m
  "$@" </dev/null >"$STATE_DIR/$name.log" 2>&1 &
  SERVICE_PIDS+=("$!")
  set +m
}

# 1. Database (the one of DATABASE_URL in the environment, else of packages/db/.env, as every service reads it)
DB_URL="${DATABASE_URL:-$(grep -oP '^DATABASE_URL=\K.*' packages/db/.env | tr -d '"' || true)}"
DB_NAME="${DB_URL##*/}"
DB_NAME="${DB_NAME%%\?*}"
docker compose up -d --wait
if [ "${KEEP_DB:-0}" = "1" ]; then
  npm run migrate:deploy --workspace @oam/db >/dev/null
else
  (cd packages/db && npx prisma migrate reset --force >/dev/null)
fi

# 2. Chain, contracts, funded accounts
start_dev_chain

# 3. Services. The chain id and the RPC follow the profile, whatever the .env files say.
mkdir -p "$STATE_DIR"
start_service indexer env CHAIN_ID="$CHAIN_ID" RPC_URL="$RPC_URL" npm run dev --workspace @oam/indexer
start_service api env "RPC_URL_$CHAIN_ID=$RPC_URL" PORT="$API_PORT" npm run dev --workspace @oam/api
start_service web npm run dev --workspace @oam/web -- --port "$WEB_PORT" --strictPort --clearScreen false

# wait_http <url>: until it answers, at most 30 s. The API answers /readyz once it listens and the DB is reachable.
wait_http() {
  for _ in $(seq 1 60); do
    curl -sf "$1" >/dev/null 2>&1 && return 0
    sleep 0.5
  done
  echo "No answer from $1 within 30 s: see the logs in $STATE_DIR/." >&2
}
wait_http "http://127.0.0.1:$API_PORT/readyz"
wait_http "http://localhost:$WEB_PORT/"

cat <<INFO

Protocol up ($DEV_PROFILE, chain id $CHAIN_ID)
  Front-end:    http://localhost:$WEB_PORT  (open it in the browser)
  API:          http://localhost:$API_PORT/v1 (OpenAPI at /v1/openapi.json)
  RPC:          $RPC_URL
  Contracts:    deployments/$CHAIN_ID.json
  Postgres:     database $DB_NAME on localhost:$POSTGRES_PORT ($([ "${KEEP_DB:-0}" = "1" ] && echo "kept" || echo "reset at start"))
  Logs:         $STATE_DIR/indexer.log, $STATE_DIR/api.log, $STATE_DIR/web.log, $ANVIL_LOG

Ctrl-C stops everything except Postgres (make db-down).



INFO

# Until Ctrl-C, or until anvil or a service exits on its own.
while kill -0 "$ANVIL_PID" 2>/dev/null; do
  for pid in "${SERVICE_PIDS[@]}"; do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "A service stopped on its own: see the logs in $STATE_DIR/." >&2
      exit 1
    fi
  done
  sleep 2
done
echo "anvil stopped: see $ANVIL_LOG" >&2
exit 1
