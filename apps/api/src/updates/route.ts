// GET /v1/{chainId}/updates (api.md §7 "SSE events" and §12): a text/event-stream that stays open, outside the route
// builder because it is not a JSON answer. Mounted after the rate limit and the session loader of /v1, so the opening
// counts as one request and the session cookie, if any, is already read.
import { Router, type RequestHandler } from "express";
import { clientKey, networkKey } from "../http/clientKey.js";
import { ApiError } from "../http/problem.js";
import { checkChainId } from "../http/route.js";
import type { SessionInfo } from "../http/session.js";
import type { UpdateEvent, UpdatesHub } from "./hub.js";

/** Interval of the `: ping` comment, against proxies that close idle connections. */
export const HEARTBEAT_MS = 20_000;
/** Pause the browser waits before reconnecting (`retry:` field). */
export const RECONNECT_MS = 5_000;
/**
 * Longest life of a stream (point 1 of the fourth review, 2026-12-12): then it ends, and the browser reconnects through
 * the rate limit. Holding the places of an instance is no longer free.
 */
export const STREAM_MAX_AGE_MS = 60 * 60 * 1000;
/**
 * Bytes waiting to leave a stream past which it is cut (point 2): a client that does not read would otherwise make the
 * instance buffer every event in memory.
 */
export const MAX_PENDING_BYTES = 64 * 1024;
/** Retry-After of a stream refused by the limits, in seconds. */
const LIMIT_RETRY_AFTER_S = 30;
/** Retry-After of a stream refused without the LISTEN connection, in seconds (as DB_UNAVAILABLE elsewhere). */
const UNAVAILABLE_RETRY_AFTER_S = 5;

/**
 * The router of the stream, to mount under /v1/:chainId.
 * @param hub Undefined in an app without one (tests of the other routes): the route answers 503.
 */
export function updatesRouter(hub: UpdatesHub | undefined, heartbeatMs = HEARTBEAT_MS, maxAgeMs = STREAM_MAX_AGE_MS): Router {
  const router = Router({ mergeParams: true, caseSensitive: true, strict: true });
  router.get("/updates", checkChainId, streamHandler(hub, heartbeatMs, maxAgeMs));
  return router;
}

function streamHandler(hub: UpdatesHub | undefined, heartbeatMs: number, maxAgeMs: number): RequestHandler {
  return (req, res) => {
    if (hub === undefined || !hub.available) {
      res.set("Retry-After", String(UNAVAILABLE_RETRY_AFTER_S));
      throw new ApiError("DB_UNAVAILABLE", "Live updates are not available right now: retry after the time in Retry-After");
    }
    const chainId = Number((req.params as { chainId: string }).chainId);
    const session = res.locals["session"] as SessionInfo | undefined;
    let open = true;
    const write = (text: string): void => {
      if (!open) return;
      res.write(text);
      // A client that does not read: cut, without waiting to flush what it will never take.
      if (res.writableLength > MAX_PENDING_BYTES) {
        open = false;
        res.destroy();
      }
    };
    const stream = {
      chainId,
      client: clientKey(req.ip),
      network: networkKey(req.ip),
      tokenHash: session?.tokenHash,
      send: (event: UpdateEvent, data: Record<string, unknown>) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
      close: () => {
        if (!open) return;
        open = false;
        res.end();
      },
    };
    const admitted = hub.open(stream);
    if (admitted !== "ok") {
      res.set("Retry-After", String(LIMIT_RETRY_AFTER_S));
      const detail =
        admitted === "client"
          ? "Too many live update streams from this client: close one first"
          : admitted === "network"
            ? "Too many live update streams from this network: close one first"
            : "Too many live update streams on this instance: retry after the time in Retry-After";
      throw new ApiError("RATE_LIMITED", detail);
    }

    res.status(200).set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    });
    res.flushHeaders();
    write(`retry: ${RECONNECT_MS}\n: connected\n\n`);
    const heartbeat = setInterval(() => write(": ping\n\n"), heartbeatMs);
    const maxAge = setTimeout(() => stream.close(), maxAgeMs);
    // res "close": the client went away, or close() ended the response (shutdown, LISTEN lost).
    res.on("close", () => {
      clearInterval(heartbeat);
      clearTimeout(maxAge);
      open = false;
      hub.remove(stream);
    });
  };
}
