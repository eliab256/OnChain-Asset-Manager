// The SSE stream of GET /v1/{chainId}/updates (roadmap step 15, api.md §12) on oam_test: the real LISTEN connection,
// and the indexer's notices sent by hand with notifyBlockIndexed after writing the rows of the block, as the indexer's
// transaction would. Events, the session filter read again at every range, the limits, the heartbeat, the end of the
// streams when LISTEN is lost.
import { notifyBlockIndexed, type PrismaClient } from "@oam/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashToken, SESSION_COOKIE } from "../src/http/session.js";
import { UpdatesHub } from "../src/updates/hub.js";
import { startBlockListener, type BlockListener } from "../src/updates/listener.js";
import { FRONTEND, useApp } from "./helpers/app.js";
import { useTestDatabase } from "./helpers/db.js";
import { testDatabaseUrl } from "./helpers/env.js";
import { address, at, CHAIN, createIndex } from "./helpers/rows.js";
import { openStream, type SseEvent } from "./helpers/sse.js";

const INDEX = address(0xa001);
const OTHER_INDEX = address(0xa002);
const ALICE = address(0xa11ce);
const ALICE_2 = address(0xa11ce2);
const CAROL = address(0xca201);
const path = `/v1/${CHAIN}/updates`;

describe("SSE updates", () => {
  const db = useTestDatabase();
  const prisma = new Proxy({} as PrismaClient, { get: (_target, key) => Reflect.get(db(), key) as unknown });
  const hub = new UpdatesHub(prisma, { perClient: 2, total: 3 });
  const { request } = useApp(db, { updates: hub, heartbeatMs: 100, trustProxy: 1 });
  let listener: BlockListener;
  beforeAll(async () => {
    listener = startBlockListener(testDatabaseUrl(), (notice) => hub.notify(notice), (listening) => hub.setListening(listening));
    const deadline = Date.now() + 10_000;
    while (!hub.available) {
      if (Date.now() > deadline) throw new Error("LISTEN did not open");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
  afterAll(async () => {
    hub.closeAll();
    await listener.stop();
  });

  const ip = (n: number) => ({ "x-forwarded-for": `192.0.2.${n}` });
  const isEvent = (event: string, fields: Record<string, unknown> = {}) => (e: SseEvent) => e.event === event && Object.entries(fields).every(([key, value]) => e.data[key] === value);

  /** A session of `wallet` and its Cookie header. */
  async function login(wallet: string, token = "s".repeat(43)): Promise<Record<string, string>> {
    await db().session.create({ data: { tokenHash: hashToken(token), address: wallet, chainId: CHAIN, issuedAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000), lastSeenAt: new Date() } });
    return { cookie: `${SESSION_COOKIE}=${token}` };
  }

  /** A position updated at `block`. */
  const position = (user: string, block: bigint, index = INDEX) => db().position.create({ data: { chainId: CHAIN, indexAddress: index, user, balance: "1", updatedBlock: block } });
  const notification = (recipient: string, block: bigint) =>
    db().notification.create({ data: { chainId: CHAIN, recipient, type: "SHARES_RECEIVED", dedupKey: `t:${block}`, payload: {}, blockNumber: block } });

  /** Waits until every stream is registered: the headers arrive before the hub knows nothing more is needed. */
  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 50));
    await hub.whenIdle();
  }

  it("opens an event stream with CORS for the front-end, retry and heartbeat, and sends block and index events", async () => {
    await createIndex(db(), { address: INDEX, updatedBlock: 5n });
    await createIndex(db(), { address: OTHER_INDEX, updatedBlock: 1n });
    const stream = await openStream(request, path, { origin: FRONTEND, ...ip(1) });

    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(stream.headers.get("cache-control")).toBe("no-store, no-transform");
    expect(stream.headers.get("access-control-allow-origin")).toBe(FRONTEND);
    expect(stream.headers.get("access-control-allow-credentials")).toBe("true");

    await settle();
    await notifyBlockIndexed(db(), CHAIN, 5n);
    expect((await stream.next(isEvent("block"))).data).toEqual({ chainId: CHAIN, blockNumber: "5" });
    expect((await stream.next(isEvent("index"))).data).toEqual({ chainId: CHAIN, index: INDEX, blockNumber: "5" });

    // A NAV moved by a price changes the Index without an event of its own.
    await db().navSnapshot.create({
      data: { chainId: CHAIN, indexAddress: OTHER_INDEX, blockNumber: 6n, timestamp: at(6), trigger: "PRICE", navUsd: "1", sharePriceUsd: "1", totalSupply: "1", reserve0: "1", reserve1: "1", price0Usd: "1", price1Usd: "1" },
    });
    await notifyBlockIndexed(db(), CHAIN, 6n);
    expect((await stream.next(isEvent("index", { index: OTHER_INDEX }))).data.blockNumber).toBe("6");
    expect(stream.events.filter((e) => e.event === "index")).toHaveLength(2);

    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(stream.comments).toContain("connected");
    expect(stream.comments).toContain("ping");
    stream.close();
  });

  it("sends position and notification events only to a session whose group has the wallet, and stops when the session is revoked", async () => {
    await createIndex(db(), { address: INDEX });
    const group = await db().walletGroup.create({ data: {} });
    await db().walletLink.createMany({ data: [ALICE, ALICE_2].map((a) => ({ address: a, groupId: group.id, signature: "0x" })) });
    const cookie = await login(ALICE);
    const mine = await openStream(request, path, { ...cookie, ...ip(2) });
    const anonymous = await openStream(request, path, ip(3));
    await settle();

    await position(ALICE_2, 7n);
    await position(CAROL, 7n);
    await notification(ALICE_2, 7n);
    await notifyBlockIndexed(db(), CHAIN, 7n);

    expect((await mine.next(isEvent("position"))).data).toEqual({ chainId: CHAIN, index: INDEX, address: ALICE_2, blockNumber: "7" });
    expect((await mine.next(isEvent("notification"))).data).toEqual({ chainId: CHAIN, type: "SHARES_RECEIVED", dedupKey: "t:7", recipient: ALICE_2, blockNumber: "7" });
    await anonymous.next(isEvent("block", { blockNumber: "7" }));
    await mine.next(isEvent("block", { blockNumber: "7" }));
    expect(mine.events.filter((e) => e.event === "position").map((e) => e.data.address)).toEqual([ALICE_2]);
    expect(anonymous.events.filter((e) => e.event === "position" || e.event === "notification")).toEqual([]);

    // Logout: from the next block the stream gets only the public events.
    await db().session.updateMany({ data: { revokedAt: new Date() } });
    await db().position.updateMany({ where: { user: ALICE_2 }, data: { updatedBlock: 8n } });
    await notifyBlockIndexed(db(), CHAIN, 8n);
    await mine.next(isEvent("block", { blockNumber: "8" }));
    await settle();
    expect(mine.events.filter((e) => e.event === "position")).toHaveLength(1);
    mine.close();
    anonymous.close();
  });

  it("stops the personal events of a wallet unlinked from the session's group", async () => {
    await createIndex(db(), { address: INDEX });
    const group = await db().walletGroup.create({ data: {} });
    await db().walletLink.createMany({ data: [ALICE, ALICE_2].map((a) => ({ address: a, groupId: group.id, signature: "0x" })) });
    const stream = await openStream(request, path, { ...(await login(ALICE)), ...ip(4) });
    await settle();
    await db().walletGroup.delete({ where: { id: group.id } });

    await position(ALICE_2, 9n);
    await position(ALICE, 9n, INDEX);
    await notifyBlockIndexed(db(), CHAIN, 9n);
    await stream.next(isEvent("block", { blockNumber: "9" }));
    await settle();

    expect(stream.events.filter((e) => e.event === "position").map((e) => e.data.address)).toEqual([ALICE]);
    stream.close();
  });

  it("merges notices that arrive together into one range, and sends a block written again after a reorg", async () => {
    await createIndex(db(), { address: INDEX, updatedBlock: 12n });
    const stream = await openStream(request, path, ip(5));
    await settle();
    await notifyBlockIndexed(db(), CHAIN, 10n);
    await stream.next(isEvent("block", { blockNumber: "10" }));

    for (const block of [11n, 12n, 13n, 14n]) await notifyBlockIndexed(db(), CHAIN, block);
    await stream.next(isEvent("block", { blockNumber: "14" }));
    // Block 12, inside the range, still gives its Index event.
    expect((await stream.next(isEvent("index"))).data.blockNumber).toBe("12");

    // The indexer writes block 12 again after a rollback: it is sent on its own.
    await notifyBlockIndexed(db(), CHAIN, 12n);
    await stream.next(isEvent("block", { blockNumber: "12" }));
    expect((await stream.next(isEvent("index"))).data.blockNumber).toBe("12");
    stream.close();
  });

  it("refuses past the limits of the instance with 429 and Retry-After, and a chain without a deployment with 404", async () => {
    const first = await openStream(request, path, ip(6));
    const second = await openStream(request, path, ip(6));
    const third = await openStream(request, path, ip(6));
    expect([first.status, second.status, third.status]).toEqual([200, 200, 429]);
    expect(third.headers.get("retry-after")).toBe("30");
    expect(JSON.parse(third.body)).toMatchObject({ code: "RATE_LIMITED" });

    const fromAnother = await openStream(request, path, ip(7));
    const overTotal = await openStream(request, path, ip(8));
    expect([fromAnother.status, overTotal.status]).toEqual([200, 429]);

    // A closed stream frees its place.
    first.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const again = await openStream(request, path, ip(8));
    expect(again.status).toBe(200);
    for (const stream of [second, fromAnother, again]) stream.close();

    const unknown = await openStream(request, "/v1/999/updates", ip(9));
    expect(unknown.status).toBe(404);
    expect(JSON.parse(unknown.body)).toMatchObject({ code: "CHAIN_NOT_SUPPORTED" });
  });

  it("ends every stream when LISTEN is lost, and refuses new ones with 503 until it is back", async () => {
    const stream = await openStream(request, path, ip(10));
    await settle();

    hub.setListening(false);
    await stream.ended;
    const refused = await openStream(request, path, ip(10));
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("5");
    expect(JSON.parse(refused.body)).toMatchObject({ code: "DB_UNAVAILABLE" });

    hub.setListening(true);
    const back = await openStream(request, path, ip(10));
    expect(back.status).toBe(200);
    back.close();
  });
});
