// Step 6 of localHelpers/indexer-roadmap.md, the buy flow: IndexCreated (Index, Token), SharesMinted (Trade, Position,
// accruedFees, reserves) and Transfer (ShareTransfer, Position.balance, totalSupply, holderCount), checked against the
// chain after real mints made with the SDK and share transfers between users. Needs anvil with the deployment of
// deployments/31337.json (make dev, or anvil --load-state .anvil/31337.json); the transactions are reverted at the end.
import { indexAbi, protocolAddresses } from "@oam/abi";
import { createTestClient, erc20Abi, http, parseEventLogs, type Address, type Hex, type PublicClient, type TransactionReceipt } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handlers } from "../src/handlers/index.js";
import { processRange, type RangeDeps } from "../src/pipeline.js";
import { recomputeIndexState } from "../src/repositories/state.js";
import { backfill } from "../src/runner.js";
import { ANVIL_CHAIN_ID, probeAnvil, testRpcUrl } from "./helpers/anvil.js";
import { resetDatabase, useTestDatabase } from "./helpers/db.js";
import { dumpChainState } from "./helpers/dump.js";
import { prepareMint, type Minter } from "./helpers/mint.js";

const probe = await probeAnvil();
const fixed = protocolAddresses[ANVIL_CHAIN_ID];
const USDC = (amount: bigint) => amount * 10n ** 6n;
/** A holder that only ever receives shares by transfer. */
const THIRD: Address = "0x00000000000000000000000000000000000c0ffe";

const big = (value: { toFixed: () => string }) => BigInt(value.toFixed());

describe.skipIf(probe.client === undefined)(`buy flow against anvil${probe.reason === undefined ? "" : ` (skipped: ${probe.reason})`}`, () => {
  const db = useTestDatabase();
  const client = probe.client as PublicClient;
  const testClient = createTestClient({ mode: "anvil", transport: http(testRpcUrl(), { retryCount: 0 }) });
  const deps = (): RangeDeps => ({ prisma: db(), client, chainId: ANVIL_CHAIN_ID, handlers, batchSize: 2000 });
  let snapshotId: Hex;
  let minter: Minter;
  let index: Address;
  /** The three buys, in order: buyer 1 000 USDC, other 500, buyer 250. */
  const mints: TransactionReceipt[] = [];
  /** Every transfer of the scenario, in order. */
  const transfers: TransactionReceipt[] = [];

  beforeAll(async () => {
    // Before prepareMint: its transactions (feeds, mock router) are test state too.
    snapshotId = await testClient.snapshot();
    minter = await prepareMint(testRpcUrl());
    // Lowercase, as the DB stores addresses: the registry returns it checksummed.
    index = minter.index.toLowerCase() as Address;
    const buyer = minter.addressOf("buyer");
    const other = minter.addressOf("other");
    const balanceOf = (owner: Address) => client.readContract({ address: index, abi: erc20Abi, functionName: "balanceOf", args: [owner] });

    mints.push(await minter.mint(USDC(1_000n), "buyer"));
    mints.push(await minter.mint(USDC(500n), "other"));
    mints.push(await minter.mint(USDC(250n), "buyer"));
    // Half of buyer's shares to other, then all of other's shares to THIRD: other goes back to zero.
    transfers.push(await minter.transferShares("buyer", other, (await balanceOf(buyer)) / 2n));
    transfers.push(await minter.transferShares("other", THIRD, await balanceOf(other)));
    // A zero-value transfer and a self-transfer: rows in ShareTransfer, no change to any balance.
    transfers.push(await minter.transferShares("buyer", other, 0n));
    transfers.push(await minter.transferShares("buyer", buyer, 1n));
  }, 60_000);
  afterAll(async () => {
    await testClient.revert({ id: snapshotId });
  });

  it("IndexCreated writes the Index with name and symbol of the chain, and the Token of both assets", async () => {
    await backfill(deps(), fixed);
    const created = await db().rawEvent.findMany({ where: { chainId: ANVIL_CHAIN_ID, eventName: "IndexCreated" } });
    const rows = await db().index.findMany({ where: { chainId: ANVIL_CHAIN_ID } });
    expect(rows).toHaveLength(created.length);

    for (const event of created) {
      const args = event.args as { indexAddress: Address; asset0: Address; asset1: Address; asset0Weight: string; asset1Weight: string; feePercentage: number; assetManager: Address };
      const row = rows.find((r) => r.address === args.indexAddress);
      const read = (functionName: "name" | "symbol") => client.readContract({ address: args.indexAddress, abi: erc20Abi, functionName, blockNumber: event.blockNumber });
      expect(row).toMatchObject({
        name: await read("name"),
        symbol: await read("symbol"),
        asset0: args.asset0,
        asset1: args.asset1,
        feePercentage: args.feePercentage,
        assetManager: args.assetManager,
        initialWeight0: Number(args.asset0Weight),
        initialWeight1: Number(args.asset1Weight),
        weight0: Number(args.asset0Weight),
        weight1: Number(args.asset1Weight),
        createdBlock: event.blockNumber,
        createdTxHash: event.txHash,
        createdAt: event.timestamp,
      });
      for (const asset of [args.asset0, args.asset1]) {
        const token = await db().token.findUnique({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: asset } } });
        const meta = (functionName: "name" | "symbol" | "decimals") => client.readContract({ address: asset, abi: erc20Abi, functionName });
        expect(token).toEqual({ chainId: ANVIL_CHAIN_ID, address: asset, name: await meta("name"), symbol: await meta("symbol"), decimals: await meta("decimals") });
      }
    }
    expect(await db().indexerError.count()).toBe(0);
  });

  it("balances, totalSupply and holderCount match the chain after mints and transfers", async () => {
    await backfill(deps(), fixed);
    const positions = await db().position.findMany({ where: { chainId: ANVIL_CHAIN_ID, indexAddress: index } });
    const row = await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: index } } });

    for (const position of positions) {
      const onChain = await client.readContract({ address: index, abi: erc20Abi, functionName: "balanceOf", args: [position.user as Address] });
      expect({ user: position.user, balance: big(position.balance) }).toEqual({ user: position.user, balance: onChain });
    }
    expect(big(row.totalSupply)).toBe(await client.readContract({ address: index, abi: erc20Abi, functionName: "totalSupply" }));
    expect(row.holderCount).toBe(positions.filter((p) => big(p.balance) > 0n).length);
    // other went back to zero and left; THIRD only received by transfer.
    const byUser = new Map(positions.map((p) => [p.user, big(p.balance)]));
    expect(byUser.get(minter.addressOf("other").toLowerCase())).toBe(0n);
    expect(byUser.get(THIRD)).toBeGreaterThan(0n);
    expect(await db().indexerError.count()).toBe(0);
  });

  it("every Transfer of the Index is a ShareTransfer row, zero-value and self-transfers included", async () => {
    const { head } = await backfill(deps(), fixed);
    const logs = await client.getContractEvents({ address: index, abi: indexAbi, eventName: "Transfer", fromBlock: fixed.startBlock, toBlock: head });
    const rows = await db().shareTransfer.findMany({ where: { chainId: ANVIL_CHAIN_ID, indexAddress: index }, orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }] });
    expect(rows.map((r) => ({ from: r.from, to: r.to, value: big(r.value), txHash: r.txHash, logIndex: r.logIndex }))).toEqual(
      logs.map((log) => ({ from: log.args.from?.toLowerCase(), to: log.args.to?.toLowerCase(), value: log.args.value, txHash: log.transactionHash, logIndex: log.logIndex })),
    );
    const scenario = new Set(transfers.map((r) => r.transactionHash));
    expect(rows.filter((r) => scenario.has(r.txHash as Hex)).map((r) => big(r.value))).toContain(0n);
  });

  it("a transfer between two people notifies the receiver with SHARES_RECEIVED; mint, zero-value and self-transfers do not", async () => {
    await backfill(deps(), fixed);
    const rows = await db().notification.findMany({ where: { chainId: ANVIL_CHAIN_ID, indexAddress: index, type: "SHARES_RECEIVED" }, orderBy: [{ blockNumber: "asc" }] });
    const [toOther, toThird] = transfers.map((receipt) => parseEventLogs({ abi: indexAbi, eventName: "Transfer", logs: receipt.logs })[0]);
    expect(rows.map((n) => ({ recipient: n.recipient, dedupKey: n.dedupKey, payload: n.payload }))).toEqual(
      [toOther, toThird].map((log) => ({
        recipient: log?.args.to.toLowerCase(),
        dedupKey: `${log?.transactionHash}:${log?.logIndex}`,
        payload: { type: "SHARES_RECEIVED", from: log?.args.from.toLowerCase(), shares: log?.args.value.toString() },
      })),
    );
  });

  it("SharesMinted writes one Trade MINT per buy and adds what the user paid to the position and the Index", async () => {
    await backfill(deps(), fixed);
    const events = mints.flatMap((receipt) => parseEventLogs({ abi: indexAbi, eventName: "SharesMinted", logs: receipt.logs }));
    expect(events).toHaveLength(3);

    const trades = await db().trade.findMany({ where: { chainId: ANVIL_CHAIN_ID, indexAddress: index, kind: "MINT" }, orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }] });
    expect(trades.map((t) => ({ user: t.user, shares: big(t.shares), asset0: big(t.asset0Amount), asset1: big(t.asset1Amount), usdc: t.usdcAmount && big(t.usdcAmount), fee: t.feeAmount && big(t.feeAmount), txHash: t.txHash }))).toEqual(
      events.map((e) => ({ user: e.args.user.toLowerCase(), shares: e.args.sharesMinted, asset0: e.args.asset0Amount, asset1: e.args.asset1Amount, usdc: e.args.usdcAmountIn, fee: e.args.feeAmount, txHash: e.transactionHash })),
    );

    const sum = (user: Address, pick: (e: (typeof events)[number]) => bigint) =>
      events.filter((e) => e.args.user.toLowerCase() === user.toLowerCase()).reduce((acc, e) => acc + pick(e), 0n);
    for (const who of ["buyer", "other"] as const) {
      const user = minter.addressOf(who);
      const position = await db().position.findUniqueOrThrow({ where: { chainId_indexAddress_user: { chainId: ANVIL_CHAIN_ID, indexAddress: index, user: user.toLowerCase() } } });
      expect({ sharesMinted: big(position.sharesMinted), usdcIn: big(position.usdcIn), feesPaid: big(position.feesPaid) }).toEqual({
        sharesMinted: sum(user, (e) => e.args.sharesMinted),
        usdcIn: sum(user, (e) => e.args.usdcAmountIn),
        feesPaid: sum(user, (e) => e.args.feeAmount),
      });
    }

    const row = await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: index } } });
    const [, totalFees] = await client.readContract({ address: index, abi: indexAbi, functionName: "getFeesInfo" });
    expect(big(row.accruedFees)).toBe(totalFees);
    // Reserves: seed (IndexInitialized, step 9) + mints give the chain's ones, as long as no rebalance is handled
    // (step 10): the snapshot has none.
    const [reserve0, reserve1] = await client.readContract({ address: index, abi: indexAbi, functionName: "getAssetsReserves" });
    expect({ reserve0: big(row.reserve0), reserve1: big(row.reserve1) }).toEqual({ reserve0, reserve1 });
  });

  it("processing the blocks of a mint and of a transfer again changes nothing", async () => {
    await backfill(deps(), fixed);
    const before = await dumpChainState(db(), ANVIL_CHAIN_ID);
    for (const receipt of [mints[0], transfers[0]]) {
      const n = receipt?.blockNumber as bigint;
      await processRange(deps(), n, n);
    }
    // Processing an old block moves the checkpoint back to it: the next run goes over the blocks after it again,
    // and that writes nothing new either.
    await backfill(deps(), fixed);
    expect(await dumpChainState(db(), ANVIL_CHAIN_ID)).toEqual(before);
  });

  it("recomputing Index and Position from Trade and ShareTransfer gives the handlers' increments", async () => {
    await backfill(deps(), fixed);
    const before = await dumpChainState(db(), ANVIL_CHAIN_ID);
    for (const row of before.Index ?? []) await db().$transaction((tx) => recomputeIndexState(tx, ANVIL_CHAIN_ID, String(row.address)));
    expect(await dumpChainState(db(), ANVIL_CHAIN_ID)).toEqual(before);
  });

  it("a replay from an empty database gives the same state", async () => {
    await backfill(deps(), fixed);
    const first = await dumpChainState(db(), ANVIL_CHAIN_ID);
    expect(first.Trade?.length).toBeGreaterThan(0);
    await resetDatabase(db());
    await backfill(deps(), fixed);
    expect(await dumpChainState(db(), ANVIL_CHAIN_ID)).toEqual(first);
  });
});
