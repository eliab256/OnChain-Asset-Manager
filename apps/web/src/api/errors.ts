import type { Schemas } from "./schema.generated";

type Problem = Schemas["Problem"];

/** Codes of the API (api.md §7) plus the two the client adds for responses that never reached it or weren't JSON. */
export type ApiErrorCode = Problem["code"] | "API_UNREACHABLE" | "BAD_RESPONSE";

/**
 * Every failed API call ends up here: problem+json answers, network failures, non-JSON bodies.
 * `detail` and `fieldErrors[].path` may quote the client's input: render them as text, never as HTML.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly detail: string | null;
  readonly fieldErrors: NonNullable<Problem["errors"]>;
  /** Seconds from the `Retry-After` header (429, 503), null when absent. */
  readonly retryAfter: number | null;

  constructor(init: { status: number; code: ApiErrorCode; title: string; detail?: string | null; fieldErrors?: Problem["errors"]; retryAfter?: number | null }) {
    super(init.title);
    this.name = "ApiError";
    this.status = init.status;
    this.code = init.code;
    this.detail = init.detail ?? null;
    this.fieldErrors = init.fieldErrors ?? [];
    this.retryAfter = init.retryAfter ?? null;
  }

  /** Worth retrying: the API was down or busy, not a mistake in the request. */
  get transient(): boolean {
    return this.status === 0 || this.status === 429 || this.status === 503;
  }
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, Math.round((date - Date.now()) / 1000));
}

function isProblem(body: unknown): body is Problem {
  return typeof body === "object" && body !== null && typeof (body as Problem).code === "string" && typeof (body as Problem).title === "string";
}

/** Builds the error from a non-2xx response. Reads a clone, so the response stays usable. */
export async function apiErrorFromResponse(response: Response): Promise<ApiError> {
  const retryAfter = parseRetryAfter(response.headers.get("Retry-After"));
  let body: unknown = null;
  try {
    body = await response.clone().json();
  } catch {
    // not JSON: a proxy page, an empty body
  }
  if (isProblem(body)) {
    return new ApiError({ status: response.status, code: body.code, title: body.title, detail: body.detail, fieldErrors: body.errors, retryAfter });
  }
  return new ApiError({ status: response.status, code: "BAD_RESPONSE", title: `HTTP ${response.status}`, retryAfter });
}

export function unreachableError(cause: unknown): ApiError {
  const error = new ApiError({ status: 0, code: "API_UNREACHABLE", title: "API unreachable" });
  (error as { cause?: unknown }).cause = cause;
  return error;
}
