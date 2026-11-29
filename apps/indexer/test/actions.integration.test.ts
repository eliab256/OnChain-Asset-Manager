// Step 10 of localHelpers/indexer-roadmap.md with a fake node: the cases of the IndexManager's actions that a real chain
// does not produce at will. A failed rebalance with empty or other revert data, a failure of another action, an event for
// an Index the DB does not know, an IndexRebalanced without its IndexActionTriggered, reserves that do not match, the
// origin WEIGHTS_UPDATE, and the positional matching across two Indexes of one transaction. The real handlers run (none
// of them reads over RPC); the Index row is written by the test.
import { indexManagerAbi } from "@oam/abi";
import { ContractKind, RebalanceOrigin, RebalanceOutcome } from "@oam/db";
import { encodeProtocolError } from "@oam/sdk";
import type { Address, Hex, Log } from "viem";
import { describe, expect, it } from "vitest";
import { handlers } from "../src/handlers/index.js";
import { processRange, type RangeDeps } from "../src/pipeline.js";
import { insertIndexContract } from "../src/repositories/contracts.js";
import { insertIndex } from "../src/repositories/indexes.js";
import { applyPositionDelta } from "../src/repositories/positions.js";
import { useTestDatabase } from "./helpers/db.js";
import { FakeChain, eventLog, hash, indexEventLog, transferLog } from "./helpers/fakeChain.js";

const CHAIN = 31337;
const MANAGER: Address = "0x00000000000000000000000000000000000000e1";
const INDEX_A: Address = "0x00000000000000000000000000000000000000a1";
const INDEX_B: Address = "0x00000000000000000000000000000000000000a2";
const UNKNOWN: Address = "0x00000000000000000000000000000000000000a9";
const KEEPER: Address = "0x00000000000000000000000000000000000000c1";
const OTHER_CALLER: Address = "0x00000000000000000000000000000000000000c2";
const REBALANCE = 1;
const EXECUTE_WEIGHTS = 3;
const COLLECT_FEES = 5;

type At = { block: bigint; tx: string; logIndex: number };
/** Where a fake log sits, as the log builders take it. */
type Pos = { blockNumber: bigint; blockHash: Hex; txHash: Hex; logIndex: number };

describe("IndexManager actions with a fake node", () => {
  const db = useTestDatabase();

  /** Blocks 1..`last` with the logs, MANAGER and both Indexes registered, Index rows with the reserves given. */
  /** @param holders Positions of INDEX_A written before the blocks, by user: the holders the notifications go to. */
  let lastFake: FakeChain;
  async function run(last: bigint, build: (at: (p: At) => Pos) => Log[], reserves: { a: [bigint, bigint] } = { a: [100n, 200n] }, holders: Record<string, bigint> = {}) {
    const fake = new FakeChain();
    lastFake = fake;
    for (let n = 1n; n <= last; n++) fake.addBlock(n, `${n}a`);
    const at = (p: At): Pos => ({ blockNumber: p.block, blockHash: fake.blocks.get(p.block)?.hash ?? hash("00"), txHash: hash(p.tx), logIndex: p.logIndex });
    fake.logs = build(at);
    const prisma = db();
    await prisma.contract.create({ data: { chainId: CHAIN, address: MANAGER, kind: ContractKind.INDEX_MANAGER, startBlock: 1n } });
    for (const address of [INDEX_A, INDEX_B]) {
      await insertIndexContract(prisma, CHAIN, address, 1n);
      await insertIndex(prisma, {
        chainId: CHAIN,
        address,
        name: "Index T",
        symbol: "IDXT",
        asset0: "0x00000000000000000000000000000000000000f0",
        asset1: "0x00000000000000000000000000000000000000f1",
        feePercentage: 10_000,
        assetManager: KEEPER,
        weight0: 500_000,
        weight1: 500_000,
        createdBlock: 1n,
        createdTxHash: hash("c1"),
        createdAt: new Date(1_700_000_012_000),
      });
    }
    const [r0, r1] = reserves.a;
    await prisma.index.update({ where: { chainId_address: { chainId: CHAIN, address: INDEX_A } }, data: { reserve0: r0.toString(), reserve1: r1.toString() } });
    for (const [user, balance] of Object.entries(holders)) await applyPositionDelta(prisma, CHAIN, INDEX_A, user, { balance }, 1n);
    const deps: RangeDeps = { prisma, client: fake.client(), chainId: CHAIN, handlers, batchSize: 10, mismatchRetryDelayMs: 0 };
    await processRange(deps, 1n, last);
  }

  const failed = (p: Pos, index: Address, action: number, reasonData: Hex, caller: Address = KEEPER) =>
    eventLog(indexManagerAbi, MANAGER, p, "IndexActionFailed", { indexAddress: index, caller, action, reasonData });
  const triggered = (p: Pos, index: Address, action: number, caller: Address = KEEPER) =>
    eventLog(indexManagerAbi, MANAGER, p, "IndexActionTriggered", { indexAddress: index, caller, action });
  const rebalanced = (p: Pos, index: Address, before: [bigint, bigint], after: [bigint, bigint]) =>
    indexEventLog(index, p, "IndexRebalanced", { asset0ReserveBefore: before[0], asset1ReserveBefore: before[1], asset0ReserveAfter: after[0], asset1ReserveAfter: after[1] });

  const rebalances = () => db().rebalance.findMany({ where: { chainId: CHAIN }, orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }] });
  const errors = () => db().indexerError.findMany({ where: { chainId: CHAIN }, orderBy: { id: "asc" } });

  it("a failed rebalance with empty revert data is FAILED with '0x', in Rebalance and in IndexActionLog", async () => {
    await run(2n, (at) => [failed(at({ block: 2n, tx: "f2", logIndex: 0 }), INDEX_A, REBALANCE, "0x")]);
    expect((await rebalances()).map((r) => ({ outcome: r.outcome, origin: r.origin, reasonData: r.reasonData, caller: r.caller }))).toEqual([
      { outcome: RebalanceOutcome.FAILED, origin: RebalanceOrigin.DIRECT, reasonData: "0x", caller: KEEPER },
    ]);
    const log = await db().indexActionLog.findFirstOrThrow({ where: { chainId: CHAIN } });
    expect({ success: log.success, reasonData: log.reasonData, action: log.action }).toEqual({ success: false, reasonData: "0x", action: "REBALANCE" });
  });

  it("a failed rebalance with another custom error is FAILED, Index__RebalanceNotNeeded is SKIPPED", async () => {
    const tolerance = encodeProtocolError({ errorName: "Index__ToleranceExceeded" });
    const notNeeded = encodeProtocolError({ errorName: "Index__RebalanceNotNeeded" });
    await run(2n, (at) => [failed(at({ block: 2n, tx: "f2", logIndex: 0 }), INDEX_A, REBALANCE, tolerance), failed(at({ block: 2n, tx: "f3", logIndex: 1 }), INDEX_A, REBALANCE, notNeeded)]);
    expect((await rebalances()).map((r) => ({ outcome: r.outcome, reasonData: r.reasonData }))).toEqual([
      { outcome: RebalanceOutcome.FAILED, reasonData: tolerance.toLowerCase() },
      { outcome: RebalanceOutcome.SKIPPED, reasonData: notNeeded.toLowerCase() },
    ]);
  });

  it("a failed rebalance notifies the holders of its Index with REBALANCE_FAILED and the decoded error; a skipped one does not", async () => {
    const tolerance = encodeProtocolError({ errorName: "Index__ToleranceExceeded" });
    const notNeeded = encodeProtocolError({ errorName: "Index__RebalanceNotNeeded" });
    await run(
      2n,
      (at) => [
        failed(at({ block: 2n, tx: "f2", logIndex: 0 }), INDEX_A, REBALANCE, tolerance),
        failed(at({ block: 2n, tx: "f3", logIndex: 1 }), INDEX_A, REBALANCE, notNeeded),
        failed(at({ block: 2n, tx: "f4", logIndex: 2 }), INDEX_A, REBALANCE, "0x"),
      ],
      undefined,
      { [KEEPER]: 10n, [OTHER_CALLER]: 0n },
    );
    const rows = await db().notification.findMany({ where: { chainId: CHAIN }, orderBy: { dedupKey: "asc" } });
    expect(rows.map((n) => ({ recipient: n.recipient, type: n.type, indexAddress: n.indexAddress, dedupKey: n.dedupKey, payload: n.payload }))).toEqual([
      { recipient: KEEPER, type: "REBALANCE_FAILED", indexAddress: INDEX_A, dedupKey: `${hash("f2")}:0`, payload: { type: "REBALANCE_FAILED", origin: "DIRECT", error: "Index__ToleranceExceeded" } },
      { recipient: KEEPER, type: "REBALANCE_FAILED", indexAddress: INDEX_A, dedupKey: `${hash("f4")}:2`, payload: { type: "REBALANCE_FAILED", origin: "DIRECT", error: null } },
    ]);
  });

  it("a block processed again writes no notification for a holder who joined after the log in the same block", async () => {
    const NEWCOMER: Address = "0x00000000000000000000000000000000000000d9";
    const tolerance = encodeProtocolError({ errorName: "Index__ToleranceExceeded" });
    await run(
      2n,
      (at) => [
        failed(at({ block: 2n, tx: "f2", logIndex: 0 }), INDEX_A, REBALANCE, tolerance),
        transferLog(INDEX_A, at({ block: 2n, tx: "m2", logIndex: 1 }), "0x0000000000000000000000000000000000000000", NEWCOMER, 7n),
      ],
      undefined,
      { [KEEPER]: 10n },
    );
    const recipients = async () => (await db().notification.findMany({ where: { chainId: CHAIN, type: "REBALANCE_FAILED" }, orderBy: { recipient: "asc" } })).map((n) => n.recipient);
    expect(await recipients()).toEqual([KEEPER]);
    // The NEWCOMER is a holder now, at the end of block 2: processed again, the block must not notify it.
    await processRange({ prisma: db(), client: lastFake.client(), chainId: CHAIN, handlers, batchSize: 10, mismatchRetryDelayMs: 0 }, 2n, 2n);
    expect(await recipients()).toEqual([KEEPER]);
  });

  it("a failure of another action writes only IndexActionLog", async () => {
    await run(2n, (at) => [failed(at({ block: 2n, tx: "f2", logIndex: 0 }), INDEX_A, COLLECT_FEES, encodeProtocolError({ errorName: "Index__NoFeesToCollect" }))]);
    expect(await rebalances()).toEqual([]);
    expect((await db().indexActionLog.findMany({ where: { chainId: CHAIN } })).map((r) => r.action)).toEqual(["COLLECT_FEES"]);
  });

  it("an action for an Index the DB does not know writes an IndexerError and no row", async () => {
    await run(2n, (at) => [triggered(at({ block: 2n, tx: "t2", logIndex: 0 }), UNKNOWN, REBALANCE), failed(at({ block: 2n, tx: "t3", logIndex: 1 }), UNKNOWN, REBALANCE, "0x")]);
    expect(await db().indexActionLog.count({ where: { chainId: CHAIN } })).toBe(0);
    expect(await rebalances()).toEqual([]);
    expect((await errors()).map((e) => e.context?.split(" ")[0])).toEqual(["unknownIndex", "unknownIndex"]);
  });

  it("an IndexRebalanced without its IndexActionTriggered keeps the row with a null caller and writes an IndexerError", async () => {
    await run(2n, (at) => [rebalanced(at({ block: 2n, tx: "r2", logIndex: 0 }), INDEX_A, [100n, 200n], [90n, 230n])]);
    expect((await rebalances()).map((r) => ({ outcome: r.outcome, caller: r.caller }))).toEqual([{ outcome: RebalanceOutcome.SUCCESS, caller: null }]);
    expect((await errors()).map((e) => e.context?.split(" ")[0])).toEqual(["unpairedIndexEvent"]);
  });

  it("reserves before that differ from the stored ones write an IndexerError, and the increment is applied anyway", async () => {
    await run(2n, (at) => [rebalanced(at({ block: 2n, tx: "r2", logIndex: 0 }), INDEX_A, [110n, 200n], [90n, 230n]), triggered(at({ block: 2n, tx: "r2", logIndex: 1 }), INDEX_A, REBALANCE)]);
    expect((await errors()).map((e) => e.context?.split(" ")[0])).toEqual(["reserveMismatch"]);
    const row = await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: CHAIN, address: INDEX_A } } });
    // 100 + (90 − 110) and 200 + (230 − 200): the gap stays visible.
    expect({ reserve0: row.reserve0.toFixed(), reserve1: row.reserve1.toFixed() }).toEqual({ reserve0: "80", reserve1: "230" });
  });

  it("a rebalance after a WeightsUpdated of the same Index in the tx has origin WEIGHTS_UPDATE and the caller of EXECUTE_WEIGHTS", async () => {
    await run(2n, (at) => [
      indexEventLog(INDEX_A, at({ block: 2n, tx: "w2", logIndex: 0 }), "WeightsUpdated", { asset0Weight: 600_000n, asset1Weight: 400_000n }),
      rebalanced(at({ block: 2n, tx: "w2", logIndex: 1 }), INDEX_A, [100n, 200n], [80n, 240n]),
      triggered(at({ block: 2n, tx: "w2", logIndex: 2 }), INDEX_A, EXECUTE_WEIGHTS, OTHER_CALLER),
    ]);
    expect((await rebalances()).map((r) => ({ origin: r.origin, caller: r.caller }))).toEqual([{ origin: RebalanceOrigin.WEIGHTS_UPDATE, caller: OTHER_CALLER }]);
  });

  it("each event takes the first IndexActionTriggered of its own Index after it, not the first of the tx", async () => {
    await run(2n, (at) => [
      rebalanced(at({ block: 2n, tx: "b2", logIndex: 0 }), INDEX_A, [100n, 200n], [90n, 230n]),
      rebalanced(at({ block: 2n, tx: "b2", logIndex: 1 }), INDEX_B, [0n, 0n], [0n, 0n]),
      triggered(at({ block: 2n, tx: "b2", logIndex: 2 }), INDEX_B, REBALANCE, OTHER_CALLER),
      triggered(at({ block: 2n, tx: "b2", logIndex: 3 }), INDEX_A, REBALANCE, KEEPER),
    ]);
    expect((await rebalances()).map((r) => ({ index: r.indexAddress, caller: r.caller }))).toEqual([
      { index: INDEX_A, caller: KEEPER },
      { index: INDEX_B, caller: OTHER_CALLER },
    ]);
    expect(await errors()).toEqual([]);
  });
});
