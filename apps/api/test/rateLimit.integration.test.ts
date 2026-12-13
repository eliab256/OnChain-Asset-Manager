// The rate limit on Postgres (api.md §7, "Access"; roadmap step 10): the three windows, the client key behind a proxy
// and for IPv6, the reset after a minute, and counters shared by two API instances on the same database.
import type { PrismaClient } from "@oam/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { hashToken, SESSION_COOKIE } from "../src/http/session.js";
import { FRONTEND, useApp } from "./helpers/app.js";
import { useTestDatabase } from "./helpers/db.js";
import { serve, type TestServer } from "./helpers/http.js";

const MINUTE = 60_000;
/** A fixed clock inside one window: the tests move it by hand. */
let clock = Date.UTC(2026, 11, 6, 12, 0, 10);
const now = () => new Date(clock);
const limits = { global: 8, client: 3, network: 5, nonce: 2, verify: 2, costWrite: 2, multisigSignature: 2 };
const ip = (address: string) => ({ headers: { "x-forwarded-for": address } });

describe("rate limit", () => {
  const db = useTestDatabase();
  const { request } = useApp(db, { rateLimits: limits, now, trustProxy: 1 });

  async function statuses(path: string, from: string, times: number): Promise<number[]> {
    const result: number[] = [];
    for (let i = 0; i < times; i += 1) result.push((await request(path, ip(from))).status);
    return result;
  }

  it("refuses a client past its limit with 429 and Retry-After until the end of the window, then lets it in again", async () => {
    clock = Date.UTC(2026, 11, 6, 12, 0, 10);

    expect(await statuses("/v1/session", "203.0.113.1", 4)).toEqual([200, 200, 200, 429]);
    const refused = await request("/v1/session", ip("203.0.113.1"));
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("50");
    expect(((await refused.json()) as { code: string }).code).toBe("RATE_LIMITED");
    // Another client is not affected.
    expect((await request("/v1/session", ip("203.0.113.2"))).status).toBe(200);

    clock += MINUTE;
    expect((await request("/v1/session", ip("203.0.113.1"))).status).toBe(200);
  });

  it("counts every address of an IPv6 /64 as one client", async () => {
    clock = Date.UTC(2026, 11, 6, 13, 0, 0);

    const seen = [];
    for (const suffix of ["1", "2", "abcd", "ffff:ffff:ffff:ffff"]) seen.push((await request("/v1/session", ip(`2001:db8:1:2:${suffix.includes(":") ? suffix : `0:0:0:${suffix}`}`))).status);

    expect(seen).toEqual([200, 200, 200, 429]);
    expect((await request("/v1/session", ip("2001:db8:1:3::1"))).status).toBe(200);
  });

  it("counts the /64s of one IPv6 /48 together: a customer with many /64s is still one customer", async () => {
    clock = Date.UTC(2026, 11, 6, 13, 30, 0);

    // Five different /64 of 2001:db8:7::/48, one request each: under the client limit, at the network limit.
    const seen = [];
    for (let i = 0; i < 6; i += 1) seen.push((await request("/v1/session", ip(`2001:db8:7:${i}::1`))).status);

    expect(seen).toEqual([200, 200, 200, 200, 200, 429]);
    expect((await request("/v1/session", ip("2001:db8:8::1"))).status).toBe(200);
  });

  it("limits the SIWE verifications of a client on their own", async () => {
    clock = Date.UTC(2026, 11, 6, 13, 45, 0);
    const verify = () =>
      request("/v1/siwe/verify", { method: "POST", headers: { "content-type": "application/json", origin: FRONTEND, "x-forwarded-for": "192.0.2.77" }, body: JSON.stringify({ message: "x", signature: "0x00" }) });

    // The first two reach the route (and are refused there: not an EIP-4361 message); the third stops at the limit.
    const statuses = [(await verify()).status, (await verify()).status, (await verify()).status];

    expect(statuses).toEqual([400, 400, 429]);
  });

  it("stops everyone together past the global limit", async () => {
    clock = Date.UTC(2026, 11, 6, 14, 0, 0);
    const seen = [];
    for (let i = 0; i < 9; i += 1) seen.push((await request("/v1/session", ip(`198.51.100.${i}`))).status);

    expect(seen).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 429]);
  });

  it("allows fewer nonces than requests, and the nonce limit does not block the other routes", async () => {
    clock = Date.UTC(2026, 11, 6, 15, 0, 0);

    expect(await statuses("/v1/siwe/nonce", "192.0.2.9", 3)).toEqual([200, 200, 429]);
    // The third nonce request counted for the client too (3 of 3): one more request is over the client limit.
    expect((await request("/v1/session", ip("192.0.2.9"))).status).toBe(429);
    expect(await db().siweNonce.count()).toBe(2);
  });

  it("gives no nonce to another spelling of the path, so the nonce limit cannot be skipped", async () => {
    clock = Date.UTC(2026, 11, 6, 15, 30, 0);

    // Each spelling would be a fresh counter if the router accepted it: it reaches no route instead.
    const spellings = ["/v1/SIWE/Nonce", "/v1/siwe/nonce/", "/v1/Siwe/nonce"];
    const seen = [];
    for (const path of spellings) seen.push((await request(path, ip("192.0.2.11"))).status);

    expect(seen).toEqual([404, 404, 404]);
    expect(await db().siweNonce.count()).toBe(0);
  });

  it("limits the writes that take the cost lock per client, before the handler reads the body", async () => {
    clock = Date.UTC(2026, 11, 6, 16, 30, 0);
    const link = () => request("/v1/wallet-links", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "192.0.2.40" }, body: JSON.stringify({}) });

    // The first two reach the route (and are refused there: no wallets); the third stops at the costWrite limit.
    const seen = [(await link()).status, (await link()).status];
    const refused = await link();

    expect([...seen, refused.status]).toEqual([400, 400, 429]);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(((await refused.json()) as { detail: string }).detail).toContain("the writes that recompute personal costs");
  });

  it("limits them per session wallet too, across clients, and a write refused for its Origin spends nothing", async () => {
    clock = Date.UTC(2026, 11, 6, 16, 45, 0);
    const wallet = "0x00000000000000000000000000000000000000c1";
    const token = "a".repeat(43);
    await db().session.create({ data: { tokenHash: hashToken(token), address: wallet, chainId: 31337, issuedAt: now(), expiresAt: new Date(clock + MINUTE * 60), lastSeenAt: now() } });
    const unlink = (from: string, origin: string | null = FRONTEND) =>
      request(`/v1/me/wallets/${wallet}`, { method: "DELETE", headers: { cookie: `${SESSION_COOKIE}=${token}`, "x-forwarded-for": from, ...(origin === null ? {} : { origin }) } });

    // Without the front-end's Origin: 403 before the limiter, so the wallet's quota stays whole.
    expect((await unlink("192.0.2.50", null)).status).toBe(403);
    expect((await unlink("192.0.2.50", "https://evil.example")).status).toBe(403);
    // A wallet alone changes nothing and answers 200; the third write, from a third client, is over the wallet's limit.
    const seen = [(await unlink("192.0.2.51")).status, (await unlink("192.0.2.52")).status, (await unlink("192.0.2.53")).status];

    expect(seen).toEqual([200, 200, 429]);
  });

  it("limits the MultiSig signatures per client, on a chain path", async () => {
    clock = Date.UTC(2026, 11, 6, 16, 50, 0);
    const sign = () =>
      request("/v1/31337/multisig/transactions/0/signatures", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "192.0.2.60" }, body: JSON.stringify({}) });

    // The first two reach the route (and are refused there: no signer); the third stops at the limit.
    expect([(await sign()).status, (await sign()).status, (await sign()).status]).toEqual([400, 400, 429]);
  });

  it("does not limit the probes, which are outside /v1", async () => {
    clock = Date.UTC(2026, 11, 6, 16, 0, 0);

    expect(await statuses("/healthz", "192.0.2.10", 6)).toEqual([200, 200, 200, 200, 200, 200]);
  });
});

describe("per-route limits of an IPv6 /48", () => {
  // Generous generic limits, so only the per-route counters (2 per client, 2 × NETWORK_ROUTE_FACTOR per /48) answer.
  const wide = { global: 1000, client: 100, network: 1000, nonce: 2, verify: 2, costWrite: 2, multisigSignature: 2 };
  const db = useTestDatabase();
  const { request } = useApp(db, { rateLimits: wide, now, trustProxy: 1 });
  const from = (prefix: string, i: number) => ({ "x-forwarded-for": `${prefix}:${i.toString(16)}::1` });

  it("counts the nonces of every /64 of a /48 together, at five times the per-client limit", async () => {
    clock = Date.UTC(2026, 11, 6, 18, 0, 0);
    const seen = [];
    // Eleven different /64 of 2001:db8:a::/48, one nonce each: under the per-client limit, over the /48 one at the 11th.
    for (let i = 0; i < 11; i += 1) seen.push((await request("/v1/siwe/nonce", { headers: from("2001:db8:a", i) })).status);

    expect(seen).toEqual([...Array<number>(10).fill(200), 429]);
    expect((await request("/v1/siwe/nonce", { headers: from("2001:db8:b", 0) })).status).toBe(200);
  });

  it("counts the writes that take the cost lock per /48 too", async () => {
    clock = Date.UTC(2026, 11, 6, 18, 30, 0);
    const seen = [];
    for (let i = 0; i < 11; i += 1) {
      const res = await request("/v1/wallet-links", { method: "POST", headers: { "content-type": "application/json", ...from("2001:db8:c", i) }, body: JSON.stringify({}) });
      seen.push(res.status);
    }

    // Refused by the route (no wallets) ten times, then by the /48 counter.
    expect(seen).toEqual([...Array<number>(10).fill(400), 429]);
  });
});

describe("rate limit across two instances", () => {
  const db = useTestDatabase();
  const servers: TestServer[] = [];
  beforeAll(async () => {
    for (let i = 0; i < 2; i += 1) {
      const prisma = new Proxy({} as PrismaClient, { get: (_target, key) => Reflect.get(db(), key) as unknown });
      servers.push(await serve(createApp({ prisma, chains: new Map(), frontendOrigin: FRONTEND, rateLimits: limits, now, trustProxy: 1 })));
    }
  });
  afterAll(async () => {
    for (const server of servers) await server.close();
  });

  it("counts on both: the instance that did not see the first requests refuses the fourth", async () => {
    clock = Date.UTC(2026, 11, 6, 17, 0, 0);
    const [a, b] = servers as [TestServer, TestServer];

    expect((await a.request("/v1/session", ip("203.0.113.50"))).status).toBe(200);
    expect((await b.request("/v1/session", ip("203.0.113.50"))).status).toBe(200);
    expect((await a.request("/v1/session", ip("203.0.113.50"))).status).toBe(200);
    expect((await b.request("/v1/session", ip("203.0.113.50"))).status).toBe(429);
  });
});
