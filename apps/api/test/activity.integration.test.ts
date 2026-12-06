// User, governance and keeper routes on rows written through Prisma (roadmap steps 7-9): cursors inside one block,
// transfer directions, computed states (ready, blocked, executable, stale), merges and lookups that a single anvil
// scenario does not reach.
import { protocolAddresses } from "@oam/abi";
import { keccak256, toHex, zeroAddress, zeroHash } from "viem";
import { describe, expect, it } from "vitest";
import { allPages, useApp } from "./helpers/app.js";
import { useTestDatabase } from "./helpers/db.js";
import { address, at, CHAIN, createActionLog, createIndex, createRebalance, createTrade, createTransfer, setHead, txHash } from "./helpers/rows.js";

const INDEX = address(0x1001);
const USER = address(0x5001);
const PEER = address(0x5002);
const v1 = `/v1/${CHAIN}`;
const deployment = protocolAddresses[CHAIN];
const lower = (a: string) => a.toLowerCase();

type Page<T> = { data: T[]; page: { nextCursor: string | null } };

describe("user routes", () => {
  const db = useTestDatabase();
  const { get } = useApp(db);

  it("walks trades of one block and of the same second with a small page, in chain order, none twice", async () => {
    await createIndex(db(), { address: INDEX });
    // Three trades in block 10 (same timestamp), two in block 11 (same timestamp as 10), one in block 9.
    for (const [block, logIndex] of [[10n, 0], [10n, 1], [10n, 2], [11n, 0], [11n, 5], [9n, 3]] as const) {
      await createTrade(db(), INDEX, USER, { blockNumber: block, logIndex, timestamp: at(block === 9n ? 50 : 100) });
    }

    const rows = await allPages<{ blockNumber: string; logIndex: number }>((p) => get(p), `${v1}/users/${USER}/trades`, 2);

    expect(rows.map((r) => `${r.blockNumber}:${r.logIndex}`)).toEqual(["11:5", "11:0", "10:2", "10:1", "10:0", "9:3"]);
  });

  it("lists transfers in, out and to itself, without mints and burns", async () => {
    await createIndex(db(), { address: INDEX });
    await createTransfer(db(), INDEX, zeroAddress, USER, { blockNumber: 1n, timestamp: at(1) });
    await createTransfer(db(), INDEX, USER, PEER, { blockNumber: 2n, timestamp: at(2) });
    await createTransfer(db(), INDEX, PEER, USER, { blockNumber: 3n, timestamp: at(3) });
    await createTransfer(db(), INDEX, USER, USER, { blockNumber: 4n, timestamp: at(4) });
    await createTransfer(db(), INDEX, USER, zeroAddress, { blockNumber: 5n, timestamp: at(5) });

    const all = await get<Page<{ direction: string }>>(`${v1}/users/${USER}/transfers`);
    expect(all.data.map((t) => t.direction)).toEqual(["self", "in", "out"]);
    expect((await get<Page<{ direction: string }>>(`${v1}/users/${USER}/transfers?direction=in`)).data.map((t) => t.direction)).toEqual(["self", "in"]);
    expect((await get<Page<{ direction: string }>>(`${v1}/users/${USER}/transfers?direction=out`)).data.map((t) => t.direction)).toEqual(["self", "out"]);
  });

  it("marks an unlimited allowance and leaves out the zero ones", async () => {
    await createIndex(db(), { address: INDEX });
    const max = (2n ** 256n - 1n).toString();
    await db().allowance.createMany({
      data: [
        { chainId: CHAIN, indexAddress: INDEX, owner: USER, spender: address(0x51), value: max, updatedBlock: 1n, updatedTx: txHash() },
        { chainId: CHAIN, indexAddress: INDEX, owner: USER, spender: address(0x52), value: "10", updatedBlock: 1n, updatedTx: txHash() },
        { chainId: CHAIN, indexAddress: INDEX, owner: USER, spender: address(0x53), value: "0", updatedBlock: 1n, updatedTx: txHash() },
      ],
    });

    const { data } = await get<{ data: { spender: string; unlimited: boolean; value: string }[] }>(`${v1}/users/${USER}/allowances`);

    expect(data.map((a) => `${a.spender.slice(-2)}:${a.unlimited}`)).toEqual(["51:true", "52:false"]);
    expect(data[0]?.value).toBe(max);
  });
});

describe("governance routes", () => {
  const db = useTestDatabase();
  const { get } = useApp(db);

  it("names the roles and filters their history by role and account", async () => {
    const im = lower(deployment.indexManager);
    const role = keccak256(toHex("REBALANCER_ROLE"));
    await db().roleMember.create({ data: { chainId: CHAIN, contract: im, role, account: USER, grantedBy: PEER, grantedBlock: 1n, grantedTxHash: txHash() } });
    const raw = (eventName: string, block: bigint, args: object) =>
      db().rawEvent.create({ data: { chainId: CHAIN, blockNumber: block, blockHash: txHash(), txHash: txHash(), logIndex: 0, timestamp: at(Number(block)), address: im, eventName, args } });
    await raw("RoleGranted", 1n, { role, account: USER, sender: PEER });
    await raw("RoleGranted", 2n, { role: zeroHash, account: PEER, sender: PEER });
    await raw("RoleRevoked", 3n, { role, account: USER, sender: PEER });

    expect((await get<{ data: { roleName: string; contractName: string }[] }>(`${v1}/roles`)).data[0]).toMatchObject({ roleName: "REBALANCER_ROLE", contractName: "IndexManager" });
    const history = await get<Page<{ event: string; roleName: string }>>(`${v1}/roles/history?role=${role}&account=${USER}`);
    expect(history.data.map((e) => `${e.event}:${e.roleName}`)).toEqual(["REVOKED:REBALANCER_ROLE", "GRANTED:REBALANCER_ROLE"]);
    expect((await get<Page<unknown>>(`${v1}/roles/history?role=${zeroHash}`)).data).toHaveLength(1);
  });

  it("computes the MultiSig status from the threshold, and answers 503 for the balance without an RPC", async () => {
    const wallet = lower(deployment.multiSigWallet);
    await db().multisigWallet.create({ data: { chainId: CHAIN, address: wallet, requiredConfirmations: 2, createdBlock: 1n } });
    const tx = (txId: number, confirmations: number, executed: boolean) =>
      db().multisigTransaction.create({
        data: { chainId: CHAIN, wallet, txId: String(txId), proposer: USER, target: lower(deployment.indexManager), value: "0", data: "0x", confirmations, executed, txHash: txHash(), logIndex: 0, blockNumber: BigInt(txId + 1), timestamp: at(txId + 1) },
      });
    await tx(0, 2, true);
    await tx(1, 2, false);
    await tx(2, 1, false);

    const list = await get<Page<{ txId: string; status: string; fundable: boolean | null }>>(`${v1}/multisig/transactions`);
    expect(list.data.map((t) => `${t.txId}:${t.status}`)).toEqual(["2:pending", "1:ready", "0:executed"]);
    expect(list.data[0]?.fundable).toBeNull();
    expect((await get<Page<{ txId: string }>>(`${v1}/multisig/transactions?status=ready`)).data.map((t) => t.txId)).toEqual(["1"]);
    expect((await get<{ code: string }>(`${v1}/multisig`, 503)).code).toBe("RPC_UNAVAILABLE");
    expect((await get<{ code: string }>(`${v1}/multisig/transactions/9`, 404)).code).toBe("MULTISIG_TX_NOT_FOUND");
  });

  it("says when a Timelock operation is ready and when its predecessor blocks it", async () => {
    const timelock = lower(deployment.timelock);
    await setHead(db(), 50n, 1000);
    await db().timelockConfig.create({ data: { chainId: CHAIN, address: timelock, minDelay: 172_800n, updatedBlock: 1n } });
    const op = (id: string, readyAt: number, predecessor: string, status: "SCHEDULED" | "EXECUTED", block: bigint) =>
      db().timelockOperation.create({
        data: { chainId: CHAIN, timelock, operationId: id, predecessor, delay: 10n, readyAt: at(readyAt), status, scheduledBlock: block, scheduledTxHash: txHash(), scheduledAt: at(1) },
      });
    const [a, b, c] = [`0x${"aa".repeat(32)}`, `0x${"bb".repeat(32)}`, `0x${"cc".repeat(32)}`];
    await op(a, 500, zeroHash, "EXECUTED", 1n);
    await op(b, 900, a, "SCHEDULED", 2n);
    await op(c, 5000, b, "SCHEDULED", 3n);

    const { data, meta } = await get<Page<{ operationId: string; ready: boolean; blockedByPredecessor: boolean }> & { meta: Record<string, unknown> }>(`${v1}/timelock/operations`);

    expect(data.map((o) => `${o.operationId.slice(2, 4)}:${o.ready}:${o.blockedByPredecessor}`)).toEqual(["cc:false:true", "bb:true:false", "aa:false:false"]);
    expect(meta["timelock"]).toEqual({ address: timelock, minDelay: "172800" });
  });

  it("tells a re-upgrade to the same implementation from a change", async () => {
    const proxy = lower(deployment.router);
    const upgrade = (implementation: string, block: bigint) =>
      db().proxyUpgrade.create({ data: { chainId: CHAIN, proxy, implementation, txHash: txHash(), logIndex: 0, blockNumber: block, timestamp: at(Number(block)) } });
    await upgrade(address(0x71), 1n);
    await upgrade(address(0x72), 2n);
    await upgrade(address(0x72), 3n);

    const rows = await allPages<{ implementation: string; sameAsPrevious: boolean; proxyName: string }>((p) => get(p), `${v1}/upgrades?proxy=${proxy}`, 1);

    expect(rows.map((u) => `${u.implementation.slice(-2)}:${u.sameAsPrevious}`)).toEqual(["72:true", "72:false", "71:false"]);
    expect(rows[0]?.proxyName).toBe("Router");
  });

  it("filters the IndexManager actions by success and decodes nothing it does not know", async () => {
    await createIndex(db(), { address: INDEX });
    await createActionLog(db(), INDEX, { blockNumber: 1n, timestamp: at(1) }, { success: true, reasonData: null, action: "COLLECT_FEES" });
    await createActionLog(db(), INDEX, { blockNumber: 2n, timestamp: at(2) }, { success: false, reasonData: "0xdeadbeef" });

    const failed = await get<Page<{ success: boolean; error: unknown; reasonData: string }>>(`${v1}/index-actions?success=false`);

    expect(failed.data).toHaveLength(1);
    expect(failed.data[0]).toMatchObject({ success: false, reasonData: "0xdeadbeef", error: null });
    expect((await get<Page<unknown>>(`${v1}/index-actions?success=true&action=COLLECT_FEES`)).data).toHaveLength(1);
  });

  it("lists the protocol contracts of deployments/31337.json", async () => {
    const { data } = await get<{ data: { startBlock: string; contracts: { name: string; address: string }[] } }>(`${v1}/contracts`);

    expect(data.startBlock).toBe(deployment.startBlock.toString());
    expect(data.contracts.find((c) => c.name === "MultiSigWallet")?.address).toBe(lower(deployment.multiSigWallet));
  });
});

describe("keeper routes", () => {
  const db = useTestDatabase();
  const { get } = useApp(db);

  it("merges failed actions and failed rebalances of weight updates in chain order, across pages", async () => {
    await createIndex(db(), { address: INDEX });
    await createActionLog(db(), INDEX, { blockNumber: 1n, timestamp: at(1) });
    await createRebalance(db(), INDEX, { blockNumber: 2n, timestamp: at(2) }, { origin: "WEIGHTS_UPDATE", outcome: "FAILED" });
    await createActionLog(db(), INDEX, { blockNumber: 3n, timestamp: at(3) }, { action: "COLLECT_FEES" });
    await createRebalance(db(), INDEX, { blockNumber: 4n, timestamp: at(4) }, { origin: "DIRECT", outcome: "FAILED" });
    await createActionLog(db(), INDEX, { blockNumber: 5n, timestamp: at(5) }, { success: true });

    const rows = await allPages<{ source: string; blockNumber: string }>((p) => get(p), `${v1}/keeper/failed-actions`, 1);

    expect(rows.map((r) => `${r.blockNumber}:${r.source}`)).toEqual(["3:ACTION", "2:WEIGHTS_UPDATE_REBALANCE", "1:ACTION"]);
    expect((await get<Page<unknown>>(`${v1}/keeper/failed-actions?action=COLLECT_FEES`)).data).toHaveLength(1);
  });

  it("finds weight updates executable at the time of the last indexed block, the bound included", async () => {
    await createIndex(db(), { address: INDEX });
    await setHead(db(), 10n, 1000);
    const proposal = (executableAt: number, expiresAt: number, status: "PENDING" | "EXPIRED") =>
      db().weightProposal.create({
        data: { chainId: CHAIN, indexAddress: INDEX, oldWeight0: 1, oldWeight1: 1, newWeight0: 2, newWeight1: 2, executableAt: at(executableAt), expiresAt: at(expiresAt), status, txHash: txHash(), logIndex: 0, blockNumber: 1n, timestamp: at(1) },
      });
    await proposal(900, 1000, "PENDING");
    await proposal(1001, 2000, "PENDING");
    await proposal(100, 200, "EXPIRED");

    const { data } = await get<{ data: { executableAt: string }[] }>(`${v1}/keeper/executable-weight-updates`);

    expect(data.map((p) => p.executableAt)).toEqual([at(900).toISOString()]);
  });

  it("finds the stale feeds at the time of the last indexed block and the Indexes they block (all of them for USDC)", async () => {
    await createIndex(db(), { address: INDEX });
    await createIndex(db(), { address: address(0x1002), asset0: address(0xb0), asset1: address(0xb1) });
    await setHead(db(), 10n, 10_000);
    const usdc = lower(deployment.usdc);
    await db().priceFeed.createMany({
      data: [
        { chainId: CHAIN, asset: address(0xa0), feed: address(0xf0), maxDelay: 100, lastUpdatedAt: at(9_950), registeredBlock: 1n, updatedBlock: 1n },
        { chainId: CHAIN, asset: address(0xa1), feed: address(0xf1), maxDelay: 100, lastUpdatedAt: at(9_000), registeredBlock: 1n, updatedBlock: 1n },
        { chainId: CHAIN, asset: usdc, feed: address(0xf2), maxDelay: 100, lastUpdatedAt: at(1), registeredBlock: 1n, updatedBlock: 1n },
      ],
    });

    const { data } = await get<{ data: { asset: string; symbol: string | null; blockedIndexes: string[] }[] }>(`${v1}/keeper/stale-price-feeds`);

    expect(data.map((f) => `${f.asset === usdc ? "usdc" : f.asset.slice(-2)}:${f.blockedIndexes.length}`).sort()).toEqual(["a1:1", "usdc:2"]);
    expect(data.find((f) => f.asset === usdc)?.symbol).toBe("USDC");
  });

  it("joins the result per Index of a keeper batch, and walks the attempts by creation", async () => {
    await createIndex(db(), { address: INDEX });
    const batchTx = txHash();
    await db().keeperAttempt.create({ data: { chainId: CHAIN, job: "COLLECT_FEES", status: "PARTIAL", txHash: batchTx, createdAt: at(10) } });
    await db().keeperAttempt.create({ data: { chainId: CHAIN, job: "REBALANCE", indexAddress: INDEX, status: "FAILED", createdAt: at(10) } });
    await createActionLog(db(), INDEX, { blockNumber: 1n, timestamp: at(1) }, { txHash: batchTx, action: "COLLECT_FEES", success: true });

    const rows = await allPages<{ job: string; outcomes: unknown[] }>((p) => get(p), `${v1}/keeper/attempts`, 1);

    expect(rows.map((r) => r.job)).toEqual(["REBALANCE", "COLLECT_FEES"]);
    expect(rows[1]?.outcomes).toEqual([{ index: INDEX, action: "COLLECT_FEES", success: true }]);
  });

  it("reports the indexer from the DB only: checkpoint, head, error counts and the latest errors", async () => {
    await setHead(db(), 42n, 100);
    await db().indexerStatus.create({ data: { chainId: CHAIN, headBlockNumber: 45n, headCheckedAt: at(100), lagBlocks: 3n, blocksPerSecond: 1.5, eventsPerSecond: 0 } });
    await db().indexerError.createMany({ data: [{ chainId: CHAIN, kind: "unknownLog", message: "a" }, { chainId: CHAIN, kind: "unknownLog", message: "b" }, { chainId: CHAIN, kind: "navSkipped", message: "c" }] });

    const { data } = await get<{ data: Record<string, unknown> & { recentErrors: { message: string }[] } }>(`${v1}/indexer/status`);

    expect(data["checkpoint"]).toMatchObject({ blockNumber: "42" });
    expect(data["head"]).toMatchObject({ blockNumber: "45", lagBlocks: "3", blocksPerSecond: 1.5 });
    expect(data["errorCounts"]).toEqual([{ kind: "navSkipped", count: 1 }, { kind: "unknownLog", count: 2 }]);
    expect(data.recentErrors.map((e) => e.message)).toEqual(["c", "b", "a"]);
  });
});
