import type { PrismaClient } from "@oam/db";
import { afterEach, describe, expect, it } from "vitest";
import { serve, type TestServer } from "../../test/helpers/http.js";
import { createApp } from "../app.js";

const FRONTEND = "http://localhost:5173";
const prisma = { $queryRaw: () => Promise.resolve([]) } as unknown as PrismaClient;

let server: TestServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function start(): Promise<TestServer> {
  server = await serve(createApp({ prisma, chains: new Map(), frontendOrigin: FRONTEND }));
  return server;
}

describe("CORS", () => {
  it("lets the front-end read the answer with credentials", async () => {
    const { request } = await start();

    const res = await request("/healthz", { headers: { origin: FRONTEND } });

    expect(res.headers.get("access-control-allow-origin")).toBe(FRONTEND);
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
    // Retry-After of a 429 is not CORS-safelisted: without this the front-end reads null.
    expect(res.headers.get("access-control-expose-headers")).toBe("Retry-After");
    expect(res.headers.get("vary")).toContain("Origin");
  });

  it.each([["https://evil.example"], ["http://localhost:5174"], ["null"]])("gives no CORS header to %s", async (origin) => {
    const { request } = await start();

    const res = await request("/healthz", { headers: { origin } });

    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("access-control-expose-headers")).toBeNull();
    expect(res.headers.get("vary")).toContain("Origin");
  });

  it("answers the front-end's preflight with the methods and the JSON header", async () => {
    const { request } = await start();

    const res = await request("/v1/31337/anything", {
      method: "OPTIONS",
      headers: { origin: FRONTEND, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
    });

    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-methods")).toBe("GET, POST, DELETE");
    expect(res.headers.get("access-control-allow-headers")).toBe("Content-Type");
  });

  it("answers another origin's preflight without permissions, so its browser never sends the request", async () => {
    const { request } = await start();

    const res = await request("/v1/31337/anything", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
    });

    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(res.headers.get("access-control-allow-methods")).toBeNull();
  });
});
