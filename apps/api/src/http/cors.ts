// CORS for the front-end only (api.md §7, "Accesso"): the browser may read an answer, with the session cookie, only
// from FRONTEND_ORIGIN. Any other origin gets no CORS header, so its browser blocks the answer and, for a request that
// needs a preflight (a JSON POST), never sends it. The CSRF check of the writes (Origin on every write with the
// cookie) is a separate middleware, because a plain HTML form is not subject to CORS.
import type { RequestHandler } from "express";

/** Methods the API uses; a preflight for anything else gets no permission. */
const ALLOWED_METHODS = "GET, POST, DELETE";
/** The only request header a client sets beyond the simple ones: JSON bodies. */
const ALLOWED_HEADERS = "Content-Type";
/**
 * Response headers a page of the front-end may read beyond the CORS-safelisted ones: Retry-After of a 429, so the
 * front-end can tell the user how long to wait instead of retrying (a refused request counts too).
 */
const EXPOSED_HEADERS = "Retry-After";
/** How long the browser may reuse a preflight answer, in seconds. */
const PREFLIGHT_MAX_AGE_S = 600;

export function cors(frontendOrigin: string): RequestHandler {
  return (req, res, next) => {
    // The answer depends on Origin even when it is refused: a shared cache must not reuse it for another origin.
    res.vary("Origin");
    const allowed = req.headers.origin === frontendOrigin;
    if (allowed) {
      res.set("Access-Control-Allow-Origin", frontendOrigin);
      res.set("Access-Control-Allow-Credentials", "true");
      res.set("Access-Control-Expose-Headers", EXPOSED_HEADERS);
    }
    if (req.method === "OPTIONS" && req.headers["access-control-request-method"] !== undefined) {
      if (allowed) {
        res.set("Access-Control-Allow-Methods", ALLOWED_METHODS);
        res.set("Access-Control-Allow-Headers", ALLOWED_HEADERS);
        res.set("Access-Control-Max-Age", String(PREFLIGHT_MAX_AGE_S));
      }
      res.status(204).end();
      return;
    }
    next();
  };
}
