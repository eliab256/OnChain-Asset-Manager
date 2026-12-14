#!/usr/bin/env bash
# Helpers shared by bin/snapshot.sh, bin/dev.sh and bin/start.sh: start anvil in the background,
# wait for its RPC, stop it cleanly (SIGINT, so --dump-state is written), start the dev chain.

RPC_URL="${RPC_URL:-http://127.0.0.1:8545}"
STATE_DIR="${STATE_DIR:-.anvil}"
ANVIL_LOG="$STATE_DIR/anvil.log"
ANVIL_PID=""

require_tools() {
  for tool in "$@"; do
    command -v "$tool" >/dev/null || { echo "Missing tool: $tool" >&2; exit 1; }
  done
}

require_port_free() {
  if cast chain-id --rpc-url "$RPC_URL" >/dev/null 2>&1; then
    echo "A node already answers on $RPC_URL: stop it first." >&2
    exit 1
  fi
}

# start_anvil <anvil args...>: log in $ANVIL_LOG, pid in ANVIL_PID
start_anvil() {
  mkdir -p "$STATE_DIR"
  anvil "$@" >"$ANVIL_LOG" 2>&1 &
  ANVIL_PID=$!
}

wait_rpc() {
  for _ in $(seq 1 60); do
    cast chain-id --rpc-url "$RPC_URL" >/dev/null 2>&1 && return 0
    kill -0 "$ANVIL_PID" 2>/dev/null || { echo "anvil exited, see $ANVIL_LOG" >&2; exit 1; }
    sleep 0.5
  done
  echo "anvil did not answer on $RPC_URL within 30 s, see $ANVIL_LOG" >&2
  exit 1
}

stop_anvil() {
  if [ -n "$ANVIL_PID" ] && kill -0 "$ANVIL_PID" 2>/dev/null; then
    kill -INT "$ANVIL_PID"
    wait "$ANVIL_PID" 2>/dev/null || true
  fi
  ANVIL_PID=""
}

# start_dev_chain: the chain of make dev / make start, by DEV_PROFILE, with contracts and funded accounts. Sets CHAIN_ID.
# anvil (default): loads $STATE_DIR/31337.json if present (then refreshes the mock feeds and syncs the swap mock),
# else deploys from scratch.
# fork: mainnet fork at FORK_BLOCK with chain id FORK_CHAIN_ID, always deployed from scratch (needs MAINNET_RPC_URL).
start_dev_chain() {
  case "${DEV_PROFILE:-anvil}" in
    anvil)
      CHAIN_ID=31337
      local state_file="$STATE_DIR/31337.json"
      if [ -f "$state_file" ]; then
        # --preserve-historical-states on the load too: without it the reads at the snapshot's blocks fail.
        start_anvil --load-state "$state_file" --preserve-historical-states
        wait_rpc
        local index_manager
        index_manager=$(jq -r .indexManager deployments/31337.json)
        if [ "$(cast code "$index_manager" --rpc-url "$RPC_URL")" = "0x" ]; then
          echo "deployments/31337.json does not match $state_file: run make snapshot again." >&2
          exit 1
        fi
        make refresh-feeds
        # A snapshot taken before the swap mock was configured has no rates: idempotent, so always run it.
        make sync-swap-mock
      else
        start_anvil
        wait_rpc
        make deploy-anvil
      fi
      ;;
    fork)
      CHAIN_ID="${FORK_CHAIN_ID:-31338}"
      : "${MAINNET_RPC_URL:?MAINNET_RPC_URL is not set in .env}"
      start_anvil --fork-url "$MAINNET_RPC_URL" --fork-block-number "${FORK_BLOCK:-26178000}" --chain-id "$CHAIN_ID"
      wait_rpc
      make deploy-fork
      ;;
    *)
      echo "Unknown DEV_PROFILE: $DEV_PROFILE (anvil or fork)" >&2
      exit 1
      ;;
  esac
}
