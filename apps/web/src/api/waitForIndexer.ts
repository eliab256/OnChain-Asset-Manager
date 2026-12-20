import type { ApiChainId } from "./chain";
import { apiClient } from "./client";

const POLL_MS = 1_500;
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Waits until the indexer has written `blockNumber` (its checkpoint reached it), so the API data include the
 * transaction. Resolves false on timeout or when the API doesn't answer: the caller goes on, the data catch up later.
 */
export async function waitForIndexer(chainId: ApiChainId, blockNumber: bigint, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    try {
      // A request that hangs is cut at the deadline, so the wait never outlives timeoutMs.
      const { data } = await apiClient.GET("/v1/{chainId}/indexer/status", { params: { path: { chainId } }, signal: AbortSignal.timeout(remaining) });
      const checkpoint = data?.data.checkpoint?.blockNumber;
      if (checkpoint !== undefined && BigInt(checkpoint) >= blockNumber) return true;
    } catch {
      // API down or request cut: keep trying until the deadline, the transaction is on-chain anyway
    }
    const left = deadline - Date.now();
    if (left <= 0) return false;
    // The last pause ends at the deadline, not after it.
    await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, left)));
  }
}
