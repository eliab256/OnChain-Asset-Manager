// The last two middlewares of the app: 404 for an unknown route, and the handler that turns anything thrown into
// problem+json. An ApiError keeps its code; the errors of Express's body parser get their own; any other error that
// Express or body-parser already marked as the client's fault (status 4xx, expose) is BAD_REQUEST; everything else is
// INTERNAL_ERROR, with the cause only in the log.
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

export const errorHandler: ErrorRequestHandler = (error: unknown, req, res, next) => {
  // An error after the answer has started (a broken stream) can only close the connection: Express does it.
  if (res.headersSent) return next(error);
  const known = error instanceof ApiError ? error : bodyParserError(error);
  if (known !== undefined) return sendProblem(res, known);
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
