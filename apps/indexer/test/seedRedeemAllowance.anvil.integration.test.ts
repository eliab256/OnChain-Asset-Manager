// Step 9 of localHelpers/indexer-roadmap.md: IndexInitialized (Trade SEED, initialized Index, seedUsdValue),
// SharesBurned (Trade REDEEM, sharesBurned, usdcOut, reserves) and the allowances (Approval, and the rereads after a
// Transfer of the owner, db.md "`Allowance` e `transferFrom`"), checked against the chain after real redeems, approvals
// and a transferFrom. Needs anvil with the deployment of deployments/31337.json (make dev, or
// anvil --load-state .anvil/31337.json); the transactions are reverted at the end.
import { indexAbi, protocolAddresses } from "@oam/abi";
import { TradeKind } from "@oam/db";
import { createTestClient, erc20Abi, http, maxUint256, parseEventLogs, type Address, type Hex, type PublicClient, type TransactionReceipt } from "viem";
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
/** A holder that only ever receives shares. */
const THIRD: Address = "0x00000000000000000000000000000000000c0ffe";
/** A spender with an unlimited allowance: never read again. */
const UNLIMITED_SPENDER: Address = "0x00000000000000000000000000000000000a11ce";
/** A spender approved only in blocks that a reorg cancels. */
const CANCELLED_SPENDER: Address = "0x00000000000000000000000000000000000b0b00";

const big = (value: { toFixed: () => string }) => BigInt(value.toFixed());

describe.skipIf(probe.client === undefined)(`seed, redeem and allowances against anvil${probe.reason === undefined ? "" : ` (skipped: ${probe.reason})`}`, () => {
  const db = useTestDatabase();
  const client = probe.client as PublicClient;
  const testClient = createTestClient({ mode: "anvil", transport: http(testRpcUrl(), { retryCount: 0 }) });
  const deps = (): RangeDeps => ({ prisma: db(), client, chainId: ANVIL_CHAIN_ID, handlers, batchSize: 2000 });
  let snapshotId: Hex;
  let minter: Minter;
  let index: Address;
  let buyer: Address;
  let other: Address;
  const redeems: TransactionReceipt[] = [];
  let approveOther: TransactionReceipt;
  let approveUnlimited: TransactionReceipt;
  let transferFrom: TransactionReceipt;
  let directTransfer: TransactionReceipt;

  const balanceOf = (owner: Address) => client.readContract({ address: index, abi: erc20Abi, functionName: "balanceOf", args: [owner] });
  const allowanceOf = (owner: Address, spender: Address) =>
    client.readContract({ address: index, abi: erc20Abi, functionName: "allowance", args: [owner, spender] });
  const storedAllowance = (owner: Address, spender: Address) =>
    db().allowance.findUnique({
      where: { chainId_indexAddress_owner_spender: { chainId: ANVIL_CHAIN_ID, indexAddress: index, owner: owner.toLowerCase(), spender: spender.toLowerCase() } },
    });

  beforeAll(async () => {
    snapshotId = await testClient.snapshot();
    minter = await prepareMint(testRpcUrl());
    index = minter.index.toLowerCase() as Address;
    buyer = minter.addressOf("buyer");
    other = minter.addressOf("other");

    await minter.mint(USDC(1_000n), "buyer");
    await minter.mint(USDC(400n), "other");
    redeems.push(await minter.redeem((await balanceOf(buyer)) / 4n, "buyer"));
    // A finite allowance to other, lowered by a transferFrom (no Approval), then read again after a direct transfer.
    approveOther = await minter.approveShares("buyer", other, (await balanceOf(buyer)) / 2n);
    approveUnlimited = await minter.approveShares("buyer", UNLIMITED_SPENDER, maxUint256);
    transferFrom = await minter.transferSharesFrom("other", buyer, THIRD, (await balanceOf(buyer)) / 10n);
    directTransfer = await minter.transferShares("buyer", other, 1n);
    // other sells everything: its position goes back to zero.
    redeems.push(await minter.redeem(await balanceOf(other), "other"));
  }, 90_000);
  afterAll(async () => {
    await testClient.revert({ id: snapshotId });
  });

  it("IndexInitialized writes a Trade SEED, the seedUsdValue of the depositor and the Index's initialization", async () => {
    await backfill(deps(), fixed);
    const events = await db().rawEvent.findMany({ where: { chainId: ANVIL_CHAIN_ID, eventName: "IndexInitialized" } });
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      const args = event.args as { depositor: string; asset0Amount: string; asset1Amount: string; asset0UsdValue: string; asset1UsdValue: string; sharesMinted: string };
      const trade = await db().trade.findFirstOrThrow({ where: { chainId: ANVIL_CHAIN_ID, txHash: event.txHash, logIndex: event.logIndex } });
      expect({
        kind: trade.kind,
        user: trade.user,
        shares: big(trade.shares),
        asset0: big(trade.asset0Amount),
        asset1: big(trade.asset1Amount),
        usd0: trade.asset0UsdValue && big(trade.asset0UsdValue),
        usd1: trade.asset1UsdValue && big(trade.asset1UsdValue),
        usdc: trade.usdcAmount,
        fee: trade.feeAmount,
      }).toEqual({
        kind: TradeKind.SEED,
        user: args.depositor,
        shares: BigInt(args.sharesMinted),
        asset0: BigInt(args.asset0Amount),
        asset1: BigInt(args.asset1Amount),
        usd0: BigInt(args.asset0UsdValue),
        usd1: BigInt(args.asset1UsdValue),
        usdc: null,
        fee: null,
      });

      const row = await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: event.address } } });
      expect({ initialized: row.initialized, initializedBlock: row.initializedBlock, initializedAt: row.initializedAt }).toEqual({
        initialized: true,
        initializedBlock: event.blockNumber,
        initializedAt: event.timestamp,
      });
      const position = await db().position.findUniqueOrThrow({
        where: { chainId_indexAddress_user: { chainId: ANVIL_CHAIN_ID, indexAddress: event.address, user: args.depositor } },
      });
      expect(big(position.seedUsdValue)).toBe(BigInt(args.asset0UsdValue) + BigInt(args.asset1UsdValue));
    }
  });

  it("SharesBurned writes a Trade REDEEM per sale and the position's sharesBurned, usdcOut and fees", async () => {
    await backfill(deps(), fixed);
    const events = redeems.flatMap((receipt) => parseEventLogs({ abi: indexAbi, eventName: "SharesBurned", logs: receipt.logs }));
    expect(events).toHaveLength(2);
    const trades = await db().trade.findMany({ where: { chainId: ANVIL_CHAIN_ID, indexAddress: index, kind: TradeKind.REDEEM }, orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }] });
    expect(trades.map((t) => ({ user: t.user, shares: big(t.shares), asset0: big(t.asset0Amount), asset1: big(t.asset1Amount), usdc: t.usdcAmount && big(t.usdcAmount), fee: t.feeAmount && big(t.feeAmount) }))).toEqual(
      events.map((e) => ({ user: e.args.user.toLowerCase(), shares: e.args.sharesBurned, asset0: e.args.asset0Amount, asset1: e.args.asset1Amount, usdc: e.args.usdcAmountOut, fee: e.args.feeAmount })),
    );

    for (const user of [buyer, other]) {
      const minted = (await db().trade.findMany({ where: { chainId: ANVIL_CHAIN_ID, indexAddress: index, user: user.toLowerCase(), kind: TradeKind.MINT } })).reduce((acc, t) => acc + big(t.feeAmount ?? { toFixed: () => "0" }), 0n);
      const mine = events.filter((e) => e.args.user.toLowerCase() === user.toLowerCase());
      const position = await db().position.findUniqueOrThrow({ where: { chainId_indexAddress_user: { chainId: ANVIL_CHAIN_ID, indexAddress: index, user: user.toLowerCase() } } });
      expect({ balance: big(position.balance), sharesBurned: big(position.sharesBurned), usdcOut: big(position.usdcOut), feesPaid: big(position.feesPaid) }).toEqual({
        balance: await balanceOf(user),
        sharesBurned: mine.reduce((acc, e) => acc + e.args.sharesBurned, 0n),
        usdcOut: mine.reduce((acc, e) => acc + e.args.usdcAmountOut, 0n),
        feesPaid: minted + mine.reduce((acc, e) => acc + e.args.feeAmount, 0n),
      });
    }
  });

  it("every SharesMinted and SharesBurned notifies its user once with TRADE_CONFIRMED, the seed does not", async () => {
    await backfill(deps(), fixed);
    const trades = await db().trade.findMany({ where: { chainId: ANVIL_CHAIN_ID, indexAddress: index }, orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }] });
    expect(trades.filter((t) => t.kind === TradeKind.REDEEM)).toHaveLength(2);
    const notifications = await db().notification.findMany({
      where: { chainId: ANVIL_CHAIN_ID, indexAddress: index, type: "TRADE_CONFIRMED" },
      orderBy: [{ blockNumber: "asc" }, { dedupKey: "asc" }],
    });
    expect(
      notifications.map((n) => ({ recipient: n.recipient, dedupKey: n.dedupKey, blockNumber: n.blockNumber, txHash: n.txHash, read: n.read, payload: n.payload })),
    ).toEqual(
      trades
        .filter((t) => t.kind !== TradeKind.SEED)
        .map((t) => ({
          recipient: t.user,
          dedupKey: `${t.txHash}:${t.logIndex}`,
          blockNumber: t.blockNumber,
          txHash: t.txHash,
          read: false,
          payload: { type: "TRADE_CONFIRMED", kind: t.kind, shares: t.shares.toFixed(), usdcAmount: t.usdcAmount?.toFixed(), feeAmount: t.feeAmount?.toFixed() },
        })),
    );
  });

  it("the Index's reserves, fees, supply and holders match the chain after seed, mints and redeems", async () => {
    await backfill(deps(), fixed);
    const row = await db().index.findUniqueOrThrow({ where: { chainId_address: { chainId: ANVIL_CHAIN_ID, address: index } } });
    const [reserve0, reserve1] = await client.readContract({ address: index, abi: indexAbi, functionName: "getAssetsReserves" });
    const [, totalFees] = await client.readContract({ address: index, abi: indexAbi, functionName: "getFeesInfo" });
    const totalSupply = await client.readContract({ address: index, abi: erc20Abi, functionName: "totalSupply" });
    expect({ reserve0: big(row.reserve0), reserve1: big(row.reserve1), accruedFees: big(row.accruedFees), totalSupply: big(row.totalSupply) }).toEqual({
      reserve0,
      reserve1,
      accruedFees: totalFees,
      totalSupply,
    });
    // other sold everything: no longer a holder.
    const holders = await db().position.count({ where: { chainId: ANVIL_CHAIN_ID, indexAddress: index, balance: { gt: 0 } } });
    expect(row.holderCount).toBe(holders);
    expect(await balanceOf(other)).toBe(0n);
  });

  it("allowances match the chain: lowered by the transferFrom, read again after a direct transfer, unlimited never read", async () => {
    await backfill(deps(), fixed);
    const finite = await storedAllowance(buyer, other);
    expect(finite === null ? null : big(finite.value)).toBe(await allowanceOf(buyer, other));
    // The last Transfer of the owner after the Approval is the direct one: it read the value again.
    expect({ block: finite?.updatedBlock, tx: finite?.updatedTx }).toEqual({ block: directTransfer.blockNumber, tx: directTransfer.transactionHash });
    expect(big(finite?.value ?? { toFixed: () => "0" })).toBeLessThan(
      parseEventLogs({ abi: erc20Abi, eventName: "Approval", logs: approveOther.logs })[0]?.args.value ?? 0n,
    );
    expect(transferFrom.status).toBe("success");

    const unlimited = await storedAllowance(buyer, UNLIMITED_SPENDER);
    expect({ value: unlimited && big(unlimited.value), block: unlimited?.updatedBlock, tx: unlimited?.updatedTx }).toEqual({
      value: maxUint256,
      block: approveUnlimited.blockNumber,
      tx: approveUnlimited.transactionHash,
    });
  });

  it("processing the blocks of an approve and of a transferFrom again changes nothing", async () => {
    await backfill(deps(), fixed);
    const before = await dumpChainState(db(), ANVIL_CHAIN_ID);
    for (const receipt of [approveOther, transferFrom, redeems[0]]) {
      const n = receipt?.blockNumber as bigint;
      await processRange(deps(), n, n);
    }
    await backfill(deps(), fixed);
    expect(await dumpChainState(db(), ANVIL_CHAIN_ID)).toEqual(before);
  });

  it("recomputing Index and Position from Trade and ShareTransfer gives the handlers' increments", async () => {
    await backfill(deps(), fixed);
    const before = await dumpChainState(db(), ANVIL_CHAIN_ID);
    for (const row of before.Index ?? []) await db().$transaction((tx) => recomputeIndexState(tx, ANVIL_CHAIN_ID, String(row.address)));
    expect(await dumpChainState(db(), ANVIL_CHAIN_ID)).toEqual(before);
  });

  // Last: it moves the chain (its own snapshot, reverted inside).
  it("a reorg that cancels an approve and a transferFrom brings the allowances back to the common block", async () => {
    await backfill(deps(), fixed);
    const valueBefore = await allowanceOf(buyer, other);
    const rowBefore = await storedAllowance(buyer, other);
    const fork = await testClient.snapshot();
    await minter.approveShares("buyer", CANCELLED_SPENDER, 5n);
    await minter.transferSharesFrom("other", buyer, THIRD, 1n);
    await backfill(deps(), fixed);
    expect(await storedAllowance(buyer, CANCELLED_SPENDER)).not.toBeNull();
    expect(big((await storedAllowance(buyer, other))?.value ?? { toFixed: () => "0" })).toBe(valueBefore - 1n);

    // The cancelled blocks are replaced by empty ones, one more so that the head passes the checkpoint.
    await testClient.revert({ id: fork });
    await testClient.mine({ blocks: 3 });
    const result = await backfill(deps(), fixed);
    expect(result.range.reorgs).toHaveLength(1);
    expect(result.range.reorgs[0]?.summary).toMatchObject({ allowancesRewritten: 1, allowancesDeleted: 1 });
    expect(await storedAllowance(buyer, CANCELLED_SPENDER)).toBeNull();
    expect(await storedAllowance(buyer, other)).toEqual(rowBefore);

    const afterRollback = await dumpChainState(db(), ANVIL_CHAIN_ID);
    await resetDatabase(db());
    await backfill(deps(), fixed);
    expect(await dumpChainState(db(), ANVIL_CHAIN_ID)).toEqual(afterRollback);
  });
});
