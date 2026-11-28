// Step 13 of localHelpers/indexer-roadmap.md with a fake node: PositionCost and TransferCost written at the end of every
// block by the function shared with the API (@oam/db, positionCost.ts), with wallet links and price declarations that
// the test writes as the API would, a declaration arriving after the transfer, and a reorg. The real handlers of the
// Index run (none of them reads over RPC); the Index row is written by the test.
import { recomputeCostsOfUsers, type PrismaClient } from "@oam/db";
import type { Address, Hex, Log } from "viem";
import { describe, expect, it } from "vitest";
import { handlers } from "../src/handlers/index.js";
import { processRange, type RangeDeps } from "../src/pipeline.js";
import { insertIndexContract } from "../src/repositories/contracts.js";
import { insertIndex } from "../src/repositories/indexes.js";
import { resetDatabase, useTestDatabase } from "./helpers/db.js";
import { dumpChainState } from "./helpers/dump.js";
import { FakeChain, hash, indexEventLog, transferLog } from "./helpers/fakeChain.js";

const CHAIN = 31337;
const INDEX: Address = "0x00000000000000000000000000000000000000a1";
const ZERO: Address = "0x0000000000000000000000000000000000000000";
/** ALICE and ALICE2 are the same person (linked); BOB is another. */
const ALICE: Address = "0x00000000000000000000000000000000000000c3";
const ALICE2: Address = "0x00000000000000000000000000000000000000c4";
const BOB: Address = "0x00000000000000000000000000000000000000d4";
const E18 = 10n ** 18n;
const T0 = 1_700_000_000n;

type Pos = { blockNumber: bigint; blockHash: Hex; txHash: Hex; logIndex: number };
type BlockSpec = (at: (tx: string, logIndex: number) => Pos) => Log[];

/** A mint of `shares` for `usdc` (6 decimals): Transfer(0, user) then SharesMinted, as the Index emits them. */
const mint = (at: (tx: string, logIndex: number) => Pos, tx: string, user: Address, shares: bigint, usdc: bigint): Log[] => [
  transferLog(INDEX, at(tx, 0), ZERO, user, shares),
  indexEventLog(INDEX, at(tx, 1), "SharesMinted", { user, sharesMinted: shares, asset0Amount: 1n, asset1Amount: 1n, usdcAmountIn: usdc, feeAmount: 0n }),
];

describe("position cost with a fake node", () => {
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
  /** The Index registered, ALICE and ALICE2 linked: the user input the API would have written. */
  async function setup(prisma: PrismaClient = db()): Promise<FakeChain> {
    const fake = new FakeChain();
    write(fake, 1n, "a", [() => []]);
    await insertIndexContract(prisma, CHAIN, INDEX, 1n);
    await insertIndex(prisma, {
      chainId: CHAIN,
      address: INDEX,
      name: "Index T",
      symbol: "IDXT",
      asset0: "0x00000000000000000000000000000000000000f0",
      asset1: "0x00000000000000000000000000000000000000f1",
      feePercentage: 10_000,
      assetManager: BOB,
      weight0: 500_000,
      weight1: 500_000,
      createdBlock: 1n,
      createdTxHash: hash("c1"),
      createdAt: new Date(Number(T0) * 1000),
    });
    const group = await prisma.walletGroup.create({ data: {} });
    await prisma.walletLink.createMany({ data: [ALICE, ALICE2].map((address) => ({ address, groupId: group.id, signature: "0x" })) });
    return fake;
  }
  const deps = (fake: FakeChain): RangeDeps => ({ prisma: db(), client: fake.client(), chainId: CHAIN, handlers, batchSize: 10, mismatchRetryDelayMs: 0 });
  const cost = async (user: Address) => {
    const row = await db().positionCost.findUnique({ where: { chainId_indexAddress_user: { chainId: CHAIN, indexAddress: INDEX, user } } });
    return row === null ? null : { cost: BigInt(row.costBasisUsd.toFixed()), unknown: BigInt(row.unknownCostShares.toFixed()), pnl: BigInt(row.realizedPnlUsd.toFixed()) };
  };
  const transferCost = async (tx: string) => {
    const row = await db().transferCost.findFirst({ where: { transfer: { chainId: CHAIN, txHash: hash(tx) } } });
    return row === null ? null : { self: row.selfTransfer, cost: row.costBasisUsd === null ? null : BigInt(row.costBasisUsd.toFixed()) };
  };

  /** Block 2: ALICE mints 1 000 shares for 1 000 USDC. Block 3: ALICE sends 300 to ALICE2 (linked) and 200 to BOB. */
  const chainA = (fake: FakeChain) =>
    write(fake, 2n, "a", [
      (at) => mint(at, "m2", ALICE, 1_000n * E18, 1_000_000_000n),
      (at) => [transferLog(INDEX, at("s3", 0), ALICE, ALICE2, 300n * E18), transferLog(INDEX, at("o3", 1), ALICE, BOB, 200n * E18)],
    ]);

  it("writes the cost at the end of each block: linked wallets share it, another person gets unknown-cost shares", async () => {
    const fake = await setup();
    chainA(fake);
    await processRange(deps(fake), 2n, 3n);
    expect(await cost(ALICE)).toEqual({ cost: 500n * E18, unknown: 0n, pnl: 0n });
    expect(await cost(ALICE2)).toEqual({ cost: 300n * E18, unknown: 0n, pnl: 0n });
    expect(await cost(BOB)).toEqual({ cost: 0n, unknown: 200n * E18, pnl: 0n });
    expect(await transferCost("s3")).toEqual({ self: true, cost: 300n * E18 });
    expect(await transferCost("o3")).toEqual({ self: false, cost: null });
  });

  it("a declaration written later, then recomputeCostsOfUsers (what the API calls), gives BOB a known cost", async () => {
    const fake = await setup();
    chainA(fake);
    await processRange(deps(fake), 2n, 3n);
    await db().transferCostDeclaration.create({ data: { chainId: CHAIN, txHash: hash("o3"), indexAddress: INDEX, recipient: BOB, pricePerShareUsd: (12n * E18 / 10n).toString() } });
    await db().$transaction((tx) => recomputeCostsOfUsers(tx, CHAIN, INDEX, [BOB]));
    expect(await cost(BOB)).toEqual({ cost: 240n * E18, unknown: 0n, pnl: 0n });
    expect(await transferCost("o3")).toEqual({ self: false, cost: 240n * E18 });
    // A redeem of BOB later in the chain realizes his PnL on the declared cost.
    write(fake, 4n, "a", [
      (at) => [
        transferLog(INDEX, at("r4", 0), BOB, ZERO, 100n * E18),
        indexEventLog(INDEX, at("r4", 1), "SharesBurned", { user: BOB, sharesBurned: 100n * E18, asset0Amount: 1n, asset1Amount: 1n, usdcAmountOut: 150_000_000n, feeAmount: 0n }),
      ],
    ]);
    await processRange(deps(fake), 4n, 4n);
    expect(await cost(BOB)).toEqual({ cost: 120n * E18, unknown: 0n, pnl: 30n * E18 });
  });

  it("a reorg that cancels the transfers gives ALICE back her whole cost and drops their TransferCost rows, as a replay does", async () => {
    const fake = await setup();
    chainA(fake);
    await processRange(deps(fake), 2n, 3n);

    write(fake, 3n, "b", [() => [], () => []]);
    const result = await processRange(deps(fake), 4n, 4n);
    expect(result.reorgs).toHaveLength(1);
    expect(await cost(ALICE)).toEqual({ cost: 1_000n * E18, unknown: 0n, pnl: 0n });
    expect(await db().transferCost.count()).toBe(0);
    // ALICE2 and BOB had only the cancelled transfers: their positions are gone, and their costs with them (cascade).
    expect(await cost(ALICE2)).toBeNull();
    expect(await cost(BOB)).toBeNull();

    const after = await dumpChainState(db(), CHAIN);
    await resetDatabase(db());
    const again = await setup();
    again.blocks.clear();
    for (const [n, block] of fake.blocks) again.blocks.set(n, block);
    again.logs = fake.logs;
    await processRange(deps(again), 2n, 4n);
    expect(await dumpChainState(db(), CHAIN)).toEqual(after);
  });
});
