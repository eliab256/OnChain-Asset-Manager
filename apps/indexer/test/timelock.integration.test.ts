// Step 16 of localHelpers/indexer-roadmap.md with a fake node: an Upgraded after the creation with no CallExecuted of
// the Timelock (an IndexerError, and getUpgrader() cannot be read: the fake node serves no eth_call), and a reorg that
// cancels the second schedule of a cancelled id, which must bring the row back to its first cycle. The real handlers run.
import { swapManagerAbi, timelockControllerAbi } from "@oam/abi";
import { ContractKind, TimelockOpStatus } from "@oam/db";
import { zeroHash, type Address, type Hex, type Log } from "viem";
import { describe, expect, it } from "vitest";
import { handlers } from "../src/handlers/index.js";
import { processRange, type RangeDeps } from "../src/pipeline.js";
import { useTestDatabase } from "./helpers/db.js";
import { dumpChainState } from "./helpers/dump.js";
import { FakeChain, eventLog, hash } from "./helpers/fakeChain.js";

const CHAIN = 31337;
const TIMELOCK: Address = "0x00000000000000000000000000000000000000e7";
const PROXY: Address = "0x00000000000000000000000000000000000000e8";
const IMPL: Address = "0x00000000000000000000000000000000000000e9";
const OP: Hex = hash("0a");
const T0 = 1_700_000_000n;

type Pos = { blockNumber: bigint; blockHash: Hex; txHash: Hex; logIndex: number };
type BlockSpec = (at: (tx: string, logIndex: number) => Pos) => Log[];

const scheduled = (p: Pos) => eventLog(timelockControllerAbi, TIMELOCK, p, "CallScheduled", { id: OP, index: 0n, target: PROXY, value: 0n, data: "0x1234", predecessor: zeroHash, delay: 172_800n });
const upgradedLog = (p: Pos) => eventLog(swapManagerAbi, PROXY, p, "Upgraded", { implementation: IMPL });

describe("Timelock with a fake node", () => {
  const db = useTestDatabase();

  function write(fake: FakeChain, from: bigint, tag: string, specs: BlockSpec[]): void {
    for (const n of [...fake.blocks.keys()]) if (n >= from) fake.blocks.delete(n);
    fake.logs = fake.logs.filter((log) => (log.blockNumber ?? 0n) < from);
    specs.forEach((spec, i) => {
      const n = from + BigInt(i);
      const block = fake.addBlock(n, `${n}${tag}`, T0 + n * 12n);
      fake.logs.push(...spec((tx, logIndex) => ({ blockNumber: n, blockHash: block.hash, txHash: hash(tx), logIndex })));
    });
  }
  async function setup(): Promise<FakeChain> {
    const fake = new FakeChain();
    write(fake, 1n, "a", [() => []]);
    await db().contract.createMany({
      data: [
        { chainId: CHAIN, address: TIMELOCK, kind: ContractKind.TIMELOCK, startBlock: 1n },
        { chainId: CHAIN, address: PROXY, kind: ContractKind.SWAP_MANAGER, startBlock: 1n },
      ],
    });
    return fake;
  }
  const deps = (fake: FakeChain): RangeDeps => ({ prisma: db(), client: fake.client(), chainId: CHAIN, handlers, batchSize: 10, mismatchRetryDelayMs: 0 });
  const tags = async () => (await db().indexerError.findMany({ where: { chainId: CHAIN }, orderBy: { id: "asc" } })).map((e) => e.context?.split(" ")[0]);

  it("the first Upgraded of a proxy is its creation; a later one with no CallExecuted writes IndexerError rows", async () => {
    const fake = await setup();
    write(fake, 2n, "a", [(at) => [upgradedLog(at("c2", 0))], (at) => [upgradedLog(at("u3", 0))]]);
    await processRange(deps(fake), 2n, 3n);
    const rows = await db().proxyUpgrade.findMany({ where: { chainId: CHAIN }, orderBy: { blockNumber: "asc" } });
    expect(rows.map((r) => ({ block: r.blockNumber, operation: r.timelockOperationId }))).toEqual([
      { block: 2n, operation: null },
      { block: 3n, operation: null },
    ]);
    // No timelock call for it, and getUpgrader() cannot be read on the fake node: both are reported, the block goes on.
    expect(await tags()).toEqual(["upgradeWithoutTimelock", "upgraderRead"]);
    expect((await db().checkpoint.findUniqueOrThrow({ where: { chainId: CHAIN } })).lastBlockNumber).toBe(3n);
  });

  it("an Upgraded pairs only with a CallExecuted whose target is the proxy, not with the next one of the tx", async () => {
    const fake = await setup();
    const OTHER: Address = "0x00000000000000000000000000000000000000ea";
    write(fake, 2n, "a", [
      (at) => [upgradedLog(at("c2", 0))],
      (at) => [upgradedLog(at("u3", 0)), eventLog(timelockControllerAbi, TIMELOCK, at("u3", 1), "CallExecuted", { id: OP, index: 0n, target: OTHER, value: 0n, data: "0x" })],
    ]);
    await processRange(deps(fake), 2n, 3n);
    const later = await db().proxyUpgrade.findFirstOrThrow({ where: { chainId: CHAIN, blockNumber: 3n } });
    expect(later.timelockOperationId).toBeNull();
    expect((await tags())[0]).toBe("upgradeWithoutTimelock");
  });

  it("a reorg that cancels the second schedule of a cancelled id brings the row back to its cancelled first cycle", async () => {
    const fake = await setup();
    write(fake, 2n, "a", [
      (at) => [scheduled(at("s2", 0)), eventLog(timelockControllerAbi, TIMELOCK, at("s2", 1), "CallSalt", { id: OP, salt: hash("5a") })],
      (at) => [eventLog(timelockControllerAbi, TIMELOCK, at("x3", 0), "Cancelled", { id: OP })],
      (at) => [scheduled(at("r4", 0))],
    ]);
    await processRange(deps(fake), 2n, 4n);
    const second = await db().timelockOperation.findFirstOrThrow({ where: { chainId: CHAIN } });
    expect({ status: second.status, scheduledTx: second.scheduledTxHash, salt: second.salt }).toEqual({ status: TimelockOpStatus.SCHEDULED, scheduledTx: hash("r4"), salt: null });

    write(fake, 4n, "b", [() => [], () => []]);
    const result = await processRange(deps(fake), 5n, 5n);
    expect(result.reorgs.map((r) => r.common.number)).toEqual([3n]);
    const first = await db().timelockOperation.findFirstOrThrow({ where: { chainId: CHAIN } });
    expect({ status: first.status, scheduledTx: first.scheduledTxHash, salt: first.salt, closedTx: first.closedTxHash }).toEqual({
      status: TimelockOpStatus.CANCELLED,
      scheduledTx: hash("s2"),
      salt: hash("5a"),
      closedTx: hash("x3"),
    });

    const after = await dumpChainState(db(), CHAIN);
    for (const table of ["timelockCall", "timelockOperation", "rawEvent", "block", "checkpoint"] as const) {
      await (db()[table] as unknown as { deleteMany: (args: object) => Promise<unknown> }).deleteMany({ where: { chainId: CHAIN } });
    }
    await processRange(deps(fake), 2n, 5n);
    expect(await dumpChainState(db(), CHAIN)).toEqual(after);
  });
});
