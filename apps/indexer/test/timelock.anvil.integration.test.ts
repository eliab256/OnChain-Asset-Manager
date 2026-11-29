// Step 16 of localHelpers/indexer-roadmap.md: TimelockOperation, TimelockCall, TimelockConfig and ProxyUpgrade, with a
// whole upgrade against anvil (schedule, evm_increaseTime past the 2-day delay, execute), an operation cancelled and
// scheduled again under the same id, a batch that upgrades two proxies, and a reorg that cancels an execution. The
// MultiSig (proposer, executor and canceller of the Timelock) is impersonated; every upgrade re-installs the proxy's
// current implementation, which UUPS accepts and which emits Upgraded. Needs anvil with the deployment of
// deployments/31337.json (make dev, or anvil --load-state .anvil/31337.json); the transactions are reverted at the end.
import { indexAbi, protocolAddresses, swapManagerAbi, timelockControllerAbi } from "@oam/abi";
import { TimelockOpStatus } from "@oam/db";
import { createTestClient, decodeFunctionData, encodeFunctionData, http, keccak256, stringToHex, zeroHash, type Address, type Hex, type PublicClient, type TransactionReceipt } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handlers } from "../src/handlers/index.js";
import { type RangeDeps } from "../src/pipeline.js";
import { backfill } from "../src/runner.js";
import { ANVIL_CHAIN_ID, probeAnvil, testRpcUrl } from "./helpers/anvil.js";
import { resetDatabase, useTestDatabase } from "./helpers/db.js";
import { dumpChainState } from "./helpers/dump.js";
import { prepareMint, type Minter } from "./helpers/mint.js";

const probe = await probeAnvil();
const fixed = protocolAddresses[ANVIL_CHAIN_ID];
const lower = (address: string) => address.toLowerCase();
const salt = (label: string) => keccak256(stringToHex(`oam-indexer-timelock-test:${label}`));

describe.skipIf(probe.client === undefined)(`Timelock and upgrades against anvil${probe.reason === undefined ? "" : ` (skipped: ${probe.reason})`}`, () => {
  const db = useTestDatabase();
  const client = probe.client as PublicClient;
  const testClient = createTestClient({ mode: "anvil", transport: http(testRpcUrl(), { retryCount: 0 }) });
  const deps = (): RangeDeps => ({ prisma: db(), client, chainId: ANVIL_CHAIN_ID, handlers, batchSize: 2000 });
  let snapshotId: Hex;
  let minter: Minter;
  let minDelay: bigint;
  /** The ids of the operations, and the receipts that matter. */
  let opA: Hex;
  let opB: Hex;
  let opC: Hex;
  let scheduledA: TransactionReceipt;
  let executedA: TransactionReceipt;
  let rescheduledB: TransactionReceipt;
  let executedC: TransactionReceipt;
  /** The call of op B, to execute it in the reorg test. */
  let callB: { target: Address; data: Hex; salt: Hex };

  const timelockCall = (functionName: "schedule" | "execute", target: Address, data: Hex, s: Hex) =>
    minter.sendAsMultiSig({
      to: fixed.timelock,
      calldata:
        functionName === "schedule"
          ? encodeFunctionData({ abi: timelockControllerAbi, functionName, args: [target, 0n, data, zeroHash, s, minDelay] })
          : encodeFunctionData({ abi: timelockControllerAbi, functionName, args: [target, 0n, data, zeroHash, s] }),
      value: 0n,
    });
  /** upgradeToAndCall(current implementation, "0x") on a proxy: an upgrade that changes nothing but emits Upgraded. */
  const reinstall = async (proxy: Address): Promise<Hex> => {
    const implementation = await client.readContract({ address: proxy, abi: swapManagerAbi, functionName: "getImplementation" });
    return encodeFunctionData({ abi: swapManagerAbi, functionName: "upgradeToAndCall", args: [implementation, "0x"] });
  };
  const operation = (id: Hex) => db().timelockOperation.findUniqueOrThrow({ where: { chainId_timelock_operationId: { chainId: ANVIL_CHAIN_ID, timelock: lower(fixed.timelock), operationId: id } } });

  beforeAll(async () => {
    snapshotId = await testClient.snapshot();
    minter = await prepareMint(testRpcUrl());
    minDelay = await client.readContract({ address: fixed.timelock, abi: timelockControllerAbi, functionName: "getMinDelay" });

    // A: the SwapManager upgraded through a whole cycle.
    const dataA = await reinstall(fixed.swapManager);
    opA = await client.readContract({ address: fixed.timelock, abi: timelockControllerAbi, functionName: "hashOperation", args: [fixed.swapManager, 0n, dataA, zeroHash, salt("a")] });
    scheduledA = await timelockCall("schedule", fixed.swapManager, dataA, salt("a"));
    await minter.timeTravel(minDelay + 60n);
    executedA = await timelockCall("execute", fixed.swapManager, dataA, salt("a"));

    // B: scheduled, cancelled, scheduled again under the same id (OZ frees a cancelled id).
    callB = { target: fixed.priceFeedManager, data: await reinstall(fixed.priceFeedManager), salt: salt("b") };
    opB = await client.readContract({ address: fixed.timelock, abi: timelockControllerAbi, functionName: "hashOperation", args: [callB.target, 0n, callB.data, zeroHash, callB.salt] });
    await timelockCall("schedule", callB.target, callB.data, callB.salt);
    await minter.sendAsMultiSig({ to: fixed.timelock, calldata: encodeFunctionData({ abi: timelockControllerAbi, functionName: "cancel", args: [opB] }), value: 0n });
    rescheduledB = await timelockCall("schedule", callB.target, callB.data, callB.salt);

    // C: a batch that upgrades the Router and the SwapManager in one operation.
    const targets = [fixed.router, fixed.swapManager] as const;
    const payloads = [await reinstall(fixed.router), await reinstall(fixed.swapManager)] as const;
    const batchArgs = [[...targets], [0n, 0n], [...payloads], zeroHash, salt("c")] as const;
    opC = await client.readContract({ address: fixed.timelock, abi: timelockControllerAbi, functionName: "hashOperationBatch", args: batchArgs });
    await minter.sendAsMultiSig({ to: fixed.timelock, calldata: encodeFunctionData({ abi: timelockControllerAbi, functionName: "scheduleBatch", args: [...batchArgs, minDelay] }), value: 0n });
    await minter.timeTravel(minDelay + 60n);
    executedC = await minter.sendAsMultiSig({ to: fixed.timelock, calldata: encodeFunctionData({ abi: timelockControllerAbi, functionName: "executeBatch", args: batchArgs }), value: 0n });
  }, 120_000);
  afterAll(async () => {
    await testClient.revert({ id: snapshotId });
  });

  it("TimelockConfig has the minDelay of the chain, from the constructor's MinDelayChange", async () => {
    await backfill(deps(), fixed);
    const row = await db().timelockConfig.findUniqueOrThrow({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: lower(fixed.timelock) } } });
    expect(row.minDelay).toBe(minDelay);
  });

  it("the creation of the three proxies gives ProxyUpgrade rows with no operation and no IndexerError", async () => {
    await backfill(deps(), fixed);
    for (const proxy of [fixed.swapManager, fixed.priceFeedManager, fixed.router]) {
      const [first] = await db().proxyUpgrade.findMany({ where: { chainId: ANVIL_CHAIN_ID, proxy: lower(proxy) }, orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }] });
      expect({ proxy, operation: first?.timelockOperationId }).toEqual({ proxy, operation: null });
    }
    expect(await db().indexerError.count({ where: { chainId: ANVIL_CHAIN_ID } })).toBe(0);
  });

  it("a whole upgrade: the operation EXECUTED with salt, delay, readyAt and its call, and the ProxyUpgrade paired with it", async () => {
    await backfill(deps(), fixed);
    const row = await operation(opA);
    expect({
      status: row.status,
      salt: row.salt,
      delay: row.delay,
      readyAt: row.readyAt.getTime() - row.scheduledAt.getTime(),
      scheduledTx: row.scheduledTxHash,
      closedTx: row.closedTxHash,
    }).toEqual({
      status: TimelockOpStatus.EXECUTED,
      salt: salt("a"),
      delay: minDelay,
      readyAt: Number(minDelay) * 1000,
      scheduledTx: scheduledA.transactionHash,
      closedTx: executedA.transactionHash,
    });
    const calls = await db().timelockCall.findMany({ where: { chainId: ANVIL_CHAIN_ID, operationId: opA } });
    expect(calls.map((c) => ({ index: c.callIndex, target: c.target, data: c.data }))).toEqual([{ index: 0, target: lower(fixed.swapManager), data: await reinstall(fixed.swapManager) }]);
    const upgrade = await db().proxyUpgrade.findFirstOrThrow({ where: { chainId: ANVIL_CHAIN_ID, txHash: executedA.transactionHash } });
    expect({ proxy: upgrade.proxy, operation: upgrade.timelockOperationId }).toEqual({ proxy: lower(fixed.swapManager), operation: opA });
  });

  it("every scheduled upgradeToAndCall on a proxy notifies the holders of every Index with UPGRADE_SCHEDULED", async () => {
    const { head } = await backfill(deps(), fixed);
    const scheduled = await client.getContractEvents({ address: fixed.timelock, abi: timelockControllerAbi, eventName: "CallScheduled", fromBlock: scheduledA.blockNumber, toBlock: head });
    // A, B twice, and the two calls of C.
    expect(scheduled).toHaveLength(5);
    const rows = await db().notification.findMany({ where: { chainId: ANVIL_CHAIN_ID, type: "UPGRADE_SCHEDULED" }, orderBy: [{ blockNumber: "asc" }, { dedupKey: "asc" }, { recipient: "asc" }] });
    const positions = await db().position.findMany({ where: { chainId: ANVIL_CHAIN_ID }, select: { indexAddress: true, user: true } });
    const expected = [];
    for (const log of scheduled) {
      const { timestamp } = await client.getBlock({ blockNumber: log.blockNumber });
      const holders = new Set<string>();
      for (const p of positions) {
        const balance = await client.readContract({ address: p.indexAddress as Address, abi: indexAbi, functionName: "balanceOf", args: [p.user as Address], blockNumber: log.blockNumber });
        if (balance > 0n) holders.add(p.user);
      }
      expect(holders.size).toBeGreaterThan(0);
      const [implementation] = decodeFunctionData({ abi: swapManagerAbi, data: log.args.data ?? "0x" }).args as readonly [Address, Hex];
      for (const recipient of [...holders].sort()) {
        expected.push({
          recipient,
          dedupKey: `${log.transactionHash}:${log.logIndex}`,
          payload: { type: "UPGRADE_SCHEDULED", proxy: lower(log.args.target ?? "0x"), newImplementation: lower(implementation), operationId: log.args.id, readyAt: Number(timestamp) + Number(log.args.delay) },
        });
      }
    }
    expect(rows.map((n) => ({ recipient: n.recipient, dedupKey: n.dedupKey, payload: n.payload }))).toEqual(expected);
  });

  it("an id cancelled and scheduled again reuses its row: SCHEDULED, the new schedule, no close", async () => {
    await backfill(deps(), fixed);
    const row = await operation(opB);
    expect({ status: row.status, scheduledTx: row.scheduledTxHash, closedBlock: row.closedBlock, salt: row.salt }).toEqual({
      status: TimelockOpStatus.SCHEDULED,
      scheduledTx: rescheduledB.transactionHash,
      closedBlock: null,
      salt: salt("b"),
    });
    expect(await db().timelockCall.count({ where: { chainId: ANVIL_CHAIN_ID, operationId: opB } })).toBe(1);
  });

  it("a batch that upgrades two proxies gives each ProxyUpgrade its own call of the same operation", async () => {
    await backfill(deps(), fixed);
    const upgrades = await db().proxyUpgrade.findMany({ where: { chainId: ANVIL_CHAIN_ID, txHash: executedC.transactionHash }, orderBy: { logIndex: "asc" } });
    expect(upgrades.map((u) => ({ proxy: u.proxy, operation: u.timelockOperationId }))).toEqual([
      { proxy: lower(fixed.router), operation: opC },
      { proxy: lower(fixed.swapManager), operation: opC },
    ]);
    expect((await operation(opC)).status).toBe(TimelockOpStatus.EXECUTED);
    expect(await db().timelockCall.count({ where: { chainId: ANVIL_CHAIN_ID, operationId: opC } })).toBe(2);
  });

  // Last: it moves the chain (its own snapshot, reverted inside).
  it("a reorg that cancels an execution brings the operation back to SCHEDULED in its last cycle and drops the ProxyUpgrade", async () => {
    await backfill(deps(), fixed);
    const before = await operation(opB);
    const fork = await testClient.snapshot();
    const executed = await timelockCall("execute", callB.target, callB.data, callB.salt);
    await backfill(deps(), fixed);
    expect((await operation(opB)).status).toBe(TimelockOpStatus.EXECUTED);

    await testClient.revert({ id: fork });
    await testClient.mine({ blocks: 2 });
    const result = await backfill(deps(), fixed);
    expect(result.range.reorgs).toHaveLength(1);
    expect(result.range.reorgs[0]?.summary).toMatchObject({ proxyUpgrades: 1, timelockOperations: 1 });
    expect(await operation(opB)).toEqual(before);
    expect(await db().proxyUpgrade.count({ where: { chainId: ANVIL_CHAIN_ID, txHash: executed.transactionHash } })).toBe(0);

    const afterRollback = await dumpChainState(db(), ANVIL_CHAIN_ID);
    await resetDatabase(db());
    await backfill(deps(), fixed);
    expect(await dumpChainState(db(), ANVIL_CHAIN_ID)).toEqual(afterRollback);
  });
});
