// The last two middlewares of the app: 404 for an unknown route, and the handler that turns anything thrown into
// problem+json. An ApiError keeps its code; the errors of Express's body parser get their own; any other error that
// Express or body-parser already marked as the client's fault (status 4xx, expose) is BAD_REQUEST; everything else is
// INTERNAL_ERROR, with the cause only in the log. A database that cannot be reached is DB_UNAVAILABLE (503), not a bug.
import { errorFields, logger } from "@oam/node-utils";
import type { ErrorRequestHandler, RequestHandler, Response } from "express";
import { ApiError } from "./problem.js";

export function sendProblem(res: Response, error: ApiError): void {
  res.status(error.status).type("application/problem+json").send(JSON.stringify(error.toProblem()));
}

export const notFound: RequestHandler = (req, _res, next) => {
  next(new ApiError("ROUTE_NOT_FOUND", `No route for ${req.method} ${req.path}`));
};

/** Errors of express.json(): `type` is set by the body-parser package. */
function bodyParserError(error: unknown): ApiError | undefined {
  if (typeof error !== "object" || error === null || !("type" in error)) return undefined;
  switch (error.type) {
    case "entity.parse.failed":
      return new ApiError("VALIDATION_FAILED", "The body is not valid JSON", [{ location: "body", path: "", message: "Invalid JSON" }]);
    case "entity.too.large":
      return new ApiError("PAYLOAD_TOO_LARGE");
    case "charset.unsupported":
    case "encoding.unsupported":
      return new ApiError("UNSUPPORTED_MEDIA_TYPE");
    default:
      return undefined;
  }
}

/**
 * Errors that Express's packages mark as the client's fault with the http-errors convention: `status` 4xx and
 * `expose: true`. A path parameter with broken percent-encoding (`/indexes/%E0`) is one: the router throws a URIError
 * with status 400. Without this they would answer 500 and fill the log with false internal errors.
 */
function clientError(error: unknown): ApiError | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { status, statusCode, expose } = error as { status?: unknown; statusCode?: unknown; expose?: unknown };
  const code = typeof status === "number" ? status : statusCode;
  if (typeof code !== "number" || code < 400 || code > 499) return undefined;
  // http-errors sets expose for every 4xx; the router's URIError has only status, and is a client error too.
  if (expose === false) return undefined;
  return new ApiError("BAD_REQUEST", "The request could not be read");
}

/**
 * Kinds of DriverAdapterError (@prisma/adapter-pg) that mean "the database cannot be reached right now". Errors of
 * configuration (AuthenticationFailed, DatabaseDoesNotExist) are left out on purpose: they are faults to fix, and stay
 * INTERNAL_ERROR with their stack in the log.
 */
const UNREACHABLE_KINDS = new Set(["DatabaseNotReachable", "ConnectionClosed", "SocketTimeout", "TooManyConnections"]);
/** Prisma codes of the same cases: P1001 can't reach, P1002 timed out, P1017 connection closed, P2024 pool timeout. */
const UNREACHABLE_CODES = new Set(["P1001", "P1002", "P1017", "P2024"]);

/**
 * Why an error means a database that cannot be reached (the adapter's kind, or Prisma's code), or undefined when it
 * does not. Prisma 7 with the pg adapter wraps the adapter's error: a model query has code P1001, a raw query P2010
 * with the kind in meta.driverAdapterError.cause. Both are looked for, a few levels deep, so a wrapper of ours (an
 * Error with `cause`) is seen through too.
 */
export function databaseUnavailableReason(error: unknown, depth = 0): string | undefined {
  if (typeof error !== "object" || error === null || depth > 4) return undefined;
  const { code, kind, cause, meta } = error as { code?: unknown; kind?: unknown; cause?: unknown; meta?: { driverAdapterError?: unknown } };
  // The kind first: it says more than P2010 ("raw query failed").
  if (typeof kind === "string" && UNREACHABLE_KINDS.has(kind)) return kind;
  const deeper = databaseUnavailableReason(meta?.driverAdapterError, depth + 1) ?? databaseUnavailableReason(cause, depth + 1);
  if (deeper !== undefined) return deeper;
  return typeof code === "string" && UNREACHABLE_CODES.has(code) ? code : undefined;
}

/** Seconds a client should wait before retrying while the database is down (Retry-After of DB_UNAVAILABLE). */
export const DB_RETRY_AFTER_S = 5;
/** At most one log line per this many ms while the database is down: every request fails, the log must not. */
const DB_WARN_INTERVAL_MS = 30_000;
/**
 * State of the log only, never of an answer (api.md §1, "Nessuno stato nel processo"): when the last warn was written
 * and how many requests were refused since.
 */
const dbWarn = { lastAt: Number.NEGATIVE_INFINITY, suppressed: 0 };

function warnDatabaseUnavailable(reason: string, now: number): void {
  if (now - dbWarn.lastAt < DB_WARN_INTERVAL_MS) {
    dbWarn.suppressed += 1;
    return;
  }
  // The reason only, without message and stack: the cause is known, and the database's host never reaches the log.
  logger.warn("database unavailable: answering 503", { reason, refusedSinceLastWarn: dbWarn.suppressed });
  dbWarn.lastAt = now;
  dbWarn.suppressed = 0;
}

export const errorHandler: ErrorRequestHandler = (error: unknown, req, res, next) => {
  // An error after the answer has started (a broken stream) can only close the connection: Express does it.
  if (res.headersSent) return next(error);
  const known = error instanceof ApiError ? error : bodyParserError(error);
  if (known !== undefined) return sendProblem(res, known);
  const unavailable = databaseUnavailableReason(error);
  if (unavailable !== undefined) {
    warnDatabaseUnavailable(unavailable, Date.now());
    res.set("Retry-After", String(DB_RETRY_AFTER_S));
    return sendProblem(res, new ApiError("DB_UNAVAILABLE", "The database cannot be reached: retry after the time in Retry-After"));
  }
  const client = clientError(error);
  if (client !== undefined) {
    // The client's fault: a warn without stack, so a client sending broken requests in a loop cannot pass for a bug.
    logger.warn("bad request", { method: req.method, path: req.path, error: error instanceof Error ? error.name : "unknown" });
    return sendProblem(res, client);
  }
  // Only the path, never the query string: it is the client's input and could be anything.
  logger.error("request failed", { method: req.method, path: req.path, ...errorFields(error) });
  sendProblem(res, new ApiError("INTERNAL_ERROR"));
};
