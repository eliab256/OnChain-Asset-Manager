import type { NotificationPayload } from "@oam/db";
import { describe, expect, it } from "vitest";
import { insertIndex } from "../../src/repositories/indexes.js";
import { holdersOf, insertNotifications, logDedupKey, type NotificationInput } from "../../src/repositories/notifications.js";
import { applyPositionDelta } from "../../src/repositories/positions.js";
import { rollbackAfter } from "../../src/repositories/rollback.js";
import type { Db } from "../../src/repositories/db.js";
import { useTestDatabase } from "../helpers/db.js";

const CHAIN = 31337;
const INDEX_A = "0x00000000000000000000000000000000000000a1";
const INDEX_B = "0x00000000000000000000000000000000000000a2";
const ALICE = "0x00000000000000000000000000000000000000c3";
const BOB = "0x00000000000000000000000000000000000000d4";
const CAROL = "0x00000000000000000000000000000000000000e5";
const TX = `0x${"ab".repeat(32)}`;

const payload: NotificationPayload = { type: "REBALANCE_EXECUTED", origin: "DIRECT" };

function notification(overrides: Partial<NotificationInput> = {}): NotificationInput {
  return {
    chainId: CHAIN,
    recipients: [ALICE, BOB],
    indexAddress: INDEX_A,
    payload,
    dedupKey: logDedupKey(TX, 3),
    blockNumber: 5n,
    txHash: TX,
    ...overrides,
  };
}

async function index(db: Db, address: string): Promise<void> {
  await insertIndex(db, {
    chainId: CHAIN,
    address,
    name: "Index",
    symbol: "IDX",
    asset0: "0x00000000000000000000000000000000000000f0",
    asset1: "0x00000000000000000000000000000000000000f1",
    feePercentage: 10_000,
    assetManager: BOB,
    weight0: 500_000,
    weight1: 500_000,
    createdBlock: 1n,
    createdTxHash: TX,
    createdAt: new Date(12_000),
  });
}

describe("notifications repository", () => {
  const db = useTestDatabase();

  it("writes one row per recipient with the payload, lowercase addresses and the log as dedupKey", async () => {
    const upper = `0x${"AB".repeat(32)}`;
    expect(await insertNotifications(db(), notification({ recipients: [ALICE.toUpperCase().replace("0X", "0x"), BOB], txHash: upper, dedupKey: logDedupKey(upper, 3) }))).toBe(2);
    const rows = await db().notification.findMany({ orderBy: { recipient: "asc" } });
    expect(rows.map((row) => row.recipient)).toEqual([ALICE, BOB]);
    expect(rows[0]).toMatchObject({ type: "REBALANCE_EXECUTED", indexAddress: INDEX_A, payload, dedupKey: `${TX}:3`, blockNumber: 5n, txHash: TX, read: false });
  });

  it("writes nothing new when the same block is processed again", async () => {
    await insertNotifications(db(), notification());
    expect(await insertNotifications(db(), notification())).toBe(0);
    expect(await db().notification.count()).toBe(2);
  });

  it("writes a recipient listed twice once", async () => {
    expect(await insertNotifications(db(), notification({ recipients: [ALICE, ALICE] }))).toBe(1);
  });

  it("writes nothing without recipients", async () => {
    expect(await insertNotifications(db(), notification({ recipients: [] }))).toBe(0);
  });

  it("keeps a stale-feed notification without a transaction", async () => {
    const stale: NotificationPayload = { type: "PRICE_FEED_STALE", asset: CAROL, feed: BOB, lastUpdatedAt: 100, maxDelay: 3600 };
    await insertNotifications(db(), notification({ indexAddress: null, payload: stale, dedupKey: `stale:${BOB}:100`, txHash: null }));
    expect(await db().notification.findFirst({ where: { recipient: ALICE } })).toMatchObject({ txHash: null, indexAddress: null, payload: stale });
  });

  it("finds the holders with a positive balance, of some Indexes or of all", async () => {
    await index(db(), INDEX_A);
    await index(db(), INDEX_B);
    await applyPositionDelta(db(), CHAIN, INDEX_A, BOB, { balance: 10n }, 2n);
    await applyPositionDelta(db(), CHAIN, INDEX_A, ALICE, { balance: 5n }, 2n);
    await applyPositionDelta(db(), CHAIN, INDEX_B, ALICE, { balance: 1n }, 2n);
    // CAROL had shares and sold them all: no longer a holder.
    await applyPositionDelta(db(), CHAIN, INDEX_B, CAROL, { balance: 3n }, 2n);
    await applyPositionDelta(db(), CHAIN, INDEX_B, CAROL, { balance: -3n }, 3n);

    expect(await holdersOf(db(), CHAIN, [INDEX_A])).toEqual([ALICE, BOB]);
    expect(await holdersOf(db(), CHAIN, [INDEX_B.toUpperCase().replace("0X", "0x")])).toEqual([ALICE]);
    expect(await holdersOf(db(), CHAIN, "all")).toEqual([ALICE, BOB]);
    expect(await holdersOf(db(), CHAIN, [])).toEqual([]);
    expect(await holdersOf(db(), 31338, "all")).toEqual([]);
  });

  it("is deleted by a rollback after its block, and kept up to the common block", async () => {
    await insertNotifications(db(), notification({ blockNumber: 5n, dedupKey: "a" }));
    await insertNotifications(db(), notification({ blockNumber: 6n, dedupKey: "b" }));
    const summary = await rollbackAfter(db(), CHAIN, { number: 5n, hash: TX, parentHash: TX, timestamp: new Date(60_000) });
    expect(summary.notifications).toBe(2);
    expect((await db().notification.findMany()).map((row) => row.dedupKey)).toEqual(["a", "a"]);
  });
});
