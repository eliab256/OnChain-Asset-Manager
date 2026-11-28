// Step 8 of localHelpers/indexer-roadmap.md, the replay as a general check: backfill, dump, empty the database, backfill
// again and compare. The dump (helpers/dump.ts) reads every chain-state table of the schema, so each later step is
// covered as soon as its handlers write rows; what a step adds here is chain activity in the scenario below (a redeem,
// a rebalance, a fee collection...). Needs anvil with the deployment of deployments/31337.json (make dev, or
// anvil --load-state .anvil/31337.json); the transactions are reverted at the end.
import { protocolAddresses } from "@oam/abi";
import { IndexManagerCalls, MultiSigCalls } from "@oam/sdk";
import { createTestClient, erc20Abi, http, maxUint256, type Address, type Hex, type PublicClient } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handlers } from "../src/handlers/index.js";
import { processRange, type RangeDeps } from "../src/pipeline.js";
import { backfill, bootstrap } from "../src/runner.js";
import { ANVIL_CHAIN_ID, probeAnvil, testRpcUrl } from "./helpers/anvil.js";
import { resetDatabase, useTestDatabase } from "./helpers/db.js";
import { assertDumpCoversSchema, dumpChainState, NOT_CHAIN_STATE, type ChainStateDump } from "./helpers/dump.js";
import { prepareMint } from "./helpers/mint.js";
import { multiSigDriver } from "./helpers/multisig.js";

const probe = await probeAnvil();
const fixed = protocolAddresses[ANVIL_CHAIN_ID];
const USDC = (amount: bigint) => amount * 10n ** 6n;
const THIRD: Address = "0x00000000000000000000000000000000000c0ffe";

describe("replay dump", () => {
  it("covers every model of the schema: dumped, or left out with a reason", () => {
    expect(() => assertDumpCoversSchema()).not.toThrow();
    expect(Object.keys(NOT_CHAIN_STATE)).not.toContain("Position");
  });
});

describe.skipIf(probe.client === undefined)(`replay against anvil${probe.reason === undefined ? "" : ` (skipped: ${probe.reason})`}`, () => {
  const db = useTestDatabase();
  const client = probe.client as PublicClient;
  const testClient = createTestClient({ mode: "anvil", transport: http(testRpcUrl(), { retryCount: 0 }) });
  const deps = (batchSize = 2000): RangeDeps => ({ prisma: db(), client, chainId: ANVIL_CHAIN_ID, handlers, batchSize });
  let snapshotId: Hex;
  /** The dump of one straight backfill of the scenario: the reference of every test. */
  let reference: ChainStateDump;

  beforeAll(async () => {
    snapshotId = await testClient.snapshot();
    // The scenario: everything the handlers of the done steps index. Later steps append their transactions here.
    const minter = await prepareMint(testRpcUrl());
    const index = minter.index.toLowerCase() as Address;
    const buyer = minter.addressOf("buyer");
    const other = minter.addressOf("other");
    const balanceOf = (owner: Address) => client.readContract({ address: index, abi: erc20Abi, functionName: "balanceOf", args: [owner] });
    await minter.mint(USDC(1_000n), "buyer");
    await minter.mint(USDC(400n), "other");
    await minter.transferShares("buyer", other, (await balanceOf(buyer)) / 3n);
    await minter.transferShares("other", THIRD, await balanceOf(other));
    await minter.mint(USDC(150n), "other");
    // Step 9: a redeem, a finite and an unlimited approve, a transferFrom that lowers the allowance without an Approval.
    await minter.redeem((await balanceOf(buyer)) / 5n, "buyer");
    await minter.approveShares("buyer", other, (await balanceOf(buyer)) / 2n);
    await minter.approveShares("buyer", THIRD, maxUint256);
    await minter.transferSharesFrom("other", buyer, THIRD, (await balanceOf(buyer)) / 10n);
    // Step 10: a rebalance not needed (SKIPPED), then one after a price move (SUCCESS), and a batch with the Index twice.
    const single = { indexManager: fixed.indexManager, index: minter.index };
    await minter.sendAsKeeper("rebalancer", IndexManagerCalls.rebalanceCallParameters(single));
    await minter.movePrice(minter.assets.asset0, 120n, 100n);
    await minter.sendAsKeeper("rebalancer", IndexManagerCalls.rebalanceCallParameters(single));
    await minter.movePrice(minter.assets.asset1, 80n, 100n);
    await minter.sendAsKeeper("rebalancer", IndexManagerCalls.rebalanceManyCallParameters({ indexManager: fixed.indexManager, indexes: [minter.index, minter.index] }));
    // Step 11: a weights update proposed, executed after 2 days, a second one overwritten, a cancel, a fee collection.
    const DAY = 24n * 60n * 60n;
    await minter.sendAsMultiSig(IndexManagerCalls.proposeNewWeightsCallParameters({ ...single, newWeight0: 600_000n }));
    await minter.timeTravel(2n * DAY + 60n);
    await minter.sendAsKeeper("rebalancer", IndexManagerCalls.executeWeightUpdateCallParameters(single));
    await minter.sendAsMultiSig(IndexManagerCalls.proposeNewWeightsCallParameters({ ...single, newWeight0: 550_000n }));
    await minter.timeTravel(2n * DAY + 60n);
    await minter.sendAsMultiSig(IndexManagerCalls.proposeNewWeightsCallParameters({ ...single, newWeight0: 450_000n }));
    await minter.sendAsMultiSig(IndexManagerCalls.cancelWeightUpdateCallParameters(single));
    await minter.sendAsKeeper("feeCollector", IndexManagerCalls.collectFeesCallParameters(single));
    // Step 15: a MultiSig proposal confirmed by two owners and executed.
    const ms = multiSigDriver(testRpcUrl());
    const { txId } = await ms.submit(THIRD);
    await ms.send(0, MultiSigCalls.confirmCallParameters({ multiSig: ms.multiSig, txId }));
    await ms.send(1, MultiSigCalls.confirmCallParameters({ multiSig: ms.multiSig, txId }));
    await ms.send(2, MultiSigCalls.executeCallParameters({ multiSig: ms.multiSig, txId }));

    await resetDatabase(db());
    await backfill(deps(), fixed);
    reference = await dumpChainState(db(), ANVIL_CHAIN_ID);
  }, 60_000);
  afterAll(async () => {
    await testClient.revert({ id: snapshotId });
  });

  /** Empties the database and indexes the chain again with one backfill. */
  async function replay(batchSize = 2000): Promise<ChainStateDump> {
    await resetDatabase(db());
    await backfill(deps(batchSize), fixed);
    return dumpChainState(db(), ANVIL_CHAIN_ID);
  }

  it("a backfill from an empty database gives the same dump as the first one", async () => {
    // The comparison means something only if the tables of the done steps have rows.
    for (const model of ["Block", "RawEvent", "Contract", "Index", "Token", "Trade", "ShareTransfer", "Position", "Allowance", "Rebalance", "IndexActionLog", "WeightProposal", "FeeCollection", "PriceFeed", "PricePoint", "NavSnapshot", "PositionCost", "TransferCost", "RoleMember", "MultisigWallet", "MultisigTransaction", "MultisigConfirmation", "TimelockConfig", "ProxyUpgrade", "Checkpoint"]) {
      expect(reference[model]?.length, model).toBeGreaterThan(0);
    }
    expect(await replay()).toEqual(reference);
  });

  it("gives the same dump block by block, as the live loop would index it", async () => {
    expect(await replay(1)).toEqual(reference);
  });

  it("gives the same dump when stopped and resumed several times, with chunks of different sizes", async () => {
    await resetDatabase(db());
    const head = await client.getBlockNumber({ cacheTime: 0 });
    const start = await bootstrap(db(), ANVIL_CHAIN_ID, fixed);
    const third = (head - start.fromBlock) / 3n;
    await processRange(deps(4), start.fromBlock, start.fromBlock + third);
    await processRange(deps(9), start.fromBlock + third + 1n, start.fromBlock + 2n * third);
    await backfill(deps(2), fixed);
    expect(await dumpChainState(db(), ANVIL_CHAIN_ID)).toEqual(reference);
  });

  it("sees a change in a state table: the dump does not drop the columns it compares", async () => {
    await replay();
    const position = await db().position.findFirstOrThrow({ where: { chainId: ANVIL_CHAIN_ID, balance: { gt: 0 } } });
    await db().position.update({
      where: { chainId_indexAddress_user: { chainId: ANVIL_CHAIN_ID, indexAddress: position.indexAddress, user: position.user } },
      data: { balance: { increment: 1 } },
    });
    expect(await dumpChainState(db(), ANVIL_CHAIN_ID)).not.toEqual(reference);
  });
});
