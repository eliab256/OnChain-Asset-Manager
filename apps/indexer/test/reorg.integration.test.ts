// Reorg (roadmap step 7, db.md "Reorg"): walk back to the common block, rollback in one transaction, resume.
// Fake node and test database: the chain is rewritten between two calls, which a real node cannot do at will.
// The real Transfer handler runs; IndexCreated is a test handler that writes Contract, Index and Token without the RPC
// reads of the real one (the fake node does not serve eth_call). The same against anvil is in reorg.anvil.integration.test.ts.
import { ContractKind, type PrismaClient } from "@oam/db";
import type { Address, Hex, Log } from "viem";
import { afterEach, describe, expect, it } from "vitest";
import { indexInitialized, sharesBurned, transfer } from "../src/handlers/indexContract.js";
import { processRange, type HandlerMap, type RangeDeps } from "../src/pipeline.js";
import { NoCommonAncestorError, ReorgTooDeepError } from "../src/reorg.js";
import { insertIndexContract } from "../src/repositories/contracts.js";
import { insertIndex } from "../src/repositories/indexes.js";
import { recomputeIndexState } from "../src/repositories/state.js";
import { hasToken, insertToken } from "../src/repositories/tokens.js";
import { backfill, catchUpRound } from "../src/runner.js";
import { resetDatabase, useTestDatabase } from "./helpers/db.js";
import { dumpChainState } from "./helpers/dump.js";
import { FakeChain, hash, indexCreatedLog, indexEventLog, transferLog, type LogFilter } from "./helpers/fakeChain.js";

const CHAIN = 31337;
const MANAGER: Address = "0x00000000000000000000000000000000000000e1";
const INDEX: Address = "0x00000000000000000000000000000000000000a1";
const NEW_INDEX: Address = "0x00000000000000000000000000000000000000a2";
const ALICE: Address = "0x00000000000000000000000000000000000000c3";
const BOB: Address = "0x00000000000000000000000000000000000000d4";
const CAROL: Address = "0x00000000000000000000000000000000000000c5";
const ZERO: Address = "0x0000000000000000000000000000000000000000";
const ASSETS: Record<string, [Address, Address]> = {
  [INDEX]: ["0x00000000000000000000000000000000000000f0", "0x00000000000000000000000000000000000000f1"],
  [NEW_INDEX]: ["0x00000000000000000000000000000000000000f2", "0x00000000000000000000000000000000000000f3"],
};

/** IndexCreated without RPC reads: Contract, Index with fixed name and symbol, Token of both assets. */
const handlers: HandlerMap = {
  IndexCreated: {
    kinds: [ContractKind.INDEX_MANAGER],
    async handle({ db, chainId, block, log }) {
      const { indexAddress, asset0, asset1, asset0Weight, asset1Weight, feePercentage, assetManager } = log.args;
      await insertIndexContract(db, chainId, indexAddress, block.number);
      await insertIndex(db, {
        chainId,
        address: indexAddress,
        name: "Index T",
        symbol: "IDXT",
        asset0,
        asset1,
        feePercentage,
        assetManager,
        weight0: Number(asset0Weight),
        weight1: Number(asset1Weight),
        createdBlock: block.number,
        createdTxHash: log.txHash,
        createdAt: block.timestamp,
      });
      for (const asset of [asset0, asset1]) {
        if (!(await hasToken(db, chainId, asset))) await insertToken(db, { chainId, address: asset, name: "T", symbol: "T", decimals: 18 });
      }
      return { addedContracts: [{ address: indexAddress, kind: ContractKind.INDEX }] };
    },
  },
  Transfer: transfer,
  // The real ones: they make no RPC read.
  IndexInitialized: indexInitialized,
  SharesBurned: sharesBurned,
};

type Event =
  | { block: bigint; tx: string; logIndex?: number; created: Address }
  | { block: bigint; tx: string; logIndex?: number; event: "IndexInitialized" | "SharesBurned"; args: Record<string, unknown> }
  | { block: bigint; tx: string; logIndex?: number; index?: Address; from: Address; to: Address; value: bigint };

/**
 * Writes blocks [from, to] into the fake node with hash bytes `${n}${tag}` (each one child of the previous block), and
 * replaces their logs with `events`. Blocks before `from` and their logs stay: that is the part both chains share.
 */
function rewrite(fake: FakeChain, from: bigint, to: bigint, tag: string, events: Event[]): void {
  for (let n = from; n <= to; n++) {
    if (n < 10n) {
      fake.addBlock(n, `${n}${tag}`);
      continue;
    }
    // From block 10 on `${n}${tag}` has 3 characters: 32 bytes made of the tag and the number instead.
    const blockHash: Hex = `0x${`${tag}${n.toString(16).padStart(8, "0")}`.padEnd(64, tag)}`;
    fake.blocks.set(n, { hash: blockHash, parentHash: fake.blocks.get(n - 1n)?.hash ?? hash("00"), timestamp: 1_700_000_000n + n * 12n });
  }
  for (const n of [...fake.blocks.keys()]) if (n > to) fake.blocks.delete(n);
  const at = (event: Event) => ({ blockNumber: event.block, blockHash: fake.blocks.get(event.block)?.hash ?? hash("00"), txHash: hash(event.tx), logIndex: event.logIndex ?? 0 });
  const logs: Log[] = events.map((event) => {
    if ("created" in event) {
      const [asset0, asset1] = ASSETS[event.created] ?? [ZERO, ZERO];
      return indexCreatedLog(MANAGER, at(event), { indexAddress: event.created, asset0, asset1, asset0Weight: 500_000n, asset1Weight: 500_000n, feePercentage: 10_000n, assetManager: ALICE });
    }
    if ("event" in event) return indexEventLog(INDEX, at(event), event.event, event.args);
    return transferLog(event.index ?? INDEX, at(event), event.from, event.to, event.value);
  });
  fake.logs = [...fake.logs.filter((log) => (log.blockNumber ?? 0n) < from), ...logs];
}

/**
 * Chain A, blocks 1..5: INDEX created in block 1, 10 shares minted to ALICE in block 2, 4 from ALICE to BOB in block 4,
 * 5 minted to BOB in block 5. Block 3 is empty.
 */
function chainA(): FakeChain {
  const fake = new FakeChain();
  rewrite(fake, 1n, 5n, "a", [
    { block: 1n, tx: "a1", created: INDEX },
    { block: 2n, tx: "a2", from: ZERO, to: ALICE, value: 10n },
    { block: 4n, tx: "a4", from: ALICE, to: BOB, value: 4n },
    { block: 5n, tx: "a5", from: ZERO, to: BOB, value: 5n },
  ]);
  return fake;
}

/** Chain B on top of A from block 4: 7 minted to CAROL in block 4, block 5 empty, 3 from ALICE to CAROL in block 6. */
function forkFrom4(fake: FakeChain): void {
  rewrite(fake, 4n, 6n, "b", [
    { block: 4n, tx: "b4", from: ZERO, to: CAROL, value: 7n },
    { block: 6n, tx: "b6", from: ALICE, to: CAROL, value: 3n },
  ]);
}

function getLogsFilters(fake: FakeChain): { from: bigint; to: bigint; addresses: string[] }[] {
  return fake.calls
    .filter((call) => call.method === "eth_getLogs")
    .map((call) => {
      const filter = call.params[0] as LogFilter;
      const addresses = filter.address === undefined ? [] : Array.isArray(filter.address) ? filter.address : [filter.address];
      return { from: BigInt(filter.fromBlock), to: BigInt(filter.toBlock), addresses: addresses.map((a) => a.toLowerCase()) };
    });
}

const big = (value: { toFixed: () => string }) => BigInt(value.toFixed());

describe("reorg", () => {
  const db = useTestDatabase();

  function deps(fake: FakeChain): RangeDeps {
    return { prisma: db(), client: fake.client(), chainId: CHAIN, handlers, batchSize: 10, mismatchRetryDelayMs: 0 };
  }
  async function registerManager(prisma: PrismaClient = db()): Promise<void> {
    await prisma.contract.create({ data: { chainId: CHAIN, address: MANAGER, kind: ContractKind.INDEX_MANAGER, startBlock: 1n } });
  }
  /** The state a replay of the node's current chain gives, on an emptied database. Leaves that state in the DB. */
  async function replay(fake: FakeChain, to: bigint) {
    await resetDatabase(db());
    await registerManager();
    await processRange(deps(fake), 1n, to);
    return dumpChainState(db(), CHAIN);
  }
  async function balances(index: Address = INDEX): Promise<Record<string, bigint>> {
    const rows = await db().position.findMany({ where: { chainId: CHAIN, indexAddress: index }, orderBy: { user: "asc" } });
    return Object.fromEntries(rows.map((row) => [row.user, big(row.balance)]));
  }

  it("rolls back the cancelled blocks, indexes the new ones, and ends as a replay of the new chain", async () => {
    const fake = chainA();
    await registerManager();
    await processRange(deps(fake), 1n, 5n);
    expect(await balances()).toEqual({ [ALICE]: 6n, [BOB]: 9n });

    forkFrom4(fake);
    const result = await processRange(deps(fake), 6n, 6n);

    expect(result.reorgs).toHaveLength(1);
    expect(result.reorgs[0]).toMatchObject({ detectedAt: 6n, common: { number: 3n, hash: hash("3a") }, depth: 2 });
    expect(result.reorgs[0]?.summary).toMatchObject({ blocks: 2, shareTransfers: 2, indexes: 0, contracts: 0, recomputedIndexes: 1 });
    expect(result).toMatchObject({ lastBlock: 6n, blocksProcessed: 3 });
    // BOB only had rows in the cancelled blocks: his position is gone, as a replay would never create it.
    expect(await balances()).toEqual({ [ALICE]: 7n, [CAROL]: 10n });
    const index = await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: CHAIN, address: INDEX } } });
    expect({ totalSupply: big(index.totalSupply), holderCount: index.holderCount, updatedBlock: index.updatedBlock }).toEqual({ totalSupply: 17n, holderCount: 2, updatedBlock: 6n });
    expect(await db().shareTransfer.count({ where: { txHash: { in: [hash("a4"), hash("a5")] } } })).toBe(0);
    // The IndexerError of the detection is a diary entry: it stays.
    expect(await db().indexerError.findMany({ select: { blockNumber: true, kind: true, context: true } })).toEqual([{ blockNumber: 6n, kind: "parentHashMismatch", context: null }]);

    const after = await dumpChainState(db(), CHAIN);
    expect(await replay(fake, 6n)).toEqual(after);
  });

  it("finds a reorg of several blocks when it resumes after a stop, walking back past n − 1", async () => {
    const fake = chainA();
    await registerManager();
    await processRange(deps(fake), 1n, 5n);

    // While the indexer is stopped, everything after block 1 is replaced and the chain grows to block 7.
    rewrite(fake, 2n, 7n, "c", [
      { block: 3n, tx: "c3", from: ZERO, to: BOB, value: 8n },
      { block: 7n, tx: "c7", from: BOB, to: CAROL, value: 2n },
    ]);
    await catchUpRound(deps(fake), 1n)(new AbortController().signal);

    expect(await db().checkpoint.findUnique({ where: { chainId: CHAIN }, select: { lastBlockNumber: true, lastBlockHash: true } })).toEqual({
      lastBlockNumber: 7n,
      lastBlockHash: hash("7c"),
    });
    // ALICE's mint of block 2 is cancelled: her position goes, she had no row in the new chain.
    expect(await balances()).toEqual({ [BOB]: 6n, [CAROL]: 2n });
    const after = await dumpChainState(db(), CHAIN);
    expect(await replay(fake, 7n)).toEqual(after);
  });

  it("rolls back when a block processed again is stored with another hash", async () => {
    const fake = chainA();
    await registerManager();
    await processRange(deps(fake), 1n, 5n);

    rewrite(fake, 4n, 5n, "d", [{ block: 5n, tx: "d5", from: ALICE, to: CAROL, value: 1n }]);
    const result = await processRange(deps(fake), 1n, 5n);

    expect(result.reorgs.map((reorg) => [reorg.detectedAt, reorg.common.number])).toEqual([[4n, 3n]]);
    expect(await balances()).toEqual({ [ALICE]: 9n, [CAROL]: 1n });
    const after = await dumpChainState(db(), CHAIN);
    expect(await replay(fake, 5n)).toEqual(after);
  });

  it("removes an Index created in a cancelled block from Index, Token, Contract and the getLogs filter", async () => {
    const fake = chainA();
    rewrite(fake, 4n, 5n, "a", [
      { block: 4n, tx: "a4", from: ALICE, to: BOB, value: 4n },
      { block: 4n, tx: "e4", logIndex: 1, created: NEW_INDEX },
      { block: 5n, tx: "e5", index: NEW_INDEX, from: ZERO, to: ALICE, value: 2n },
    ]);
    await registerManager();
    await processRange(deps(fake), 1n, 5n);
    expect(await db().contract.count({ where: { address: NEW_INDEX } })).toBe(1);
    expect(await balances(NEW_INDEX)).toEqual({ [ALICE]: 2n });

    forkFrom4(fake);
    const earlier = getLogsFilters(fake).length;
    const result = await processRange(deps(fake), 6n, 6n);

    expect(result.reorgs[0]?.summary).toMatchObject({ indexes: 1, contracts: 1, tokens: 2 });
    expect(await db().contract.count({ where: { address: NEW_INDEX } })).toBe(0);
    expect(await db().index.count({ where: { address: NEW_INDEX } })).toBe(0);
    expect(await db().position.count({ where: { indexAddress: NEW_INDEX } })).toBe(0);
    expect((await db().token.findMany({ orderBy: { address: "asc" } })).map((t) => t.address)).toEqual(ASSETS[INDEX]);
    // The first getLogs (before the rollback) still had NEW_INDEX; the one after it no longer does.
    const filters = getLogsFilters(fake).slice(earlier);
    expect(filters.map((f) => [f.from, f.to, f.addresses.includes(NEW_INDEX)])).toEqual([
      [6n, 6n, true],
      [4n, 6n, false],
    ]);
    expect(result.addedContracts).toEqual([]);
    const after = await dumpChainState(db(), CHAIN);
    expect(await replay(fake, 6n)).toEqual(after);
  });

  it("rolls back a chain rewound under the checkpoint as soon as the block at the head differs", async () => {
    const fake = chainA();
    await registerManager();
    await processRange(deps(fake), 1n, 5n);

    // Rewound to block 3 (evm_revert), then one new block: the head (4) is below the checkpoint (5).
    rewrite(fake, 4n, 4n, "b", [{ block: 4n, tx: "b4", from: ZERO, to: CAROL, value: 7n }]);
    await catchUpRound(deps(fake), 1n)(new AbortController().signal);

    expect(await db().checkpoint.findUnique({ where: { chainId: CHAIN }, select: { lastBlockNumber: true, lastBlockHash: true } })).toEqual({
      lastBlockNumber: 4n,
      lastBlockHash: hash("4b"),
    });
    expect(await balances()).toEqual({ [ALICE]: 10n, [CAROL]: 7n });
    const after = await dumpChainState(db(), CHAIN);
    expect(await replay(fake, 4n)).toEqual(after);
  });

  it("waits, without rolling back, when the head below the checkpoint is the stored block (a provider behind)", async () => {
    const fake = chainA();
    await registerManager();
    await processRange(deps(fake), 1n, 5n);
    const before = await dumpChainState(db(), CHAIN);

    fake.head = 3n;
    await catchUpRound(deps(fake), 1n)(new AbortController().signal);
    expect(await dumpChainState(db(), CHAIN)).toEqual(before);
  });

  it("backfill rolls back a rewound chain too, then indexes up to the head", async () => {
    const fake = chainA();
    await registerManager();
    await processRange(deps(fake), 1n, 5n);

    rewrite(fake, 3n, 4n, "b", [{ block: 4n, tx: "b4", from: ALICE, to: CAROL, value: 1n }]);
    const fixed = {
      indexManager: MANAGER,
      router: "0x00000000000000000000000000000000000000b2",
      priceFeedManager: "0x00000000000000000000000000000000000000b3",
      swapManager: "0x00000000000000000000000000000000000000b4",
      multiSigWallet: "0x00000000000000000000000000000000000000b5",
      timelock: "0x00000000000000000000000000000000000000b6",
      startBlock: 1n,
    };
    const { range } = await backfill(deps(fake), fixed);

    expect(range.reorgs.map((reorg) => [reorg.detectedAt, reorg.common.number, reorg.depth])).toEqual([[5n, 2n, 3]]);
    expect(range.lastBlock).toBe(4n);
    expect(await balances()).toEqual({ [ALICE]: 9n, [CAROL]: 1n });
  });

  describe("with the finality limit on", () => {
    const limited = (fake: FakeChain): RangeDeps => ({ ...deps(fake), reorgFinalityLimit: true });

    it("rolls back down to the finalized block itself", async () => {
      const fake = chainA();
      await registerManager();
      await processRange(deps(fake), 1n, 5n);

      forkFrom4(fake);
      fake.finalized = 3n;
      const result = await processRange(limited(fake), 6n, 6n);

      expect(result.reorgs.map((reorg) => reorg.common.number)).toEqual([3n]);
      const after = await dumpChainState(db(), CHAIN);
      expect(await replay(fake, 6n)).toEqual(after);
    });

    it("stops without deleting anything when the common block is below the finalized one", async () => {
      const fake = chainA();
      await registerManager();
      await processRange(deps(fake), 1n, 5n);
      const before = await dumpChainState(db(), CHAIN);

      // Blocks 4 and 5 replaced while the node says block 4 is final: block 4 itself changed.
      forkFrom4(fake);
      fake.finalized = 4n;
      const error = await processRange(limited(fake), 6n, 6n).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ReorgTooDeepError);
      expect(error).toMatchObject({ detectedAt: 6n, finalizedBlock: 4n, finalitySource: "finalized tag" });
      expect(await dumpChainState(db(), CHAIN)).toEqual(before);
      const kinds = (await db().indexerError.findMany({ orderBy: { id: "asc" } })).map((row) => row.kind);
      expect(kinds).toEqual(["parentHashMismatch", "reorgTooDeep"]);
    });

    it("stops on a chain rewound under the finalized block too", async () => {
      const fake = chainA();
      await registerManager();
      await processRange(deps(fake), 1n, 5n);

      rewrite(fake, 3n, 3n, "b", []);
      fake.finalized = 3n;
      await expect(catchUpRound(limited(fake), 1n)(new AbortController().signal)).rejects.toThrow(ReorgTooDeepError);
      expect(await db().checkpoint.findUnique({ where: { chainId: CHAIN }, select: { lastBlockNumber: true } })).toEqual({ lastBlockNumber: 5n });
    });

    it("falls back to head − 64 when the node rejects the finalized tag", async () => {
      const fake = chainA();
      await registerManager();
      await processRange(deps(fake), 1n, 5n);
      // 70 blocks on top of A, then a reorg of the last 10: block 66 = head − 64 is the floor.
      rewrite(fake, 6n, 75n, "a", []);
      await processRange(deps(fake), 6n, 75n);
      fake.finalized = "unsupported";

      rewrite(fake, 66n, 76n, "b", []);
      const result = await processRange(limited(fake), 76n, 76n);
      expect(result.reorgs.map((reorg) => reorg.common.number)).toEqual([65n]);

      // Head 77, floor 13: a reorg from block 10 (common block 9) goes below it.
      rewrite(fake, 10n, 77n, "c", []);
      const error = await processRange(limited(fake), 77n, 77n).catch((e: unknown) => e);
      expect(error).toMatchObject({ name: "ReorgTooDeepError", finalizedBlock: 13n, finalitySource: "fallback depth" });
    });
  });

  describe("a rollback that fails halfway", () => {
    afterEach(async () => {
      await db().$executeRawUnsafe(`DROP TRIGGER IF EXISTS reorg_test_fail ON "Checkpoint"`);
      await db().$executeRawUnsafe(`DROP FUNCTION IF EXISTS reorg_test_fail()`);
    });

    it("leaves the database as it was, with the checkpoint on a stored block, and succeeds on the next run", async () => {
      const fake = chainA();
      await registerManager();
      await processRange(deps(fake), 1n, 5n);
      const before = await dumpChainState(db(), CHAIN);

      // The checkpoint is the last write of the rollback: failing there, every delete and recompute was already done.
      await db().$executeRawUnsafe(`CREATE FUNCTION reorg_test_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'checkpoint update refused by the test'; END $$ LANGUAGE plpgsql`);
      await db().$executeRawUnsafe(`CREATE TRIGGER reorg_test_fail BEFORE UPDATE ON "Checkpoint" FOR EACH ROW EXECUTE FUNCTION reorg_test_fail()`);
      forkFrom4(fake);
      await expect(processRange(deps(fake), 6n, 6n)).rejects.toThrow(/checkpoint update refused/);

      expect(await dumpChainState(db(), CHAIN)).toEqual(before);
      expect(await db().block.count({ where: { chainId: CHAIN, number: (await db().checkpoint.findUniqueOrThrow({ where: { chainId: CHAIN } })).lastBlockNumber } })).toBe(1);

      await db().$executeRawUnsafe(`DROP TRIGGER reorg_test_fail ON "Checkpoint"`);
      const result = await processRange(deps(fake), 6n, 6n);
      expect(result.reorgs).toHaveLength(1);
      const after = await dumpChainState(db(), CHAIN);
      expect(await replay(fake, 6n)).toEqual(after);
    });
  });

  describe("seed and redeem (roadmap step 9)", () => {
    /** The seed of INDEX in block 2: 100 shares to ALICE for 7 + 9 units of the assets, worth 60 + 40 USD. */
    const seed: Event[] = [
      { block: 2n, tx: "s2", logIndex: 0, from: ZERO, to: ALICE, value: 100n },
      {
        block: 2n,
        tx: "s2",
        logIndex: 1,
        event: "IndexInitialized",
        args: { depositor: ALICE, asset0Amount: 7n, asset1Amount: 9n, asset0UsdValue: 60n, asset1UsdValue: 40n, sharesMinted: 100n },
      },
    ];
    const indexRow = () => db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: CHAIN, address: INDEX } } });

    it("a cancelled IndexInitialized takes the Index back to not initialized, initializer included", async () => {
      const fake = new FakeChain();
      rewrite(fake, 1n, 3n, "a", [{ block: 1n, tx: "a1", created: INDEX }, ...seed]);
      await registerManager();
      await processRange(deps(fake), 1n, 3n);
      // The initializer comes from step 10: set by hand, it must go back to null with the seed.
      await db().index.update({ where: { chainId_address: { chainId: CHAIN, address: INDEX } }, data: { initializer: ALICE } });
      expect(await indexRow()).toMatchObject({ initialized: true, initializedBlock: 2n });

      rewrite(fake, 2n, 4n, "b", []);
      const result = await processRange(deps(fake), 4n, 4n);
      expect(result.reorgs.map((r) => r.common.number)).toEqual([1n]);
      const row = await indexRow();
      expect({
        initialized: row.initialized,
        initializedBlock: row.initializedBlock,
        initializedAt: row.initializedAt,
        initializer: row.initializer,
        reserve0: big(row.reserve0),
        reserve1: big(row.reserve1),
        totalSupply: big(row.totalSupply),
        holderCount: row.holderCount,
      }).toEqual({ initialized: false, initializedBlock: null, initializedAt: null, initializer: null, reserve0: 0n, reserve1: 0n, totalSupply: 0n, holderCount: 0 });
      expect(await db().trade.count({ where: { chainId: CHAIN } })).toBe(0);
      expect(await balances()).toEqual({});

      const after = await dumpChainState(db(), CHAIN);
      expect(await replay(fake, 4n)).toEqual(after);
    });

    it("a cancelled SharesBurned gives back its reserves, fees and redeem totals, and the surviving one stays counted", async () => {
      /** A redeem of ALICE: Transfer(ALICE, 0) and SharesBurned in the same tx. */
      const redeem = (block: bigint, tx: string, shares: bigint, asset0: bigint, asset1: bigint, usdc: bigint, fee: bigint): Event[] => [
        { block, tx, logIndex: 0, from: ALICE, to: ZERO, value: shares },
        {
          block,
          tx,
          logIndex: 1,
          event: "SharesBurned",
          args: { user: ALICE, sharesBurned: shares, asset0Amount: asset0, asset1Amount: asset1, usdcAmountOut: usdc, feeAmount: fee },
        },
      ];
      const fake = new FakeChain();
      // Block 3 survives the reorg, block 4 does not.
      rewrite(fake, 1n, 4n, "a", [
        { block: 1n, tx: "a1", created: INDEX },
        ...seed,
        ...redeem(3n, "r3", 30n, 2n, 3n, 29_000n, 100n),
        ...redeem(4n, "r4", 10n, 1n, 1n, 9_000n, 50n),
      ]);
      await registerManager();
      await processRange(deps(fake), 1n, 4n);
      expect(big((await indexRow()).accruedFees)).toBe(150n);

      rewrite(fake, 4n, 5n, "b", []);
      const result = await processRange(deps(fake), 5n, 5n);
      expect(result.reorgs.map((r) => r.common.number)).toEqual([3n]);
      const row = await indexRow();
      expect({ reserve0: big(row.reserve0), reserve1: big(row.reserve1), accruedFees: big(row.accruedFees), totalSupply: big(row.totalSupply), updatedBlock: row.updatedBlock }).toEqual({
        reserve0: 5n,
        reserve1: 6n,
        accruedFees: 100n,
        totalSupply: 70n,
        updatedBlock: 3n,
      });
      const position = await db().position.findUniqueOrThrow({ where: { chainId_indexAddress_user: { chainId: CHAIN, indexAddress: INDEX, user: ALICE } } });
      expect({ balance: big(position.balance), sharesBurned: big(position.sharesBurned), usdcOut: big(position.usdcOut), feesPaid: big(position.feesPaid), seedUsdValue: big(position.seedUsdValue) }).toEqual({
        balance: 70n,
        sharesBurned: 30n,
        usdcOut: 29_000n,
        feesPaid: 100n,
        seedUsdValue: 100n,
      });

      const after = await dumpChainState(db(), CHAIN);
      expect(await replay(fake, 5n)).toEqual(after);
    });
  });

  it("stops without deleting anything when no stored block matches the node, down to the first one", async () => {
    const fake = chainA();
    await registerManager();
    await processRange(deps(fake), 1n, 5n);
    const before = await dumpChainState(db(), CHAIN);

    // Another chain under the same chain id: every block differs, block 1 included (an anvil restarted from scratch).
    rewrite(fake, 1n, 6n, "f", []);
    const reads = fake.count("eth_getBlockByNumber");
    await expect(processRange(deps(fake), 6n, 6n)).rejects.toThrow(NoCommonAncestorError);

    expect(await dumpChainState(db(), CHAIN)).toEqual(before);
    // Block 6, then block 1, the lowest stored one: the walk does not read blocks 5..2 to find out.
    expect(fake.count("eth_getBlockByNumber") - reads).toBe(2);
    const kinds = (await db().indexerError.findMany({ orderBy: { id: "asc" } })).map((row) => row.kind);
    expect(kinds).toEqual(["parentHashMismatch", "noCommonAncestor"]);
  });
});

describe("recomputation of Index and Position", () => {
  const db = useTestDatabase();

  it("gives the same values as the handlers' increments, and repairs values that are wrong", async () => {
    const fake = chainA();
    // On top of A: BOB gives everything back to ALICE (his balance goes to zero), a zero-value transfer to CAROL
    // (no position for her) and a self-transfer of ALICE.
    rewrite(fake, 5n, 5n, "a", [
      { block: 5n, tx: "a5", from: ZERO, to: BOB, value: 5n },
      { block: 5n, tx: "51", logIndex: 1, from: BOB, to: ALICE, value: 9n },
      { block: 5n, tx: "52", logIndex: 2, from: ALICE, to: CAROL, value: 0n },
      { block: 5n, tx: "53", logIndex: 3, from: ALICE, to: ALICE, value: 1n },
    ]);
    await db().contract.create({ data: { chainId: CHAIN, address: MANAGER, kind: ContractKind.INDEX_MANAGER, startBlock: 1n } });
    await processRange({ prisma: db(), client: fake.client(), chainId: CHAIN, handlers, batchSize: 10 }, 1n, 5n);
    const incremental = await dumpChainState(db(), CHAIN);
    // The dump holds numbers as strings (helpers/dump.ts, normalize).
    expect((incremental.Position ?? []).map((p) => [p.user, p.balance])).toEqual([
      [ALICE, "15"],
      [BOB, "0"],
    ]);

    await db().$transaction((tx) => recomputeIndexState(tx, CHAIN, INDEX));
    expect(await dumpChainState(db(), CHAIN)).toEqual(incremental);

    // Wrong values, and a position no event explains: the recomputation puts back the increments' result.
    await db().index.update({ where: { chainId_address: { chainId: CHAIN, address: INDEX } }, data: { totalSupply: 0, holderCount: 99, updatedBlock: 1n } });
    await db().position.updateMany({ where: { chainId: CHAIN }, data: { balance: 123 } });
    await db().position.create({ data: { chainId: CHAIN, indexAddress: INDEX, user: CAROL, balance: 1, updatedBlock: 5n } });
    await db().$transaction((tx) => recomputeIndexState(tx, CHAIN, INDEX));
    expect(await dumpChainState(db(), CHAIN)).toEqual(incremental);
  });
});
