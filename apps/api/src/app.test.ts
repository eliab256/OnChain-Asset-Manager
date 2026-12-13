// The probes with a fake Prisma client: no database, only what the routes do with the answer of the query.
import type { PrismaClient } from "@oam/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serve, type TestServer } from "../test/helpers/http.js";
import { createApp, type AppDeps } from "./app.js";

function fakePrisma(queryRaw: () => Promise<unknown>): PrismaClient {
  return { $queryRaw: queryRaw } as unknown as PrismaClient;
}

let server: TestServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.restoreAllMocks();
});

async function start(deps: Partial<AppDeps> & Pick<AppDeps, "prisma">): Promise<TestServer> {
  server = await serve(createApp({ chains: new Map(), frontendOrigin: "http://localhost:5173", ...deps }));
  return server;
}

describe("/healthz", () => {
  it("answers ok without touching the database", async () => {
    const queryRaw = vi.fn(() => Promise.reject(new Error("must not be called")));
    const { request } = await start({ prisma: fakePrisma(queryRaw) });

    const res = await request("/healthz");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("does not say it is Express", async () => {
    const { request } = await start({ prisma: fakePrisma(() => Promise.resolve([])) });

    expect((await request("/healthz")).headers.get("x-powered-by")).toBeNull();
  });
});

describe("every answer", () => {
  it("is not cacheable, not sniffable and not renderable as a page, including a 404", async () => {
    const { request } = await start({ prisma: fakePrisma(() => Promise.resolve([])) });

    const res = await request("/no-such-route");

    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");
  });

  it("ignores X-Forwarded-For unless TRUST_PROXY says there is a proxy", () => {
    expect(createApp({ prisma: fakePrisma(() => Promise.resolve([])), chains: new Map(), frontendOrigin: "http://localhost:5173" }).get("trust proxy")).toBe(0);
    expect(createApp({ prisma: fakePrisma(() => Promise.resolve([])), chains: new Map(), frontendOrigin: "http://localhost:5173", trustProxy: 1 }).get("trust proxy")).toBe(1);
  });
});

describe("/readyz", () => {
  it("is ready when the database answers", async () => {
    const { request } = await start({ prisma: fakePrisma(() => Promise.resolve([{ "?column?": 1 }])) });

    const res = await request("/readyz");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ready", database: "ok", draining: false });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("answers 503 when the query fails, and keeps the error out of the answer", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { request } = await start({
      prisma: fakePrisma(() => Promise.reject(new Error("connect ECONNREFUSED postgresql://oam:pw@db:5432/oam"))),
    });

    const res = await request("/readyz");
    const text = await res.text();

    expect(res.status).toBe(503);
    expect(JSON.parse(text)).toEqual({ status: "not_ready", database: "unreachable", draining: false });
    expect(text).not.toContain("ECONNREFUSED");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("readiness: database unreachable"));
  });

  it("answers 503 within the time limit when the database hangs", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { request } = await start({ prisma: fakePrisma(() => new Promise(() => undefined)), dbCheckTimeoutMs: 50 });

    const res = await request("/readyz");

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "not_ready", database: "timeout", draining: false });
  });

  it("answers 503 while draining, even with the database up", async () => {
    const shutdown = new AbortController();
    shutdown.abort();
    const { request } = await start({ prisma: fakePrisma(() => Promise.resolve([])), shutdown: shutdown.signal });

    const res = await request("/readyz");

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "not_ready", database: "ok", draining: true });
  });
});
