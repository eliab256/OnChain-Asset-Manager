// Step 11 of localHelpers/indexer-roadmap.md: weights updates (WeightProposal opened, executed, overwritten, cancelled,
// expired) and fee collection (FeeCollection, accruedFees back to zero), against anvil. The MultiSig (ASSET_MANAGER_ROLE)
// is impersonated to propose and cancel; the keepers execute and collect; time moves with evm_increaseTime. Needs anvil
// with the deployment of deployments/31337.json (make dev, or anvil --load-state .anvil/31337.json); the transactions are
// reverted at the end.
import { indexAbi, protocolAddresses } from "@oam/abi";
import { ProposalStatus, RebalanceOrigin } from "@oam/db";
import { IndexManagerCalls } from "@oam/sdk";
import { createTestClient, erc20Abi, http, parseEventLogs, type Address, type Hex, type PublicClient, type TransactionReceipt } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handlers } from "../src/handlers/index.js";
import { processRange, type RangeDeps } from "../src/pipeline.js";
import { backfill, bootstrap } from "../src/runner.js";
import { ANVIL_CHAIN_ID, probeAnvil, testRpcUrl } from "./helpers/anvil.js";
import { resetDatabase, useTestDatabase } from "./helpers/db.js";
import { dumpChainState } from "./helpers/dump.js";
import { prepareMint, type Minter } from "./helpers/mint.js";

const probe = await probeAnvil();
const fixed = protocolAddresses[ANVIL_CHAIN_ID];
const USDC = (amount: bigint) => amount * 10n ** 6n;
const DAY = 24n * 60n * 60n;
const big = (value: { toFixed: () => string }) => BigInt(value.toFixed());
const lower = (address: string) => address.toLowerCase();

describe.skipIf(probe.client === undefined)(`weights and fees against anvil${probe.reason === undefined ? "" : ` (skipped: ${probe.reason})`}`, () => {
  const db = useTestDatabase();
  const client = probe.client as PublicClient;
  const testClient = createTestClient({ mode: "anvil", transport: http(testRpcUrl(), { retryCount: 0 }) });
  const deps = (): RangeDeps => ({ prisma: db(), client, chainId: ANVIL_CHAIN_ID, handlers, batchSize: 2000 });
  let snapshotId: Hex;
  let minter: Minter;
  let index: Address;
  /** The proposals of the scenario, by name: the receipt of their WeightsUpdateProposed. */
  const proposed: Record<string, TransactionReceipt> = {};
  let executed: TransactionReceipt;
  let cancelled: TransactionReceipt;
  let collected: TransactionReceipt;
  let collectedAgain: TransactionReceipt;
  const single = () => ({ indexManager: fixed.indexManager, index: minter.index });
  const propose = (weight0: bigint) => minter.sendAsMultiSig(IndexManagerCalls.proposeNewWeightsCallParameters({ ...single(), newWeight0: weight0 }));
  const proposal = (name: string) => db().weightProposal.findFirstOrThrow({ where: { chainId: ANVIL_CHAIN_ID, txHash: proposed[name]?.transactionHash ?? "0x" } });

  beforeAll(async () => {
    snapshotId = await testClient.snapshot();
    minter = await prepareMint(testRpcUrl());
    index = lower(minter.index) as Address;
    await minter.mint(USDC(3_000n), "buyer");

    // p1: proposed, executable after 2 days, executed by the rebalancer.
    proposed.p1 = await propose(600_000n);
    await minter.timeTravel(2n * DAY + 60n);
    executed = await minter.sendAsKeeper("rebalancer", IndexManagerCalls.executeWeightUpdateCallParameters(single()));
    // p2: executable, then overwritten by p3 (Cancelled + Proposed in the same tx).
    proposed.p2 = await propose(550_000n);
    await minter.timeTravel(2n * DAY + 60n);
    proposed.p3 = await propose(450_000n);
    // p3: cancelled explicitly while still in its delay.
    cancelled = await minter.sendAsMultiSig(IndexManagerCalls.cancelWeightUpdateCallParameters(single()));
    // p4: left past its window (2 days of delay + 3 of execution), then overwritten by p5.
    proposed.p4 = await propose(520_000n);
    await minter.timeTravel(6n * DAY);
    proposed.p5 = await propose(480_000n);

    // Fees of the mint, collected by the keeper; a second collection finds nothing (batch: IndexActionFailed).
    collected = await minter.sendAsKeeper("feeCollector", IndexManagerCalls.collectFeesCallParameters(single()));
    collectedAgain = await minter.sendAsKeeper("feeCollector", IndexManagerCalls.collectFeesManyCallParameters({ indexManager: fixed.indexManager, indexes: [minter.index] }));
  }, 180_000);
  afterAll(async () => {
    await testClient.revert({ id: snapshotId });
  });

  it("WeightsUpdateProposed opens a proposal with the event's weights, executableAt, expiresAt 3 days later and the MultiSig as proposer", async () => {
    await backfill(deps(), fixed);
    const event = parseEventLogs({ abi: indexAbi, eventName: "WeightsUpdateProposed", logs: proposed.p1?.logs ?? [] })[0];
    const row = await proposal("p1");
    const executableAt = Number(event?.args.executableAt ?? 0n);
    expect({
      old: [row.oldWeight0, row.oldWeight1],
      new: [row.newWeight0, row.newWeight1],
      executableAt: row.executableAt.getTime() / 1000,
      expiresAt: row.expiresAt.getTime() / 1000,
      proposer: row.proposer,
    }).toEqual({
      old: [Number(event?.args.oldAsset0Weight), Number(event?.args.oldAsset1Weight)],
      new: [Number(event?.args.newAsset0Weight), Number(event?.args.newAsset1Weight)],
      executableAt,
      expiresAt: executableAt + 3 * 24 * 60 * 60,
      proposer: lower(fixed.multiSigWallet),
    });
  });

  it("WeightsUpdated closes the proposal as EXECUTED by the rebalancer, and the Index takes the new weights of the chain", async () => {
    await backfill(deps(), fixed);
    const row = await proposal("p1");
    expect({ status: row.status, closedBy: row.closedBy, closedTx: row.closedTxHash, overwritten: row.overwritten }).toEqual({
      status: ProposalStatus.EXECUTED,
      closedBy: lower(minter.keeperOf("rebalancer")),
      closedTx: executed.transactionHash,
      overwritten: false,
    });
    const [weight0, weight1] = await client.readContract({ address: index, abi: indexAbi, functionName: "getAssetsWeights" });
    const stored = await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: index } } });
    expect([stored.weight0, stored.weight1]).toEqual([Number(weight0), Number(weight1)]);
    // The rebalance tried by executeWeightUpdate has origin WEIGHTS_UPDATE.
    const rebalance = await db().rebalance.findFirstOrThrow({ where: { chainId: ANVIL_CHAIN_ID, txHash: executed.transactionHash } });
    expect({ origin: rebalance.origin, caller: rebalance.caller }).toEqual({ origin: RebalanceOrigin.WEIGHTS_UPDATE, caller: lower(minter.keeperOf("rebalancer")) });
  });

  it("an executable proposal overwritten by a new one is CANCELLED with overwritten = true, an explicit cancel with overwritten = false", async () => {
    await backfill(deps(), fixed);
    const p2 = await proposal("p2");
    expect({ status: p2.status, overwritten: p2.overwritten, closedTx: p2.closedTxHash }).toEqual({ status: ProposalStatus.CANCELLED, overwritten: true, closedTx: proposed.p3?.transactionHash });
    const p3 = await proposal("p3");
    expect({ status: p3.status, overwritten: p3.overwritten, closedTx: p3.closedTxHash, closedBy: p3.closedBy }).toEqual({
      status: ProposalStatus.CANCELLED,
      overwritten: false,
      closedTx: cancelled.transactionHash,
      closedBy: lower(fixed.multiSigWallet),
    });
  });

  it("a proposal past its window becomes EXPIRED at the first block after expiresAt, and an overwrite then closes it as CANCELLED", async () => {
    await backfill(deps(), fixed);
    const p4 = await proposal("p4");
    expect({ status: p4.status, overwritten: p4.overwritten, closedTx: p4.closedTxHash }).toEqual({ status: ProposalStatus.CANCELLED, overwritten: true, closedTx: proposed.p5?.transactionHash });
    // Before the overwrite it was EXPIRED: indexing up to the block before p5 shows it.
    await resetDatabase(db());
    const head = (proposed.p5?.blockNumber ?? 0n) - 1n;
    const start = await bootstrap(db(), ANVIL_CHAIN_ID, fixed);
    await processRange(deps(), start.fromBlock, head);
    const before = await proposal("p4");
    expect({ status: before.status, closedTx: before.closedTxHash }).toEqual({ status: ProposalStatus.EXPIRED, closedTx: null });
    // p5 is the only open proposal at the end.
    await backfill(deps(), fixed);
    expect((await db().weightProposal.findMany({ where: { chainId: ANVIL_CHAIN_ID, indexAddress: index, status: { in: [ProposalStatus.PENDING, ProposalStatus.EXPIRED] } } })).map((r) => r.txHash)).toEqual([
      proposed.p5?.transactionHash,
    ]);
  });

  it("FeesCollected writes a FeeCollection with the event's amount and the keeper as caller, and accruedFees goes back to zero", async () => {
    await backfill(deps(), fixed);
    const event = parseEventLogs({ abi: indexAbi, eventName: "FeesCollected", logs: collected.logs })[0];
    const rows = await db().feeCollection.findMany({ where: { chainId: ANVIL_CHAIN_ID, indexAddress: index } });
    expect(rows.map((r) => ({ amount: big(r.amount), feeCollector: r.feeCollector, caller: r.caller, tx: r.txHash }))).toEqual([
      { amount: event?.args.feeAmount, feeCollector: lower(minter.keeperOf("feeCollector")), caller: lower(minter.keeperOf("feeCollector")), tx: collected.transactionHash },
    ]);
    const stored = await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: index } } });
    const [, totalFees] = await client.readContract({ address: index, abi: indexAbi, functionName: "getFeesInfo" });
    expect(big(stored.accruedFees)).toBe(totalFees);
    expect(totalFees).toBe(0n);
    // The second collection found nothing: an IndexActionLog failure, no FeeCollection, no IndexerError.
    const failure = await db().indexActionLog.findFirstOrThrow({ where: { chainId: ANVIL_CHAIN_ID, txHash: collectedAgain.transactionHash } });
    expect({ action: failure.action, success: failure.success }).toEqual({ action: "COLLECT_FEES", success: false });
    expect(await db().indexerError.count({ where: { chainId: ANVIL_CHAIN_ID } })).toBe(0);
  });

  // Last: it moves the chain (its own snapshot, reverted inside).
  it("a reorg that cancels an execution and a fee collection opens the proposal again and gives back weights and fees", async () => {
    await backfill(deps(), fixed);
    const indexBefore = await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: index } } });
    const p5Before = await proposal("p5");
    const fork = await testClient.snapshot();
    await minter.mint(USDC(500n), "other");
    await minter.timeTravel(2n * DAY + 60n);
    await minter.sendAsKeeper("rebalancer", IndexManagerCalls.executeWeightUpdateCallParameters(single()));
    await minter.sendAsKeeper("feeCollector", IndexManagerCalls.collectFeesCallParameters(single()));
    await backfill(deps(), fixed);
    expect((await proposal("p5")).status).toBe(ProposalStatus.EXECUTED);

    await testClient.revert({ id: fork });
    await testClient.mine({ blocks: 3 });
    const result = await backfill(deps(), fixed);
    expect(result.range.reorgs).toHaveLength(1);
    expect(result.range.reorgs[0]?.summary).toMatchObject({ feeCollections: 1, weightProposalsReopened: 1 });
    const p5 = await proposal("p5");
    expect({ status: p5.status, closedBy: p5.closedBy, closedBlock: p5.closedBlock }).toEqual({ status: p5Before.status, closedBy: null, closedBlock: null });
    const indexAfter = await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: index } } });
    expect({ weight0: indexAfter.weight0, accruedFees: indexAfter.accruedFees }).toEqual({ weight0: indexBefore.weight0, accruedFees: indexBefore.accruedFees });
    expect(await client.readContract({ address: index, abi: erc20Abi, functionName: "totalSupply" })).toBe(big(indexAfter.totalSupply));

    const afterRollback = await dumpChainState(db(), ANVIL_CHAIN_ID);
    await resetDatabase(db());
    await backfill(deps(), fixed);
    expect(await dumpChainState(db(), ANVIL_CHAIN_ID)).toEqual(afterRollback);
  });
});
