// Step 11 of localHelpers/indexer-roadmap.md with a fake node, whose block timestamps the test chooses: the edge of the
// expiry, two open proposals, a close without a proposal, fees that do not match, the rebalance outcomes after a weights
// update, and the rollback that opens again an executed proposal and un-expires an expired one. The real handlers run;
// the Index row is written by the test.
import { indexManagerAbi } from "@oam/abi";
import { ContractKind, ProposalStatus, RebalanceOrigin, RebalanceOutcome } from "@oam/db";
import { encodeProtocolError } from "@oam/sdk";
import type { Address, Hex, Log } from "viem";
import { describe, expect, it } from "vitest";
import { handlers } from "../src/handlers/index.js";
import { processRange, type RangeDeps } from "../src/pipeline.js";
import { insertIndexContract } from "../src/repositories/contracts.js";
import { insertIndex } from "../src/repositories/indexes.js";
import { applyPositionDelta } from "../src/repositories/positions.js";
import { resetDatabase, useTestDatabase } from "./helpers/db.js";
import { dumpChainState } from "./helpers/dump.js";
import { FakeChain, eventLog, hash, indexEventLog } from "./helpers/fakeChain.js";

const CHAIN = 31337;
const MANAGER: Address = "0x00000000000000000000000000000000000000e1";
const INDEX: Address = "0x00000000000000000000000000000000000000a1";
const MULTISIG: Address = "0x00000000000000000000000000000000000000c1";
const KEEPER: Address = "0x00000000000000000000000000000000000000c2";
const PROPOSE = 2;
const EXECUTE = 3;
const CANCEL = 4;
const COLLECT = 5;
const T0 = 1_700_000_000n;
const DAY = 86_400n;
const WINDOW = 3n * DAY;

type Pos = { blockNumber: bigint; blockHash: Hex; txHash: Hex; logIndex: number };
/** A block of the fake chain: its timestamp and its logs, built from where they sit. */
type BlockSpec = { timestamp: bigint; logs: (at: (tx: string, logIndex: number) => Pos) => Log[] };

const proposedLog = (p: Pos, newWeight0: bigint, executableAt: bigint) =>
  indexEventLog(INDEX, p, "WeightsUpdateProposed", { oldAsset0Weight: 500_000n, oldAsset1Weight: 500_000n, newAsset0Weight: newWeight0, newAsset1Weight: 1_000_000n - newWeight0, executableAt });
const trigger = (p: Pos, action: number, caller: Address) => eventLog(indexManagerAbi, MANAGER, p, "IndexActionTriggered", { indexAddress: INDEX, caller, action });

describe("weights and fees with a fake node", () => {
  const db = useTestDatabase();

  /** Writes blocks `from`..`from + specs.length - 1` into the node (replacing the ones there and their logs, dropping later ones). */
  function write(fake: FakeChain, from: bigint, tag: string, specs: BlockSpec[]): void {
    for (const n of [...fake.blocks.keys()]) if (n >= from) fake.blocks.delete(n);
    fake.logs = fake.logs.filter((log) => (log.blockNumber ?? 0n) < from);
    specs.forEach((spec, i) => {
      const n = from + BigInt(i);
      const block = fake.addBlock(n, `${n}${tag}`.slice(-2).padStart(2, "0"), spec.timestamp);
      fake.logs.push(...spec.logs((tx, logIndex) => ({ blockNumber: n, blockHash: block.hash, txHash: hash(tx), logIndex })));
    });
  }

  /** A node with block 1 (the Index's creation block, no logs) and the Index registered. */
  async function setup(): Promise<FakeChain> {
    const fake = new FakeChain();
    write(fake, 1n, "a", [{ timestamp: T0, logs: () => [] }]);
    const prisma = db();
    await prisma.contract.create({ data: { chainId: CHAIN, address: MANAGER, kind: ContractKind.INDEX_MANAGER, startBlock: 1n } });
    await insertIndexContract(prisma, CHAIN, INDEX, 1n);
    await insertIndex(prisma, {
      chainId: CHAIN,
      address: INDEX,
      name: "Index T",
      symbol: "IDXT",
      asset0: "0x00000000000000000000000000000000000000f0",
      asset1: "0x00000000000000000000000000000000000000f1",
      feePercentage: 10_000,
      assetManager: MULTISIG,
      weight0: 500_000,
      weight1: 500_000,
      createdBlock: 1n,
      createdTxHash: hash("c1"),
      createdAt: new Date(Number(T0) * 1000),
    });
    return fake;
  }
  const deps = (fake: FakeChain): RangeDeps => ({ prisma: db(), client: fake.client(), chainId: CHAIN, handlers, batchSize: 10, mismatchRetryDelayMs: 0 });
  const proposals = () => db().weightProposal.findMany({ where: { chainId: CHAIN }, orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }] });
  const errorTags = async () => (await db().indexerError.findMany({ where: { chainId: CHAIN }, orderBy: { id: "asc" } })).map((e) => e.context?.split(" ")[0]);
  /** Replays the node's chain on an emptied database: the reference a rollback must match. */
  async function replay(fake: FakeChain, to: bigint) {
    await resetDatabase(db());
    const again = await setup();
    again.blocks.clear();
    for (const [n, block] of fake.blocks) again.blocks.set(n, block);
    again.logs = fake.logs;
    await processRange(deps(again), 2n, to);
    return dumpChainState(db(), CHAIN);
  }

  it("a proposal stays PENDING at a block whose timestamp equals expiresAt and becomes EXPIRED at the first one after it", async () => {
    const fake = await setup();
    const executableAt = T0 + 2n * DAY;
    write(fake, 2n, "a", [
      { timestamp: T0 + 12n, logs: (at) => [proposedLog(at("p2", 0), 600_000n, executableAt), trigger(at("p2", 1), PROPOSE, MULTISIG)] },
      { timestamp: executableAt + WINDOW, logs: () => [] },
      { timestamp: executableAt + WINDOW + 1n, logs: () => [] },
    ]);
    await processRange(deps(fake), 2n, 3n);
    expect((await proposals()).map((p) => p.status)).toEqual([ProposalStatus.PENDING]);
    await processRange(deps(fake), 4n, 4n);
    const [row] = await proposals();
    expect({ status: row?.status, closedBlock: row?.closedBlock, proposer: row?.proposer }).toEqual({ status: ProposalStatus.EXPIRED, closedBlock: null, proposer: MULTISIG });
  });

  it("a second proposal while one is open, and a close without any open, write IndexerError rows", async () => {
    const fake = await setup();
    write(fake, 2n, "a", [
      { timestamp: T0 + 12n, logs: (at) => [proposedLog(at("p2", 0), 600_000n, T0 + 2n * DAY), trigger(at("p2", 1), PROPOSE, MULTISIG)] },
      { timestamp: T0 + 24n, logs: (at) => [proposedLog(at("p3", 0), 550_000n, T0 + 2n * DAY + 12n), trigger(at("p3", 1), PROPOSE, MULTISIG)] },
      {
        timestamp: T0 + 36n,
        logs: (at) => [
          indexEventLog(INDEX, at("c4", 0), "WeightsUpdateCancelled", { cancelledAsset0Weight: 600_000n, cancelledAsset1Weight: 400_000n }),
          trigger(at("c4", 1), CANCEL, MULTISIG),
          indexEventLog(INDEX, at("c5", 2), "WeightsUpdateCancelled", { cancelledAsset0Weight: 550_000n, cancelledAsset1Weight: 450_000n }),
          trigger(at("c5", 3), CANCEL, MULTISIG),
          indexEventLog(INDEX, at("c6", 4), "WeightsUpdateCancelled", { cancelledAsset0Weight: 1n, cancelledAsset1Weight: 1n }),
          trigger(at("c6", 5), CANCEL, MULTISIG),
        ],
      },
    ]);
    await processRange(deps(fake), 2n, 4n);
    expect(await errorTags()).toEqual(["twoOpenWeightProposals", "noOpenWeightProposal"]);
    // The two cancels closed the two rows, oldest first.
    expect((await proposals()).map((p) => ({ status: p.status, closedTx: p.closedTxHash }))).toEqual([
      { status: ProposalStatus.CANCELLED, closedTx: hash("c4") },
      { status: ProposalStatus.CANCELLED, closedTx: hash("c5") },
    ]);
  });

  it("a FeesCollected whose amount differs from the accrued fees writes an IndexerError, keeps the amount and resets accruedFees", async () => {
    const fake = await setup();
    await db().index.update({ where: { chainId_address: { chainId: CHAIN, address: INDEX } }, data: { accruedFees: "70" } });
    write(fake, 2n, "a", [
      { timestamp: T0 + 12n, logs: (at) => [indexEventLog(INDEX, at("f2", 0), "FeesCollected", { feeCollector: KEEPER, feeAmount: 90n }), trigger(at("f2", 1), COLLECT, KEEPER)] },
    ]);
    await processRange(deps(fake), 2n, 2n);
    expect(await errorTags()).toEqual(["feeMismatch"]);
    const row = await db().feeCollection.findFirstOrThrow({ where: { chainId: CHAIN } });
    expect({ amount: row.amount.toFixed(), caller: row.caller }).toEqual({ amount: "90", caller: KEEPER });
    expect((await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: CHAIN, address: INDEX } } })).accruedFees.toFixed()).toBe("0");
  });

  it("the rebalance after a weights update gives Rebalance WEIGHTS_UPDATE: FAILED with the revert data, or SKIPPED without", async () => {
    const fake = await setup();
    const reason = encodeProtocolError({ errorName: "Index__ToleranceExceeded" });
    write(fake, 2n, "a", [
      { timestamp: T0 + 12n, logs: (at) => [indexEventLog(INDEX, at("x2", 0), "WeightsUpdateRebalanceFailed", { reasonData: reason }), trigger(at("x2", 1), EXECUTE, KEEPER)] },
      { timestamp: T0 + 24n, logs: (at) => [indexEventLog(INDEX, at("x3", 0), "WeightsUpdateRebalanceSkipped", {}), trigger(at("x3", 1), EXECUTE, KEEPER)] },
    ]);
    await processRange(deps(fake), 2n, 3n);
    const rows = await db().rebalance.findMany({ where: { chainId: CHAIN }, orderBy: { blockNumber: "asc" } });
    expect(rows.map((r) => ({ origin: r.origin, outcome: r.outcome, reasonData: r.reasonData, caller: r.caller }))).toEqual([
      { origin: RebalanceOrigin.WEIGHTS_UPDATE, outcome: RebalanceOutcome.FAILED, reasonData: reason.toLowerCase(), caller: KEEPER },
      { origin: RebalanceOrigin.WEIGHTS_UPDATE, outcome: RebalanceOutcome.SKIPPED, reasonData: null, caller: KEEPER },
    ]);
  });

  it("proposal, cancel, execution and the failed rebalance after it notify the holders of the Index with the event's weights", async () => {
    const fake = await setup();
    const HOLDER = "0x00000000000000000000000000000000000000d1";
    await applyPositionDelta(db(), CHAIN, INDEX, HOLDER, { balance: 5n }, 1n);
    const reason = encodeProtocolError({ errorName: "Index__ToleranceExceeded" });
    const executableAt = T0 + 2n * DAY;
    write(fake, 2n, "a", [
      { timestamp: T0 + 12n, logs: (at) => [proposedLog(at("p2", 0), 600_000n, executableAt), trigger(at("p2", 1), PROPOSE, MULTISIG)] },
      { timestamp: T0 + 24n, logs: (at) => [indexEventLog(INDEX, at("c3", 0), "WeightsUpdateCancelled", { cancelledAsset0Weight: 600_000n, cancelledAsset1Weight: 400_000n }), trigger(at("c3", 1), CANCEL, MULTISIG)] },
      { timestamp: T0 + 36n, logs: (at) => [proposedLog(at("p4", 0), 700_000n, executableAt), trigger(at("p4", 1), PROPOSE, MULTISIG)] },
      {
        timestamp: executableAt + 1n,
        logs: (at) => [
          indexEventLog(INDEX, at("x5", 0), "WeightsUpdated", { asset0Weight: 700_000n, asset1Weight: 300_000n }),
          indexEventLog(INDEX, at("x5", 1), "WeightsUpdateRebalanceFailed", { reasonData: reason }),
          trigger(at("x5", 2), EXECUTE, KEEPER),
        ],
      },
    ]);
    await processRange(deps(fake), 2n, 5n);
    const rows = await db().notification.findMany({ where: { chainId: CHAIN }, orderBy: [{ blockNumber: "asc" }, { dedupKey: "asc" }] });
    expect(rows.every((n) => n.recipient === HOLDER && n.indexAddress === INDEX)).toBe(true);
    expect(rows.map((n) => n.payload)).toEqual([
      { type: "WEIGHTS_PROPOSED", oldWeight0: 500_000, oldWeight1: 500_000, newWeight0: 600_000, newWeight1: 400_000, executableAt: Number(executableAt) },
      { type: "WEIGHTS_CANCELLED", weight0: 600_000, weight1: 400_000 },
      { type: "WEIGHTS_PROPOSED", oldWeight0: 500_000, oldWeight1: 500_000, newWeight0: 700_000, newWeight1: 300_000, executableAt: Number(executableAt) },
      { type: "WEIGHTS_UPDATED", weight0: 700_000, weight1: 300_000 },
      { type: "REBALANCE_FAILED", origin: "WEIGHTS_UPDATE", error: "Index__ToleranceExceeded" },
    ]);
  });

  it("a reorg that cancels the execution opens the proposal again and gives the Index back its old weights", async () => {
    const fake = await setup();
    const executableAt = T0 + 2n * DAY;
    write(fake, 2n, "a", [
      { timestamp: T0 + 12n, logs: (at) => [proposedLog(at("p2", 0), 600_000n, executableAt), trigger(at("p2", 1), PROPOSE, MULTISIG)] },
      {
        timestamp: executableAt + 12n,
        logs: (at) => [indexEventLog(INDEX, at("e3", 0), "WeightsUpdated", { asset0Weight: 600_000n, asset1Weight: 400_000n }), trigger(at("e3", 1), EXECUTE, KEEPER)],
      },
    ]);
    await processRange(deps(fake), 2n, 3n);
    expect((await proposals())[0]?.status).toBe(ProposalStatus.EXECUTED);

    write(fake, 3n, "b", [
      { timestamp: executableAt + 12n, logs: () => [] },
      { timestamp: executableAt + 24n, logs: () => [] },
    ]);
    const result = await processRange(deps(fake), 4n, 4n);
    expect(result.reorgs.map((r) => r.common.number)).toEqual([2n]);
    const [row] = await proposals();
    expect({ status: row?.status, closedBy: row?.closedBy, closedTx: row?.closedTxHash, closedAt: row?.closedAt }).toEqual({ status: ProposalStatus.PENDING, closedBy: null, closedTx: null, closedAt: null });
    const index = await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: CHAIN, address: INDEX } } });
    expect([index.weight0, index.weight1, index.updatedBlock]).toEqual([500_000, 500_000, 1n]);

    const after = await dumpChainState(db(), CHAIN);
    expect(await replay(fake, 4n)).toEqual(after);
  });

  it("a reorg back to a block before expiresAt brings an EXPIRED proposal back to PENDING", async () => {
    const fake = await setup();
    const executableAt = T0 + 2n * DAY;
    write(fake, 2n, "a", [
      { timestamp: T0 + 12n, logs: (at) => [proposedLog(at("p2", 0), 600_000n, executableAt), trigger(at("p2", 1), PROPOSE, MULTISIG)] },
      { timestamp: executableAt + WINDOW + 100n, logs: () => [] },
    ]);
    await processRange(deps(fake), 2n, 3n);
    expect((await proposals())[0]?.status).toBe(ProposalStatus.EXPIRED);

    // The new block 3 is earlier: the proposal is not expired any more.
    write(fake, 3n, "b", [
      { timestamp: executableAt + 12n, logs: () => [] },
      { timestamp: executableAt + 24n, logs: () => [] },
    ]);
    const result = await processRange(deps(fake), 4n, 4n);
    expect(result.reorgs).toHaveLength(1);
    expect((await proposals())[0]?.status).toBe(ProposalStatus.PENDING);

    const after = await dumpChainState(db(), CHAIN);
    expect(await replay(fake, 4n)).toEqual(after);
  });
});
