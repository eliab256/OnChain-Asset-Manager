import type { Schemas } from "./schema.generated";

/** Blocks behind the head from which the data count as late. */
export const LAG_WARNING_BLOCKS = 5n;
/** The indexer writes its status every METRICS_INTERVAL_MS (default 60 s): three missed reports mean it stopped. */
export const STOPPED_AFTER_MS = 3 * 60_000;

export type IndexerHealth = { state: "ok" } | { state: "behind"; lagBlocks: bigint } | { state: "stopped"; since: Date };

/**
 * Reads getIndexerStatus. `now` is when the status was fetched (TanStack Query's dataUpdatedAt), not the
 * clock at render time. No head report yet means the indexer only just started: nothing to warn about.
 */
export function indexerHealth(status: Schemas["IndexerStatus"], now: number): IndexerHealth {
  const head = status.head;
  if (!head) return { state: "ok" };
  const checkedAt = Date.parse(head.checkedAt);
  if (!Number.isNaN(checkedAt) && now - checkedAt > STOPPED_AFTER_MS) return { state: "stopped", since: new Date(checkedAt) };
  const lagBlocks = BigInt(head.lagBlocks);
  if (lagBlocks >= LAG_WARNING_BLOCKS) return { state: "behind", lagBlocks };
  return { state: "ok" };
}
