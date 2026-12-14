import { describe, expect, it } from "vitest";
import { ApiError, apiErrorFromResponse, unreachableError } from "./errors";

const problem = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/problem+json", ...headers } });

describe("apiErrorFromResponse", () => {
  it("reads code, detail and field errors from problem+json", async () => {
    const error = await apiErrorFromResponse(
      problem(
        {
          type: "about:blank",
          title: "Validation failed",
          status: 400,
          code: "VALIDATION_FAILED",
          detail: "1 invalid field",
          errors: [{ location: "query", path: "from", message: "Invalid date" }],
        },
        400,
      ),
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(400);
    expect(error.code).toBe("VALIDATION_FAILED");
    expect(error.detail).toBe("1 invalid field");
    expect(error.fieldErrors).toEqual([{ location: "query", path: "from", message: "Invalid date" }]);
    expect(error.transient).toBe(false);
  });

  it("keeps Retry-After in seconds and marks 503 as transient", async () => {
    const error = await apiErrorFromResponse(
      problem({ type: "about:blank", title: "Database unavailable", status: 503, code: "DB_UNAVAILABLE" }, 503, { "Retry-After": "5" }),
    );
    expect(error.retryAfter).toBe(5);
    expect(error.transient).toBe(true);
  });

  it("falls back to BAD_RESPONSE for a body that isn't a problem", async () => {
    const error = await apiErrorFromResponse(new Response("<html>bad gateway</html>", { status: 502 }));
    expect(error.code).toBe("BAD_RESPONSE");
    expect(error.status).toBe(502);
    expect(error.retryAfter).toBeNull();
  });

  it("leaves the response body readable", async () => {
    const response = problem({ type: "about:blank", title: "Not found", status: 404, code: "INDEX_NOT_FOUND" }, 404);
    await apiErrorFromResponse(response);
    await expect(response.json()).resolves.toMatchObject({ code: "INDEX_NOT_FOUND" });
  });
});

describe("unreachableError", () => {
  it("is transient with status 0 and keeps the cause", () => {
    const cause = new TypeError("Failed to fetch");
    const error = unreachableError(cause);
    expect(error.code).toBe("API_UNREACHABLE");
    expect(error.transient).toBe(true);
    expect(error.cause).toBe(cause);
  });
});
