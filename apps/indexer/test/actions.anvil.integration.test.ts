// Step 10 of localHelpers/indexer-roadmap.md: the IndexManager's actions (IndexActionLog), the caller matched by position
// (db.md, "Abbinamento del `caller`"), IndexRebalanced (Rebalance SUCCESS, reserves) and IndexActionFailed with REBALANCE
// (SKIPPED on Index__RebalanceNotNeeded). Real rebalances sent by the rebalancer keeper after moving a mock price, and a
// batch that names the same Index twice. Needs anvil with the deployment of deployments/31337.json (make dev, or
// anvil --load-state .anvil/31337.json); the transactions are reverted at the end.
import { indexAbi, indexManagerAbi, protocolAddresses } from "@oam/abi";
import { RebalanceOrigin, RebalanceOutcome } from "@oam/db";
import { IndexManagerCalls } from "@oam/sdk";
import { createTestClient, http, parseEventLogs, type Address, type Hex, type PublicClient, type TransactionReceipt } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handlers } from "../src/handlers/index.js";
import { INDEX_ACTIONS } from "../src/handlers/pairing.js";
import { type RangeDeps } from "../src/pipeline.js";
import { backfill } from "../src/runner.js";
import { ANVIL_CHAIN_ID, probeAnvil, testRpcUrl } from "./helpers/anvil.js";
import { resetDatabase, useTestDatabase } from "./helpers/db.js";
import { dumpChainState } from "./helpers/dump.js";
import { prepareMint, type Minter } from "./helpers/mint.js";

const probe = await probeAnvil();
const fixed = protocolAddresses[ANVIL_CHAIN_ID];
const USDC = (amount: bigint) => amount * 10n ** 6n;
const big = (value: { toFixed: () => string }) => BigInt(value.toFixed());
const lower = (address: string) => address.toLowerCase();

describe.skipIf(probe.client === undefined)(`IndexManager actions against anvil${probe.reason === undefined ? "" : ` (skipped: ${probe.reason})`}`, () => {
  const db = useTestDatabase();
  const client = probe.client as PublicClient;
  const testClient = createTestClient({ mode: "anvil", transport: http(testRpcUrl(), { retryCount: 0 }) });
  const deps = (): RangeDeps => ({ prisma: db(), client, chainId: ANVIL_CHAIN_ID, handlers, batchSize: 2000 });
  let snapshotId: Hex;
  let minter: Minter;
  let index: Address;
  let skippedSingle: TransactionReceipt;
  let rebalanced: TransactionReceipt;
  let batch: TransactionReceipt;
  const single = () => ({ indexManager: fixed.indexManager, index: minter.index });

  beforeAll(async () => {
    snapshotId = await testClient.snapshot();
    minter = await prepareMint(testRpcUrl());
    index = lower(minter.index) as Address;
    await minter.mint(USDC(2_000n), "buyer");
    // Balanced: the single variant reports Index__RebalanceNotNeeded with IndexActionFailed, and the tx succeeds.
    skippedSingle = await minter.sendAsKeeper("rebalancer", IndexManagerCalls.rebalanceCallParameters(single()));
    // asset0 up 20%: past the threshold, the rebalance swaps.
    await minter.movePrice(minter.assets.asset0, 120n, 100n);
    rebalanced = await minter.sendAsKeeper("rebalancer", IndexManagerCalls.rebalanceCallParameters(single()));
    // Again, then a batch with the same Index twice: the first entry rebalances, the second finds it balanced.
    await minter.movePrice(minter.assets.asset0, 120n, 100n);
    batch = await minter.sendAsKeeper("rebalancer", IndexManagerCalls.rebalanceManyCallParameters({ indexManager: fixed.indexManager, indexes: [minter.index, minter.index] }));
  }, 120_000);
  afterAll(async () => {
    await testClient.revert({ id: snapshotId });
  });

  it("IndexActionLog has one row per IndexActionTriggered and IndexActionFailed, with caller, action and revert data", async () => {
    await backfill(deps(), fixed);
    for (const receipt of [skippedSingle, rebalanced, batch]) {
      const triggered = parseEventLogs({ abi: indexManagerAbi, eventName: "IndexActionTriggered", logs: receipt.logs });
      const failed = parseEventLogs({ abi: indexManagerAbi, eventName: "IndexActionFailed", logs: receipt.logs });
      const rows = await db().indexActionLog.findMany({ where: { chainId: ANVIL_CHAIN_ID, txHash: receipt.transactionHash }, orderBy: { logIndex: "asc" } });
      const expected = [
        ...triggered.map((e) => ({ logIndex: e.logIndex, caller: lower(e.args.caller), action: INDEX_ACTIONS[e.args.action], success: true, reasonData: null })),
        ...failed.map((e) => ({ logIndex: e.logIndex, caller: lower(e.args.caller), action: INDEX_ACTIONS[e.args.action], success: false, reasonData: lower(e.args.reasonData) })),
      ].sort((a, b) => a.logIndex - b.logIndex);
      expect(rows.map((r) => ({ logIndex: r.logIndex, caller: r.caller, action: r.action, success: r.success, reasonData: r.reasonData }))).toEqual(expected);
    }
  });

  it("a balanced Index gives a Rebalance SKIPPED with the event's caller and revert data", async () => {
    await backfill(deps(), fixed);
    const rows = await db().rebalance.findMany({ where: { chainId: ANVIL_CHAIN_ID, txHash: skippedSingle.transactionHash } });
    const failed = parseEventLogs({ abi: indexManagerAbi, eventName: "IndexActionFailed", logs: skippedSingle.logs })[0];
    expect(rows.map((r) => ({ origin: r.origin, outcome: r.outcome, caller: r.caller, reasonData: r.reasonData, before: r.asset0ReserveBefore }))).toEqual([
      { origin: RebalanceOrigin.DIRECT, outcome: RebalanceOutcome.SKIPPED, caller: lower(minter.keeperOf("rebalancer")), reasonData: lower(failed?.args.reasonData ?? "0x"), before: null },
    ]);
  });

  it("IndexRebalanced gives a Rebalance SUCCESS with the reserves of the event and the paired caller", async () => {
    await backfill(deps(), fixed);
    const event = parseEventLogs({ abi: indexAbi, eventName: "IndexRebalanced", logs: rebalanced.logs })[0];
    const row = await db().rebalance.findFirstOrThrow({ where: { chainId: ANVIL_CHAIN_ID, txHash: rebalanced.transactionHash } });
    expect({
      origin: row.origin,
      outcome: row.outcome,
      caller: row.caller,
      before0: row.asset0ReserveBefore && big(row.asset0ReserveBefore),
      before1: row.asset1ReserveBefore && big(row.asset1ReserveBefore),
      after0: row.asset0ReserveAfter && big(row.asset0ReserveAfter),
      after1: row.asset1ReserveAfter && big(row.asset1ReserveAfter),
      reasonData: row.reasonData,
    }).toEqual({
      origin: RebalanceOrigin.DIRECT,
      outcome: RebalanceOutcome.SUCCESS,
      caller: lower(minter.keeperOf("rebalancer")),
      before0: event?.args.asset0ReserveBefore,
      before1: event?.args.asset1ReserveBefore,
      after0: event?.args.asset0ReserveAfter,
      after1: event?.args.asset1ReserveAfter,
      reasonData: null,
    });
  });

  it("a batch with the same Index twice: the first entry is SUCCESS, the second SKIPPED, each with its own row", async () => {
    await backfill(deps(), fixed);
    const rows = await db().rebalance.findMany({ where: { chainId: ANVIL_CHAIN_ID, txHash: batch.transactionHash }, orderBy: { logIndex: "asc" } });
    expect(rows.map((r) => ({ index: r.indexAddress, outcome: r.outcome, caller: r.caller }))).toEqual([
      { index, outcome: RebalanceOutcome.SUCCESS, caller: lower(minter.keeperOf("rebalancer")) },
      { index, outcome: RebalanceOutcome.SKIPPED, caller: lower(minter.keeperOf("rebalancer")) },
    ]);
    // No reserve mismatch, no unpaired event.
    expect(await db().indexerError.count({ where: { chainId: ANVIL_CHAIN_ID } })).toBe(0);
  });

  it("each IndexRebalanced notifies every holder of the Index with REBALANCE_EXECUTED; the skipped ones notify nobody", async () => {
    await backfill(deps(), fixed);
    // No transfer between the rebalances: the holders of each are those of the end of the scenario, checked against the chain.
    const holders = (await db().position.findMany({ where: { chainId: ANVIL_CHAIN_ID, indexAddress: index, balance: { gt: 0 } }, orderBy: { user: "asc" } })).map((p) => p.user);
    for (const user of holders) expect(await client.readContract({ address: index, abi: indexAbi, functionName: "balanceOf", args: [user as Address] })).toBeGreaterThan(0n);
    expect(holders.length).toBeGreaterThan(1);
    const events = [rebalanced, batch].flatMap((receipt) => parseEventLogs({ abi: indexAbi, eventName: "IndexRebalanced", logs: receipt.logs }));
    expect(events).toHaveLength(2);
    // The two SKIPPED (single and second batch entry) are not failures.
    expect(await db().notification.count({ where: { chainId: ANVIL_CHAIN_ID, type: "REBALANCE_FAILED" } })).toBe(0);
    const rows = await db().notification.findMany({ where: { chainId: ANVIL_CHAIN_ID, type: "REBALANCE_EXECUTED" }, orderBy: [{ blockNumber: "asc" }, { recipient: "asc" }] });
    expect(rows.map((n) => ({ type: n.type, recipient: n.recipient, indexAddress: n.indexAddress, dedupKey: n.dedupKey, payload: n.payload }))).toEqual(
      events.flatMap((e) =>
        holders.map((recipient) => ({ type: "REBALANCE_EXECUTED", recipient, indexAddress: index, dedupKey: `${e.transactionHash}:${e.logIndex}`, payload: { type: "REBALANCE_EXECUTED", origin: "DIRECT" } })),
      ),
    );
  });

  it("the Index's reserves match the chain after two rebalances", async () => {
    await backfill(deps(), fixed);
    const row = await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: index } } });
    const [reserve0, reserve1] = await client.readContract({ address: index, abi: indexAbi, functionName: "getAssetsReserves" });
    expect({ reserve0: big(row.reserve0), reserve1: big(row.reserve1), updatedBlock: row.updatedBlock }).toEqual({ reserve0, reserve1, updatedBlock: batch.blockNumber });
  });

  it("the initializer of the deploy's Index is the caller of the INITIALIZE trigger paired with its IndexInitialized", async () => {
    await backfill(deps(), fixed);
    const seed = await db().rawEvent.findFirstOrThrow({ where: { chainId: ANVIL_CHAIN_ID, address: index, eventName: "IndexInitialized" } });
    const trigger = await db().indexActionLog.findFirstOrThrow({
      where: { chainId: ANVIL_CHAIN_ID, txHash: seed.txHash, action: "INITIALIZE", logIndex: { gt: seed.logIndex } },
      orderBy: { logIndex: "asc" },
    });
    // The deploy initializes the Index through the MultiSig (ASSET_MANAGER_ROLE).
    expect(trigger.caller).toBe(lower(fixed.multiSigWallet));
    const row = await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: index } } });
    expect(row.initializer).toBe(trigger.caller);
  });

  // Last: it moves the chain (its own snapshot, reverted inside).
  it("a reorg that cancels a rebalance gives back the reserves before it, and the DB matches a replay", async () => {
    await backfill(deps(), fixed);
    const before = await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: index } } });
    const fork = await testClient.snapshot();
    await minter.movePrice(minter.assets.asset0, 125n, 100n);
    await minter.sendAsKeeper("rebalancer", IndexManagerCalls.rebalanceCallParameters(single()));
    await backfill(deps(), fixed);
    expect(big((await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: index } } })).reserve0)).not.toBe(big(before.reserve0));

    await testClient.revert({ id: fork });
    await testClient.mine({ blocks: 12 });
    const result = await backfill(deps(), fixed);
    expect(result.range.reorgs).toHaveLength(1);
    expect(result.range.reorgs[0]?.summary).toMatchObject({ rebalances: 1 });
    const after = await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: index } } });
    expect({ reserve0: after.reserve0, reserve1: after.reserve1 }).toEqual({ reserve0: before.reserve0, reserve1: before.reserve1 });

    const afterRollback = await dumpChainState(db(), ANVIL_CHAIN_ID);
    await resetDatabase(db());
    await backfill(deps(), fixed);
    expect(await dumpChainState(db(), ANVIL_CHAIN_ID)).toEqual(afterRollback);
  });
});
