import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiError } from "./errors";

// client.ts reads VITE_API_URL and openapi-fetch takes globalThis.fetch when the client is created: stub both, then
// import a fresh copy.
async function load(fetchMock: typeof fetch, apiUrl = "") {
  vi.resetModules();
  vi.stubEnv("VITE_API_URL", apiUrl);
  vi.stubGlobal("fetch", fetchMock);
  return import("./client");
}

function lastRequest(fetchMock: ReturnType<typeof vi.fn>): Request {
  const [input] = fetchMock.mock.lastCall as [Request];
  return input;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("apiClient", () => {
  it("defaults to the local API, sends the session cookie and returns the data of a 2xx", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(Response.json({ ok: true })));
    const { API_URL, apiClient } = await load(fetchMock);
    expect(API_URL).toBe("http://localhost:3001");
    const { data } = await apiClient.GET("/v1/session");
    expect(data).toEqual({ ok: true });
    const request = lastRequest(fetchMock);
    expect(request.url).toBe("http://localhost:3001/v1/session");
    expect(request.credentials).toBe("include");
  });

  it("drops trailing slashes from VITE_API_URL", async () => {
    const { API_URL } = await load(vi.fn(), "https://api.example.org///");
    expect(API_URL).toBe("https://api.example.org");
  });

  it("turns a problem+json answer into an ApiError", async () => {
    const problem = { type: "about:blank", title: "Too many requests", status: 429, code: "RATE_LIMITED" };
    const fetchMock = vi.fn(() =>
      Promise.resolve(Response.json(problem, { status: 429, headers: { "Content-Type": "application/problem+json", "Retry-After": "7" } })),
    );
    const { apiClient } = await load(fetchMock);
    const error = (await apiClient.GET("/v1/session").catch((e: unknown) => e)) as ApiError;
    expect(error.name).toBe("ApiError");
    expect(error).toMatchObject({ status: 429, code: "RATE_LIMITED", retryAfter: 7, transient: true });
  });

  it("turns a non-JSON error page into BAD_RESPONSE", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response("<html>bad gateway</html>", { status: 502 })));
    const { apiClient } = await load(fetchMock);
    const error = (await apiClient.GET("/v1/session").catch((e: unknown) => e)) as ApiError;
    expect(error).toMatchObject({ name: "ApiError", status: 502, code: "BAD_RESPONSE" });
  });

  it("turns a network failure into API_UNREACHABLE, keeping the cause", async () => {
    const cause = new TypeError("Failed to fetch");
    const { apiClient } = await load(vi.fn(() => Promise.reject(cause)));
    const error = (await apiClient.GET("/v1/session").catch((e: unknown) => e)) as ApiError & { cause: unknown };
    expect(error).toMatchObject({ name: "ApiError", status: 0, code: "API_UNREACHABLE", transient: true });
    expect(error.cause).toBe(cause);
  });
});
