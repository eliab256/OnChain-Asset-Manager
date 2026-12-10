// Errors of the API as application/problem+json (RFC 9457) with a stable `code` (api.md §7, "Codici di errore").
// The answer never carries a stack, a SQL query or an RPC URL: an unexpected error becomes INTERNAL_ERROR and its
// cause goes only to the log.
import { z } from "zod";

/** Every code of api.md §7 with its HTTP status. A new code is added here and in api.md in the same commit. */
export const ERROR_STATUS = {
  BAD_REQUEST: 400,
  VALIDATION_FAILED: 400,
  INVALID_CURSOR: 400,
  RANGE_TOO_LARGE: 400,
  TOO_MANY_POINTS: 400,
  INVALID_SIGNATURE: 400,
  SIWE_INVALID: 400,
  SESSION_REQUIRED: 401,
  ORIGIN_FORBIDDEN: 403,
  NOT_IN_GROUP: 403,
  CHAIN_NOT_SUPPORTED: 404,
  ROUTE_NOT_FOUND: 404,
  INDEX_NOT_FOUND: 404,
  ASSET_NOT_FOUND: 404,
  MULTISIG_TX_NOT_FOUND: 404,
  TRANSFER_NOT_FOUND: 404,
  NONCE_USED: 409,
  MULTISIG_TX_EXECUTED: 409,
  ALREADY_CONFIRMED: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  RPC_UNAVAILABLE: 503,
  DB_UNAVAILABLE: 503,
} as const satisfies Record<string, number>;

export type ErrorCode = keyof typeof ERROR_STATUS;

/** Where a wrong field was found by the validation. */
export type FieldError = { location: "params" | "query" | "body"; path: string; message: string };

/** Body of every error answer. */
export const Problem = z
  .object({
    type: z.literal("about:blank"),
    title: z.string().meta({ description: "Short description of the code, the same for every occurrence" }),
    status: z.number().int(),
    code: z.enum(Object.keys(ERROR_STATUS) as [ErrorCode, ...ErrorCode[]]),
    detail: z.string().optional().meta({ description: "What went wrong in this request. May quote the client's input (a path, a parameter name): render it as text, never as HTML" }),
    errors: z
      .array(z.object({ location: z.enum(["params", "query", "body"]), path: z.string(), message: z.string() }))
      .optional()
      .meta({ description: "Only for VALIDATION_FAILED: one entry per wrong field" }),
  })
  .meta({ id: "Problem", description: "RFC 9457 problem details with a stable code" });
export type Problem = z.infer<typeof Problem>;

/** Titles of the codes: the same text for every occurrence, the variable part goes in `detail`. */
const TITLES: Record<ErrorCode, string> = {
  BAD_REQUEST: "Malformed request",
  VALIDATION_FAILED: "Invalid request",
  INVALID_CURSOR: "Invalid cursor",
  RANGE_TOO_LARGE: "Time range too large",
  TOO_MANY_POINTS: "Too many points",
  INVALID_SIGNATURE: "Invalid signature",
  SIWE_INVALID: "Invalid SIWE message",
  SESSION_REQUIRED: "Session required",
  ORIGIN_FORBIDDEN: "Origin not allowed",
  NOT_IN_GROUP: "Address not in the session's group",
  CHAIN_NOT_SUPPORTED: "Chain not supported",
  ROUTE_NOT_FOUND: "Route not found",
  INDEX_NOT_FOUND: "Index not found",
  ASSET_NOT_FOUND: "Asset not found",
  MULTISIG_TX_NOT_FOUND: "MultiSig transaction not found",
  TRANSFER_NOT_FOUND: "Transfer not found",
  NONCE_USED: "Nonce already used",
  MULTISIG_TX_EXECUTED: "MultiSig transaction already executed",
  ALREADY_CONFIRMED: "Already confirmed",
  PAYLOAD_TOO_LARGE: "Payload too large",
  UNSUPPORTED_MEDIA_TYPE: "Unsupported media type",
  RATE_LIMITED: "Too many requests",
  INTERNAL_ERROR: "Internal error",
  RPC_UNAVAILABLE: "RPC unavailable",
  DB_UNAVAILABLE: "Database unavailable",
};

/** An error meant for the client: thrown by routes and services, turned into problem+json by the error handler. */
export class ApiError extends Error {
  readonly status: number;

  /**
   * @param code Stable code of api.md §7.
   * @param detail Text for the client about this request. Never put a stack, SQL or a URL with secrets in it.
   * @param errors Field errors, only for VALIDATION_FAILED.
   */
  constructor(
    readonly code: ErrorCode,
    readonly detail?: string,
    readonly errors?: readonly FieldError[],
  ) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.name = "ApiError";
    this.status = ERROR_STATUS[code];
  }

  toProblem(): Problem {
    return {
      type: "about:blank",
      title: TITLES[this.code],
      status: this.status,
      code: this.code,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      ...(this.errors === undefined ? {} : { errors: [...this.errors] }),
    };
  }
}
