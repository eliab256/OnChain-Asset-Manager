// Events of GET /v1/{chainId}/updates (apps/api/api.md §12) and the queries each one makes stale. The payloads carry
// only identifiers and the block number: the data are read again through the normal routes.

export type LiveEvent =
  | { type: "block"; chainId: number; blockNumber: bigint }
  | { type: "index"; chainId: number; index: string; blockNumber: bigint }
  | { type: "position"; chainId: number; index: string; address: string; blockNumber: bigint }
  | { type: "notification"; chainId: number; notificationType: string; dedupKey: string; recipient: string; blockNumber: bigint };

export const LIVE_EVENT_TYPES = ["block", "index", "position", "notification"] as const;

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function block(value: unknown): bigint | null {
  return typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : null;
}

/** Parses an SSE message; null for an unknown event or a payload that doesn't match the contract. */
export function parseLiveEvent(type: string, data: string): LiveEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const p = raw as Record<string, unknown>;
  const chainId = typeof p.chainId === "number" && Number.isSafeInteger(p.chainId) ? p.chainId : null;
  const blockNumber = block(p.blockNumber);
  if (chainId === null || blockNumber === null) return null;

  switch (type) {
    case "block":
      return { type, chainId, blockNumber };
    case "index": {
      const index = str(p.index);
      return index ? { type, chainId, index: index.toLowerCase(), blockNumber } : null;
    }
    case "position": {
      const index = str(p.index);
      const address = str(p.address);
      return index && address ? { type, chainId, index: index.toLowerCase(), address: address.toLowerCase(), blockNumber } : null;
    }
    case "notification": {
      const notificationType = str(p.type);
      const dedupKey = str(p.dedupKey);
      const recipient = str(p.recipient);
      return notificationType && dedupKey && recipient
        ? { type, chainId, notificationType, dedupKey, recipient: recipient.toLowerCase(), blockNumber }
        : null;
    }
    default:
      return null;
  }
}

/** Path and path parameters of an API query key: openapi-react-query keys are [method, path, init]. */
interface ApiQuery {
  path: string;
  params: Record<string, unknown>;
}

function apiQuery(queryKey: readonly unknown[]): ApiQuery | null {
  const [method, path, init] = queryKey;
  if (method !== "get" || typeof path !== "string" || !path.startsWith("/v1/")) return null;
  const params = (init as { params?: { path?: Record<string, unknown> } } | undefined)?.params?.path ?? {};
  return { path, params };
}

function sameText(a: unknown, b: string): boolean {
  return typeof a === "string" && a.toLowerCase() === b;
}

/** Routes whose answer depends on the session's wallet group: positions with `personal`, and the /me routes. */
function isPersonal(path: string): boolean {
  return path.includes("/users/") || path.includes("/me/") || path.endsWith("/me");
}

/**
 * Whether `event` makes the API query with this key stale. Only queries of the event's chain: chainless routes
 * (/v1/session, /v1/me/wallets) change through the user's own actions, which refresh them.
 */
export function apiQueryStale(event: LiveEvent, queryKey: readonly unknown[]): boolean {
  const q = apiQuery(queryKey);
  if (!q || q.params.chainId !== String(event.chainId)) return false;
  switch (event.type) {
    case "block":
      // Checkpoint, and allowances: they have no event of their own (an approve changes no Index nor Position).
      return q.path === "/v1/{chainId}/indexer/status" || q.path === "/v1/{chainId}/users/{address}/allowances";
    case "index":
      // The Index's own routes and the list; positions too, because a price move changes their value.
      if (q.path === "/v1/{chainId}/indexes") return true;
      if (q.path.startsWith("/v1/{chainId}/indexes/{index}")) return sameText(q.params.index, event.index);
      return q.path === "/v1/{chainId}/users/{address}/positions";
    case "position":
      // The address may be another wallet of the group: every personal route of the chain.
      return isPersonal(q.path) || (q.path === "/v1/{chainId}/indexes/{index}/holders" && sameText(q.params.index, event.index));
    case "notification":
      return q.path === "/v1/{chainId}/me/notifications" || q.path === "/v1/{chainId}/me/transfer-costs/pending";
  }
}

/** wagmi queries read again at every indexed block: balances, allowances and the latest block (chain time). */
const WAGMI_BLOCK_QUERIES = new Set(["readContract", "readContracts", "balance", "block"]);

export function wagmiQueryStale(event: LiveEvent, queryKey: readonly unknown[]): boolean {
  if (event.type !== "block") return false;
  const [kind, options] = queryKey;
  if (typeof kind !== "string" || !WAGMI_BLOCK_QUERIES.has(kind)) return false;
  // A query pinned to another chain is left alone; one without chainId reads the wallet's chain.
  const chainId = (options as { chainId?: unknown } | undefined)?.chainId;
  return chainId === undefined || chainId === event.chainId;
}

/** Key of a notification group: one toast per group, however many recipients of the group the API notifies. */
export function notificationKey(type: string, dedupKey: string): string {
  return `${type}:${dedupKey}`;
}

/** Pause before reopening a stream the browser gave up on (non-200 answer): 5 s doubling up to 60 s. */
export function reconnectDelay(attempt: number): number {
  return Math.min(5_000 * 2 ** Math.max(0, attempt), 60_000);
}
