// Reorg against anvil (roadmap step 7): real mints made with the SDK, then the chain is rewritten under the indexer,
// with evm_snapshot / evm_revert (another mint in place of the cancelled one) and with anvil_reorg (the same height,
// empty blocks in place of the mint). After the rollback the state must match the chain and a replay from scratch.
// Needs anvil with the deployment of deployments/31337.json; every transaction is reverted at the end.
import { protocolAddresses } from "@oam/abi";
import type { PrismaClient } from "@oam/db";
import { createTestClient, erc20Abi, http, type Address, type Hex, type PublicClient } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handlers } from "../src/handlers/index.js";
import type { RangeDeps } from "../src/pipeline.js";
import { backfill } from "../src/runner.js";
import { ANVIL_CHAIN_ID, probeAnvil, testRpcUrl } from "./helpers/anvil.js";
import { resetDatabase, useTestDatabase } from "./helpers/db.js";
import { dumpChainState } from "./helpers/dump.js";
import { prepareMint, type Minter } from "./helpers/mint.js";

const probe = await probeAnvil();
const fixed = protocolAddresses[ANVIL_CHAIN_ID];
const USDC = (amount: bigint) => amount * 10n ** 6n;
const big = (value: { toFixed: () => string }) => BigInt(value.toFixed());

describe.skipIf(probe.client === undefined)(`reorg against anvil${probe.reason === undefined ? "" : ` (skipped: ${probe.reason})`}`, () => {
  const db = useTestDatabase();
  const client = probe.client as PublicClient;
  const testClient = createTestClient({ mode: "anvil", transport: http(testRpcUrl(), { retryCount: 0 }) });
  const deps = (): RangeDeps => ({ prisma: db(), client, chainId: ANVIL_CHAIN_ID, handlers, batchSize: 2000 });
  let outer: Hex;
  let minter: Minter;
  let index: Address;
  /** Taken after prepareMint, so each test starts from the same chain with the mocks ready. */
  let ready: Hex;

  beforeAll(async () => {
    outer = await testClient.snapshot();
    minter = await prepareMint(testRpcUrl());
    index = minter.index.toLowerCase() as Address;
    ready = await testClient.snapshot();
  }, 60_000);
  beforeEach(async () => {
    // evm_revert consumes the snapshot: take it again for the next test.
    await testClient.revert({ id: ready });
    ready = await testClient.snapshot();
  });
  afterAll(async () => {
    await testClient.revert({ id: outer });
  });

  /** Positions, totalSupply and holderCount of the Index equal to the chain at its head. */
  async function expectMatchesChain(prisma: PrismaClient): Promise<void> {
    const positions = await prisma.position.findMany({ where: { chainId: ANVIL_CHAIN_ID, indexAddress: index } });
    for (const position of positions) {
      const onChain = await client.readContract({ address: index, abi: erc20Abi, functionName: "balanceOf", args: [position.user as Address] });
      expect({ user: position.user, balance: big(position.balance) }).toEqual({ user: position.user, balance: onChain });
    }
    const row = await prisma.index.findUniqueOrThrow({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: index } } });
    expect(big(row.totalSupply)).toBe(await client.readContract({ address: index, abi: erc20Abi, functionName: "totalSupply" }));
    expect(row.holderCount).toBe(positions.filter((p) => big(p.balance) > 0n).length);
  }

  /** The state of a replay from an empty database must be the one the rollback left. */
  async function expectSameAsReplay(): Promise<void> {
    const afterRollback = await dumpChainState(db(), ANVIL_CHAIN_ID);
    await resetDatabase(db());
    await backfill(deps(), fixed);
    expect(await dumpChainState(db(), ANVIL_CHAIN_ID)).toEqual(afterRollback);
  }

  it("evm_revert: a cancelled mint disappears, the mint that replaces it is indexed", async () => {
    const before = await testClient.snapshot();
    const common = await client.getBlockNumber({ cacheTime: 0 });
    const cancelled = await minter.mint(USDC(1_000n), "buyer");
    await backfill(deps(), fixed);
    expect(await db().trade.count({ where: { txHash: cancelled.transactionHash } })).toBe(1);

    await testClient.revert({ id: before });
    const replacing = await minter.mint(USDC(500n), "other");
    // One block more than the cancelled ones: the head must pass the checkpoint for the next block to show the reorg.
    await testClient.mine({ blocks: 1 });
    const { range } = await backfill(deps(), fixed);

    expect(range.reorgs.map((reorg) => reorg.common.number)).toEqual([common]);
    expect(await db().trade.count({ where: { txHash: cancelled.transactionHash } })).toBe(0);
    expect(await db().position.count({ where: { chainId: ANVIL_CHAIN_ID, indexAddress: index, user: minter.addressOf("buyer").toLowerCase() } })).toBe(0);
    expect(await db().trade.count({ where: { txHash: replacing.transactionHash } })).toBe(1);
    await expectMatchesChain(db());
    await expectSameAsReplay();
  });

  it("anvil_reorg: the blocks of a mint replaced by empty ones at the same height", async () => {
    const common = await client.getBlockNumber({ cacheTime: 0 });
    // mint() is 3 transactions: USDC to the buyer, approve, buy.
    const cancelled = await minter.mint(USDC(1_000n), "buyer");
    await backfill(deps(), fixed);
    const depth = Number((await client.getBlockNumber({ cacheTime: 0 })) - common);
    expect(depth).toBe(3);

    await testClient.request({ method: "anvil_reorg", params: [depth, []] } as never);
    await testClient.mine({ blocks: 1 });
    const { range } = await backfill(deps(), fixed);

    expect(range.reorgs.map((reorg) => [reorg.common.number, reorg.depth])).toEqual([[common, depth]]);
    expect(await db().trade.count({ where: { txHash: cancelled.transactionHash } })).toBe(0);
    expect(await db().shareTransfer.count({ where: { txHash: cancelled.transactionHash } })).toBe(0);
    await expectMatchesChain(db());
    await expectSameAsReplay();
  });
});
