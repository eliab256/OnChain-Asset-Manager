import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "./errors";

const MAX_RETRIES = 3;

/** Retries only what can heal by itself (API down, 429, 503), waiting what Retry-After asks. */
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: (failures, error) => failures < MAX_RETRIES && (!(error instanceof ApiError) || error.transient),
        retryDelay: (attempt, error) =>
          error instanceof ApiError && error.retryAfter !== null ? error.retryAfter * 1000 : Math.min(1000 * 2 ** attempt, 15_000),
        // Data changes at every block and the API sends Cache-Control: no-store; the SSE stream marks what changed as
        // stale (src/features/live/LiveUpdates.tsx), this covers a stream that is down.
        staleTime: 10_000,
      },
    },
  });
}
