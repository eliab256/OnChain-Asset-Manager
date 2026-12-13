#!/usr/bin/env bash
# make dev: Postgres + local chain + contracts + funded accounts, then waits until Ctrl-C.
# DEV_PROFILE=anvil (default): loads $STATE_DIR/31337.json if present, else deploys from scratch.
# DEV_PROFILE=fork: mainnet fork at FORK_BLOCK with chain id 31338, always deployed from scratch.
set -euo pipefail
cd "$(dirname "$0")/.."
source bin/anvil-common.sh

DEV_PROFILE="${DEV_PROFILE:-anvil}"
FORK_BLOCK="${FORK_BLOCK:-26178000}"
FORK_CHAIN_ID="${FORK_CHAIN_ID:-31338}"
POSTGRES_PORT="${POSTGRES_PORT:-5434}"
[ -f .env ] && { set -a; source .env; set +a; }

require_tools docker anvil forge cast jq
require_port_free

docker compose up -d --wait

trap stop_anvil EXIT
# Ctrl-C is the normal way out: stop anvil and exit cleanly
trap 'stop_anvil; exit 0' INT TERM

start_dev_chain

cat <<INFO

Dev environment up ($DEV_PROFILE)
  RPC:          $RPC_URL (chain id $CHAIN_ID)
  Contracts:    deployments/$CHAIN_ID.json
  Accounts:     anvil accounts 0-9 with WETH, WBTC and USDC
  Postgres:     postgresql://oam:oam@localhost:$POSTGRES_PORT/oam (make db-down to stop it)
  anvil log:    $ANVIL_LOG

Ctrl-C stops anvil.
INFO

wait "$ANVIL_PID"
