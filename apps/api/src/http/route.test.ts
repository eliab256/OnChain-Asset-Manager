// The route builder through real HTTP requests, with routes defined here and a fake Prisma client: validation,
// envelope, serialization, pagination, chain prefix and errors are the same for every route of the API.
import { Prisma, type PrismaClient } from "@oam/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { numberPaths } from "../../test/helpers/json.js";
import { serve, type TestServer } from "../../test/helpers/http.js";
import { createApp, MAX_BODY_BYTES } from "../app.js";
import { ApiError } from "./problem.js";
import { listRoute, resourceRoute, type RouteDefinition } from "./route.js";
import { addressIn, addressOut, blockNumberString, isoDate, uintString } from "./schemas.js";

const FRONTEND = "http://localhost:5173";
const ADDRESS = "0x5fbdb2315678afecb367f032d93f642f64180aa3";

function fakePrisma(lastBlockNumber: bigint | null = 42n): PrismaClient {
  return {
    // The rate limiter's counters: no row means under every limit.
    $queryRaw: () => Promise.resolve([]),
    // No session row: every cookie is unknown.
    session: { findFirst: () => Promise.resolve(null) },
    checkpoint: { findUnique: () => Promise.resolve(lastBlockNumber === null ? null : { lastBlockNumber }) },
  } as unknown as PrismaClient;
}

const Thing = z.object({
  address: addressOut,
  supply: uintString("Shares, 18 decimals"),
  reserve: uintString("Asset wei"),
  block: blockNumberString,
  createdAt: isoDate,
  logIndex: z.number().int(),
});

/** Rows of the list route, newest first, as a service would return them. */
const ROWS = Array.from({ length: 5 }, (_, i) => ({ block: BigInt(100 - i), logIndex: 0, kind: i % 2 === 0 ? ("MINT" as const) : ("REDEEM" as const) }));
const Row = z.object({ block: blockNumberString, logIndex: z.number().int(), kind: z.enum(["MINT", "REDEEM"]) });

const handlers = { thing: vi.fn() };

const testRoutes: RouteDefinition[] = [
  resourceRoute({
    operationId: "getThing",
    summary: "One thing",
    method: "get",
    path: "/things/:address",
    scope: "chain",
    access: "public",
    params: { address: addressIn },
    query: { kind: z.enum(["MINT", "REDEEM"]).optional() },
    response: Thing,
    handler: (input) => handlers.thing(input) as Promise<z.input<typeof Thing>>,
  }),
  resourceRoute({
    operationId: "postThing",
    summary: "Write a thing",
    method: "post",
    path: "/things",
    scope: "chain",
    access: "signature",
    body: { note: z.string().max(100) },
    response: z.object({ note: z.string() }),
    handler: ({ body }) => Promise.resolve({ note: body.note }),
  }),
  listRoute({
    operationId: "listRows",
    summary: "Rows, newest first",
    method: "get",
    path: "/rows",
    scope: "chain",
    access: "public",
    query: { kind: z.enum(["MINT", "REDEEM"]).optional() },
    item: Row,
    cursorKey: z.object({ block: z.string().regex(/^\d+$/).transform(BigInt), logIndex: z.number().int() }),
    keyOf: (row) => ({ block: row.block.toString(), logIndex: row.logIndex }),
    handler: ({ query }, page) =>
      Promise.resolve(
        ROWS.filter((row) => query.kind === undefined || row.kind === query.kind)
          .filter((row) => page.after === undefined || row.block < page.after.block)
          .slice(0, page.take),
      ),
  }),
  resourceRoute({
    operationId: "getPing",
    summary: "A global route",
    method: "get",
    path: "/ping",
    scope: "global",
    access: "public",
    response: z.object({ pong: z.literal(true) }),
    handler: () => Promise.resolve({ pong: true as const }),
  }),
];

let server: TestServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.restoreAllMocks();
  handlers.thing.mockReset();
});

async function start(prisma = fakePrisma()): Promise<TestServer> {
  server = await serve(createApp({ prisma, chains: new Map(), frontendOrigin: FRONTEND, routes: testRoutes }));
  return server;
}

async function problem(res: Response): Promise<{ status: number; code: string; errors?: { location: string; path: string }[]; detail?: string }> {
  expect(res.headers.get("content-type")).toContain("application/problem+json");
  return (await res.json()) as { status: number; code: string };
}

describe("resource route", () => {
  it("answers { data, meta } with every amount, block and date as a string", async () => {
    handlers.thing.mockResolvedValue({
      address: ADDRESS,
      supply: new Prisma.Decimal("1000000000000000000000000"),
      reserve: 2n ** 70n,
      block: 26_178_000n,
      createdAt: new Date(Date.UTC(2026, 11, 6)),
      logIndex: 3,
    });
    const { request } = await start();

    const res = await request(`/v1/31337/things/${ADDRESS}`);
    const json = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(json).toEqual({
      data: {
        address: ADDRESS,
        supply: "1000000000000000000000000",
        reserve: (2n ** 70n).toString(),
        block: "26178000",
        createdAt: "2026-12-06T00:00:00.000Z",
        logIndex: 3,
      },
      meta: { chainId: 31337, indexedBlock: "42" },
    });
    // The only JSON numbers are small integers: no amount in wei, no block number.
    expect(numberPaths(json)).toEqual(["data.logIndex", "meta.chainId"]);
  });

  it("passes the parsed input: a checksummed address arrives lowercase", async () => {
    handlers.thing.mockRejectedValue(new ApiError("INDEX_NOT_FOUND", "No Index at this address"));
    const { request } = await start();

    const res = await request("/v1/31337/things/0x5FbDB2315678afecb367f032d93F642f64180aa3?kind=MINT");

    expect(handlers.thing).toHaveBeenCalledWith({ params: { address: ADDRESS }, query: { kind: "MINT" }, body: undefined });
    expect(res.status).toBe(404);
    expect(await problem(res)).toMatchObject({ code: "INDEX_NOT_FOUND", detail: "No Index at this address", type: "about:blank" });
  });

  it("gives indexedBlock null before the indexer wrote any block", async () => {
    handlers.thing.mockResolvedValue({ address: ADDRESS, supply: 0n, reserve: 0n, block: 1n, createdAt: new Date(0), logIndex: 0 });
    const { request } = await start(fakePrisma(null));

    expect(((await (await request(`/v1/31337/things/${ADDRESS}`)).json()) as { meta: unknown }).meta).toEqual({ chainId: 31337, indexedBlock: null });
  });

  it("lists every wrong field at once, unknown parameters included", async () => {
    const { request } = await start();

    const res = await request("/v1/31337/things/0x123?kind=BURN&color=red");
    const body = await problem(res);

    expect(res.status).toBe(400);
    expect(body.code).toBe("VALIDATION_FAILED");
    expect(body.errors?.map((e) => `${e.location}:${e.path}`)).toEqual(["params:address", "query:kind", "query:color"]);
    expect(handlers.thing).not.toHaveBeenCalled();
  });

  it("refuses a repeated single-valued parameter instead of picking one value", async () => {
    const { request } = await start();

    expect((await request(`/v1/31337/things/${ADDRESS}?kind=MINT&kind=REDEEM`)).status).toBe(400);
  });

  it("answers 500 INTERNAL_ERROR without the cause, and logs the cause with the stack", async () => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => logged.push(line));
    handlers.thing.mockRejectedValue(new Error('relation "Index" does not exist: SELECT * FROM "Index"'));
    const { request } = await start();

    const res = await request(`/v1/31337/things/${ADDRESS}?kind=MINT`);
    const text = await res.text();

    expect(res.status).toBe(500);
    expect(JSON.parse(text)).toMatchObject({ code: "INTERNAL_ERROR", status: 500 });
    expect(text).not.toContain("SELECT");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("SELECT");
    expect(logged[0]).toContain('"stack"');
    expect(logged[0]).not.toContain("kind=MINT");
  });

  it("answers 500 when a service returns something its schema does not describe (a JS number for an amount)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    handlers.thing.mockResolvedValue({ address: ADDRESS, supply: 1, reserve: 0n, block: 1n, createdAt: new Date(0), logIndex: 0 });
    const { request } = await start();

    expect((await problem(await request(`/v1/31337/things/${ADDRESS}`))).code).toBe("INTERNAL_ERROR");
  });
});

describe("errors already classified by Express", () => {
  it("answers 400 BAD_REQUEST to a path with broken percent-encoding, logged as a warn without stack", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => lines.push(line));
    const { request } = await start();

    const res = await request("/v1/31337/things/%E0");

    expect(res.status).toBe(400);
    expect((await problem(res)).code).toBe("BAD_REQUEST");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ level: "warn", message: "bad request", error: "URIError" });
    expect(lines[0]).not.toContain("stack");
    expect(handlers.thing).not.toHaveBeenCalled();
  });
});

describe("chain prefix and unknown routes", () => {
  it.each([
    ["/v1/1/things/" + ADDRESS, 404, "CHAIN_NOT_SUPPORTED"],
    ["/v1/abc/things/" + ADDRESS, 404, "ROUTE_NOT_FOUND"],
    ["/v1/31337/nothing", 404, "ROUTE_NOT_FOUND"],
    ["/nothing", 404, "ROUTE_NOT_FOUND"],
  ])("%s answers %i %s", async (path, status, code) => {
    const { request } = await start();

    const res = await request(path);

    expect(res.status).toBe(status);
    expect((await problem(res)).code).toBe(code);
  });

  it("serves a global route under /v1 without reading it as a chain id, with an empty meta", async () => {
    const { request } = await start();

    expect(await (await request("/v1/ping")).json()).toEqual({ data: { pong: true }, meta: {} });
  });

  it("serves the same route on the fork chain id", async () => {
    const { request } = await start();

    expect(((await (await request("/v1/31338/rows?limit=1")).json()) as { meta: unknown }).meta).toEqual({ chainId: 31338, indexedBlock: "42" });
  });
});

describe("body", () => {
  const post = (body: string, contentType = "application/json") => ({ method: "POST", headers: { "content-type": contentType }, body });

  it("accepts a JSON body that matches the schema", async () => {
    const { request } = await start();

    const res = await request("/v1/31337/things", post(JSON.stringify({ note: "hi" })));

    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: unknown }).data).toEqual({ note: "hi" });
  });

  it.each([
    ["a form body", "note=hi", "application/x-www-form-urlencoded", 415, "UNSUPPORTED_MEDIA_TYPE"],
    ["plain text", "hi", "text/plain", 415, "UNSUPPORTED_MEDIA_TYPE"],
    ["broken JSON", "{", "application/json", 400, "VALIDATION_FAILED"],
    ["an unknown field", JSON.stringify({ note: "hi", admin: true }), "application/json", 400, "VALIDATION_FAILED"],
    ["a body over the limit", JSON.stringify({ note: "x".repeat(MAX_BODY_BYTES) }), "application/json", 413, "PAYLOAD_TOO_LARGE"],
  ])("refuses %s", async (_label, body, contentType, status, code) => {
    const { request } = await start();

    const res = await request("/v1/31337/things", post(body, contentType));

    expect(res.status).toBe(status);
    expect((await problem(res)).code).toBe(code);
  });
});

describe("list route", () => {
  type Page = { data: { block: string; kind: string }[]; page: { nextCursor: string | null } };

  it("walks every row once with the cursor, and gives null on the last page", async () => {
    const { request } = await start();
    const blocks: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor === null ? "limit=2" : `limit=2&cursor=${cursor}`;
      const body = (await (await request(`/v1/31337/rows?${query}`)).json()) as Page;
      blocks.push(...body.data.map((row) => row.block));
      cursor = body.page.nextCursor;
      pages += 1;
    } while (cursor !== null);

    expect(blocks).toEqual(["100", "99", "98", "97", "96"]);
    expect(pages).toBe(3);
  });

  it("gives no next page when the rows fit exactly", async () => {
    const { request } = await start();

    expect(((await (await request("/v1/31337/rows?limit=5")).json()) as Page).page.nextCursor).toBeNull();
  });

  it("uses the default limit of 50", async () => {
    const { request } = await start();

    expect(((await (await request("/v1/31337/rows")).json()) as Page).data).toHaveLength(5);
  });

  it.each([["limit=0"], ["limit=201"], ["limit=abc"], ["limit=1.5"]])("refuses %s", async (query) => {
    const { request } = await start();

    expect((await problem(await request(`/v1/31337/rows?${query}`))).code).toBe("VALIDATION_FAILED");
  });

  it("refuses a cursor used with other filters, on another chain, or tampered with: 400, never 500", async () => {
    const { request } = await start();
    const first = (await (await request("/v1/31337/rows?limit=1&kind=MINT")).json()) as Page;
    const cursor = first.page.nextCursor ?? "";

    for (const path of [
      `/v1/31337/rows?limit=1&kind=REDEEM&cursor=${cursor}`,
      `/v1/31337/rows?limit=1&cursor=${cursor}`,
      `/v1/31338/rows?limit=1&kind=MINT&cursor=${cursor}`,
      `/v1/31337/rows?limit=1&kind=MINT&cursor=${cursor.slice(0, -3)}`,
      "/v1/31337/rows?limit=1&kind=MINT&cursor=garbage",
    ]) {
      const res = await request(path);
      expect(res.status, path).toBe(400);
      expect((await problem(res)).code, path).toBe("INVALID_CURSOR");
    }
    // The cursor still works with the filters it was made with.
    expect((await request(`/v1/31337/rows?limit=1&kind=MINT&cursor=${cursor}`)).status).toBe(200);
  });
});

describe("session and Origin", () => {
  const sessionRoutes: RouteDefinition[] = [
    resourceRoute({
      operationId: "getSecret",
      summary: "Personal",
      method: "get",
      path: "/me/secret",
      scope: "chain",
      access: "session",
      response: z.object({ address: z.string() }),
      handler: (_input, ctx) => Promise.resolve({ address: ctx.session?.address ?? "" }),
    }),
    resourceRoute({
      operationId: "deleteSecret",
      summary: "A session write without a body",
      method: "delete",
      path: "/me/secret",
      scope: "chain",
      access: "session",
      response: z.null(),
      handler: () => Promise.resolve(null),
    }),
    resourceRoute({
      operationId: "postLogin",
      summary: "A public write that checks the Origin",
      method: "post",
      path: "/login",
      scope: "global",
      access: "public",
      checkOrigin: true,
      body: { note: z.string() },
      response: z.object({ ok: z.literal(true) }),
      handler: () => Promise.resolve({ ok: true as const }),
    }),
  ];

  async function startWith(routes: RouteDefinition[]): Promise<TestServer> {
    server = await serve(createApp({ prisma: fakePrisma(), chains: new Map(), frontendOrigin: FRONTEND, routes }));
    return server;
  }

  it("answers 401 SESSION_REQUIRED on a session route without a valid cookie", async () => {
    const { request } = await startWith(sessionRoutes);

    for (const cookie of [undefined, "__Host-oam_session=short", `__Host-oam_session=${"a".repeat(43)}`]) {
      const res = await request("/v1/31337/me/secret", cookie === undefined ? {} : { headers: { cookie } });
      expect(res.status).toBe(401);
      expect((await problem(res)).code).toBe("SESSION_REQUIRED");
    }
  });

  it("checks the Origin on a session write even without a body, before the session", async () => {
    const { request } = await startWith(sessionRoutes);

    for (const headers of [{}, { origin: "https://evil.example" }]) {
      const res = await request("/v1/31337/me/secret", { method: "DELETE", headers });
      expect(res.status).toBe(403);
      expect((await problem(res)).code).toBe("ORIGIN_FORBIDDEN");
    }
    // From the front-end the Origin passes, and the missing session is what stops it.
    expect((await problem(await request("/v1/31337/me/secret", { method: "DELETE", headers: { origin: FRONTEND } }))).code).toBe("SESSION_REQUIRED");
  });

  it("checks the Origin of a public route that asks for it", async () => {
    const { request } = await startWith(sessionRoutes);
    const post = (origin?: string) =>
      request("/v1/login", { method: "POST", headers: { "content-type": "application/json", ...(origin === undefined ? {} : { origin }) }, body: JSON.stringify({ note: "x" }) });

    expect((await post()).status).toBe(403);
    expect((await post("http://localhost:5174")).status).toBe(403);
    expect((await post(FRONTEND)).status).toBe(200);
  });
});
