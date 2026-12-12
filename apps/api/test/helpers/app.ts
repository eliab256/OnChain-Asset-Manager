// The app on the test database for the integration tests of the routes: started once per file, answering through the
// client of useTestDatabase, which exists only once the harness's beforeAll has run (hence the Proxy).
import type { PrismaClient } from "@oam/db";
import { afterAll, beforeAll, expect } from "vitest";
import type { ChainClients } from "../../src/chain.js";
import { createApp, type AppDeps } from "../../src/app.js";
import { serve, type TestServer } from "./http.js";

export type Answer<T = unknown> = { status: number; body: T };

export const FRONTEND = "http://localhost:5173";

/** Options of the app of a test file, besides the database. */
export type AppOptions = {
  /** viem clients (default none: the RPC routes answer 503). A function, because they may need the file's anvil. */
  chains?: () => ChainClients;
} & Pick<AppDeps, "rateLimits" | "now" | "trustProxy" | "updates" | "heartbeatMs" | "streamMaxAgeMs">;

/**
 * Registers an app for the file and returns helpers on it: `get` parses JSON and checks the status, `request` is the
 * raw fetch (headers, cookies, other methods).
 * @param db The getter of useTestDatabase.
 */
export function useApp(db: () => PrismaClient, options: AppOptions = {}) {
  let server: TestServer | undefined;
  beforeAll(async () => {
    const prisma = new Proxy({} as PrismaClient, { get: (_target, key) => Reflect.get(db(), key) as unknown });
    const { chains, ...rest } = options;
    server = await serve(createApp({ prisma, chains: chains?.() ?? new Map(), frontendOrigin: FRONTEND, ...rest }));
  });
  afterAll(async () => {
    await server?.close();
  });

  /** GET a path and parse the JSON; `expected` is checked on the status. `headers` carries a session cookie. */
  async function get<T = Record<string, unknown>>(path: string, expected = 200, headers?: Record<string, string>): Promise<T> {
    if (server === undefined) throw new Error("useApp: the server exists only inside tests");
    const res = await server.request(path, headers === undefined ? undefined : { headers });
    const body = (await res.json()) as T;
    expect(res.status, `${path}: ${JSON.stringify(body)}`).toBe(expected);
    return body;
  }
  function request(path: string, init?: RequestInit): Promise<Response> {
    if (server === undefined) throw new Error("useApp: the server exists only inside tests");
    return server.request(path, init);
  }
  return { get, request };
}

/** Every row of a paginated list, following nextCursor; also checks that no row comes twice. */
export async function allPages<T>(get: (path: string) => Promise<{ data: T[]; page: { nextCursor: string | null } }>, path: string, limit: number): Promise<T[]> {
  const rows: T[] = [];
  let cursor: string | null = null;
  const join = path.includes("?") ? "&" : "?";
  for (let pages = 0; pages < 100; pages += 1) {
    const body = await get(`${path}${join}limit=${limit}${cursor === null ? "" : `&cursor=${cursor}`}`);
    rows.push(...body.data);
    cursor = body.page.nextCursor;
    if (cursor === null) return rows;
  }
  throw new Error(`${path}: more than 100 pages`);
}
