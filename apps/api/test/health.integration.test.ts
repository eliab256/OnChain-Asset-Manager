// The probes against a real Postgres, and the real entry point (src/index.ts) as a child process: startup checks,
// listening, readiness, clean stop on SIGTERM and exit code of a failed startup.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { createPrismaClient, type PrismaClient } from "@oam/db";
import { logger, startServiceProcess, type ServiceProcess } from "@oam/node-utils";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { testDatabaseUrl } from "./helpers/env.js";
import { closedPort, serve } from "./helpers/http.js";

const API_DIR = fileURLToPath(new URL("../", import.meta.url));

describe("/readyz on a real database", () => {
  let prisma: PrismaClient;
  beforeAll(() => {
    prisma = createPrismaClient(testDatabaseUrl());
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("is ready when Postgres answers", async () => {
    const server = await serve(createApp({ prisma, chains: new Map(), frontendOrigin: "http://localhost:5173" }));
    try {
      const res = await server.request("/readyz");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "ready", database: "ok", draining: false });
    } finally {
      await server.close();
    }
  });

  it("answers 503 when nobody listens on the database port", async () => {
    const down = createPrismaClient(`postgresql://oam:oam@127.0.0.1:${await closedPort()}/oam_test`);
    const server = await serve(createApp({ prisma: down, chains: new Map(), frontendOrigin: "http://localhost:5173" }));
    try {
      const res = await server.request("/readyz");
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ status: "not_ready", database: "unreachable", draining: false });
    } finally {
      await server.close();
      await down.$disconnect();
    }
  });

  it("answers 503 DB_UNAVAILABLE with Retry-After on /v1 when the database is down, with at most one warn and no error in the log", async () => {
    const down = createPrismaClient(`postgresql://oam:oam@127.0.0.1:${await closedPort()}/oam_test`);
    const server = await serve(createApp({ prisma: down, chains: new Map(), frontendOrigin: "http://localhost:5173" }));
    const warn = vi.spyOn(logger, "warn");
    const error = vi.spyOn(logger, "error");
    try {
      // The rate limiter is the first query of every /v1 request (a raw query), the route's own a Prisma model query.
      for (const path of ["/v1/31337/indexes", "/v1/session", "/v1/31337/indexes"]) {
        const res = await server.request(path);
        expect(res.status, path).toBe(503);
        expect(res.headers.get("retry-after")).toBe("5");
        expect(((await res.json()) as { code: string }).code).toBe("DB_UNAVAILABLE");
      }
      expect(error).not.toHaveBeenCalled();
      expect(warn.mock.calls.filter(([message]) => message.startsWith("database unavailable")).length).toBeLessThanOrEqual(1);
    } finally {
      warn.mockRestore();
      error.mockRestore();
      await server.close();
      await down.$disconnect();
    }
  });
});

/** A JSON-RPC endpoint that answers every eth_chainId with `chainId`: an RPC_URL_<chainId> pointing at the wrong chain. */
async function fakeRpc(chainId: number): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      const { id } = JSON.parse(body) as { id: number };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: `0x${chainId.toString(16)}` }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

describe("the API process", () => {
  let api: ServiceProcess | undefined;
  afterEach(async () => {
    await api?.stop("SIGKILL");
    api = undefined;
  });

  function startApi(env: Record<string, string>): ServiceProcess {
    api = startServiceProcess({ name: "api", cwd: API_DIR, entry: "src/index.ts", env });
    return api;
  }

  it("starts with an unreachable RPC, answers the probes and stops cleanly on SIGTERM", async () => {
    const port = await closedPort();
    const process = startApi({
      PORT: String(port),
      DATABASE_URL: testDatabaseUrl(),
      RPC_URL_31337: `http://127.0.0.1:${await closedPort()}`,
      RPC_URL_31338: "",
    });

    await process.waitFor("listening");
    expect(process.lines.find((l) => l.message.startsWith("rpc unreachable at startup"))?.chainId).toBe(31337);
    expect(process.lines.find((l) => l.message.startsWith("chains without RPC"))?.chainIds).toBe("31338");

    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(200);

    expect(await process.stop("SIGTERM")).toBe(0);
    expect(process.lines.map((l) => l.message)).toContain("api stopped cleanly");
  });

  it("refuses to start when an RPC serves another chain", async () => {
    const rpc = await fakeRpc(1);
    try {
      const process = startApi({ PORT: String(await closedPort()), DATABASE_URL: testDatabaseUrl(), RPC_URL_31337: rpc.url });

      const line = await process.waitFor("api stopped");
      expect(String(line.error)).toContain("RPC_URL_31337");
      expect(String(line.error)).toContain("serves chain 1");
      expect(await process.exitCode()).toBe(1);
    } finally {
      await rpc.close();
    }
  });

  it("refuses to start with an invalid configuration, listing every problem", async () => {
    const process = startApi({ PORT: "http", DATABASE_URL: "", RPC_URL_31337: "" });

    const line = await process.waitFor("api stopped");
    expect(String(line.error)).toContain("PORT=http must be a positive integer");
    expect(String(line.error)).toContain("DATABASE_URL is missing");
    expect(await process.exitCode()).toBe(1);
  });
});
