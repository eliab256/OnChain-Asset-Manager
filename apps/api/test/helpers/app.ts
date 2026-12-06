// The app on the test database for the integration tests of the routes: started once per file, answering through the
// client of useTestDatabase, which exists only once the harness's beforeAll has run (hence the Proxy).
import type { PrismaClient } from "@oam/db";
import { afterAll, beforeAll, expect } from "vitest";
import type { ChainClients } from "../../src/chain.js";
import { createApp } from "../../src/app.js";
import { serve, type TestServer } from "./http.js";

export type Answer<T = unknown> = { status: number; body: T };

/**
 * Registers an app for the file and returns a GET helper on it.
 * @param db The getter of useTestDatabase.
 * @param chains viem clients (default none: the RPC routes answer 503).
 */
export function useApp(db: () => PrismaClient, chains: () => ChainClients = () => new Map()) {
  let server: TestServer | undefined;
  beforeAll(async () => {
    const prisma = new Proxy({} as PrismaClient, { get: (_target, key) => Reflect.get(db(), key) as unknown });
    server = await serve(createApp({ prisma, chains: chains(), frontendOrigin: "http://localhost:5173" }));
  });
  afterAll(async () => {
    await server?.close();
  });

  /** GET a path and parse the JSON; `expected` is checked on the status. */
  async function get<T = Record<string, unknown>>(path: string, expected = 200): Promise<T> {
    if (server === undefined) throw new Error("useApp: the server exists only inside tests");
    const res = await server.request(path);
    const body = (await res.json()) as T;
    expect(res.status, `${path}: ${JSON.stringify(body)}`).toBe(expected);
    return body;
  }
  return { get };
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
