// Step 12 of localHelpers/indexer-roadmap.md: feeds (PriceFeed from the registrations of the deploy, a feed switched
// through a PriceFeedProposal), prices read at every block (PricePoint, PriceFeed.last*) and NavSnapshot, against
// anvil. The NAV is checked against Index.getAssetsUsdValue() read at the same block, the contract's own number. Needs
// anvil with the deployment of deployments/31337.json (make dev, or anvil --load-state .anvil/31337.json); the
// transactions are reverted at the end.
import { readFileSync } from "node:fs";
import { indexAbi, priceFeedManagerAbi, protocolAddresses } from "@oam/abi";
import { NavTrigger, ProposalStatus } from "@oam/db";
import { PriceFeedManagerCalls } from "@oam/sdk";
import { createTestClient, erc20Abi, getAddress, http, parseAbi, parseEventLogs, type Address, type Hex, type PublicClient, type TransactionReceipt } from "viem";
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
const USDC = (amount: bigint) => amount * 10n ** 6n;
const DAY = 24n * 60n * 60n;
const big = (value: { toFixed: () => string }) => BigInt(value.toFixed());
const lower = (address: string) => address.toLowerCase();
const feedAbi = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function decimals() view returns (uint8)",
]);
/** The LINK mock feed of the deploy: the new feed of asset0 in the switch, a feed the Index does not use before it. */
const LINK_FEED = getAddress(
  (JSON.parse(readFileSync(new URL("../../../deployments/31337.json", import.meta.url), "utf8")) as { mocks: { LINK: { priceFeed: string } } }).mocks.LINK.priceFeed,
);

describe.skipIf(probe.client === undefined)(`prices and NAV against anvil${probe.reason === undefined ? "" : ` (skipped: ${probe.reason})`}`, () => {
  const db = useTestDatabase();
  const client = probe.client as PublicClient;
  const testClient = createTestClient({ mode: "anvil", transport: http(testRpcUrl(), { retryCount: 0 }) });
  const deps = (): RangeDeps => ({ prisma: db(), client, chainId: ANVIL_CHAIN_ID, handlers, batchSize: 2000 });
  let snapshotId: Hex;
  let minter: Minter;
  let index: Address;
  let asset0: Address;
  let priceMove: TransactionReceipt;
  let usdcMove: TransactionReceipt;
  let shared: { mint: TransactionReceipt; price: TransactionReceipt };
  let switchProposed: TransactionReceipt;
  let switchExecuted: TransactionReceipt;
  let oldFeed0: Address;

  const navAt = (blockNumber: bigint) => db().navSnapshot.findUnique({ where: { chainId_indexAddress_blockNumber: { chainId: ANVIL_CHAIN_ID, indexAddress: index, blockNumber } } });
  const usdValueAt = async (blockNumber: bigint) => (await client.readContract({ address: index, abi: indexAbi, functionName: "getAssetsUsdValue", blockNumber }))[2];
  const feedOf = async (asset: Address, blockNumber?: bigint) =>
    (await client.readContract({ address: fixed.priceFeedManager, abi: priceFeedManagerAbi, functionName: "getPriceFeedConfig", args: [asset], ...(blockNumber === undefined ? {} : { blockNumber }) })).feed;

  /** The holders of `indexes` at the end of `blockNumber`, by balanceOf on the chain, among every user the DB has seen. Distinct, sorted. */
  const holdersAt = async (blockNumber: bigint, indexes: readonly string[]) => {
    const positions = await db().position.findMany({ where: { chainId: ANVIL_CHAIN_ID, indexAddress: { in: [...indexes] } }, select: { indexAddress: true, user: true } });
    const holders = new Set<string>();
    for (const p of positions) {
      const balance = await client.readContract({ address: p.indexAddress as Address, abi: indexAbi, functionName: "balanceOf", args: [p.user as Address], blockNumber });
      if (balance > 0n) holders.add(p.user);
    }
    return [...holders].sort();
  };

  beforeAll(async () => {
    snapshotId = await testClient.snapshot();
    minter = await prepareMint(testRpcUrl());
    index = lower(minter.index) as Address;
    asset0 = minter.assets.asset0;
    oldFeed0 = await feedOf(asset0);
    await minter.mint(USDC(1_000n), "buyer");
    // A new round of asset0 alone: PricePoint and a NavSnapshot PRICE.
    priceMove = await minter.movePrice(asset0, 105n, 100n);
    // A new round of USDC alone: PricePoint, no NavSnapshot (USDC is not in the NAV).
    usdcMove = await minter.movePrice(fixed.usdc, 1001n, 1000n);
    // A mint and a price move in the same block: one NavSnapshot, EVENT.
    shared = await minter.mintAndMovePriceInOneBlock(USDC(300n), asset0, 102n, 100n);
    // asset0 switched to the LINK feed through a proposal: 2 days of delay, the new feed refreshed before execution.
    const maxDelay = (await client.readContract({ address: fixed.priceFeedManager, abi: priceFeedManagerAbi, functionName: "getPriceFeedConfig", args: [asset0] })).maxDelay;
    switchProposed = await minter.sendAsMultiSig(PriceFeedManagerCalls.proposePriceFeedUpdateCallParameters({ priceFeedManager: fixed.priceFeedManager, asset: asset0, feed: LINK_FEED, maxDelay }));
    await minter.timeTravel(2n * DAY + 60n);
    await minter.refreshFeed(LINK_FEED);
    switchExecuted = await minter.sendAsMultiSig(PriceFeedManagerCalls.executePriceFeedUpdateCallParameters({ priceFeedManager: fixed.priceFeedManager, asset: asset0 }));
  }, 180_000);
  afterAll(async () => {
    await testClient.revert({ id: snapshotId });
  });

  it("PriceFeed has one row per registered asset with the chain's feed, maxDelay and decimals", async () => {
    await backfill(deps(), fixed);
    const rows = await db().priceFeed.findMany({ where: { chainId: ANVIL_CHAIN_ID } });
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const row of rows) {
      const config = await client.readContract({ address: fixed.priceFeedManager, abi: priceFeedManagerAbi, functionName: "getPriceFeedConfig", args: [row.asset as Address] });
      const decimals = await client.readContract({ address: config.feed, abi: feedAbi, functionName: "decimals" });
      expect({ feed: row.feed, maxDelay: row.maxDelay, decimals: row.decimals }).toEqual({ feed: lower(config.feed), maxDelay: Number(config.maxDelay), decimals });
    }
  });

  it("a new round gives a PricePoint at its block with the round of the chain, and PriceFeed.last* follows it", async () => {
    await backfill(deps(), fixed);
    const [roundId, answer, , updatedAt] = await client.readContract({ address: oldFeed0, abi: feedAbi, functionName: "latestRoundData", blockNumber: priceMove.blockNumber });
    const point = await db().pricePoint.findUniqueOrThrow({ where: { chainId_feed_roundId: { chainId: ANVIL_CHAIN_ID, feed: lower(oldFeed0), roundId: roundId.toString() } } });
    expect({ asset: point.asset, answer: big(point.answer), updatedAt: point.updatedAt.getTime() / 1000, block: point.blockNumber }).toEqual({
      asset: lower(asset0),
      answer,
      updatedAt: Number(updatedAt),
      block: priceMove.blockNumber,
    });
    // At the end, last* is the last round of the current feed of each asset.
    for (const row of await db().priceFeed.findMany({ where: { chainId: ANVIL_CHAIN_ID } })) {
      const [lastRound, lastAnswer] = await client.readContract({ address: row.feed as Address, abi: feedAbi, functionName: "latestRoundData" });
      expect({ asset: row.asset, round: row.lastRoundId && big(row.lastRoundId), answer: row.lastAnswer && big(row.lastAnswer) }).toEqual({ asset: row.asset, round: lastRound, answer: lastAnswer });
    }
  });

  it("a price move alone gives a NavSnapshot PRICE whose NAV is the contract's getAssetsUsdValue at that block", async () => {
    await backfill(deps(), fixed);
    const nav = await navAt(priceMove.blockNumber);
    const supply = await client.readContract({ address: index, abi: erc20Abi, functionName: "totalSupply", blockNumber: priceMove.blockNumber });
    const total = await usdValueAt(priceMove.blockNumber);
    expect({ trigger: nav?.trigger, navUsd: nav && big(nav.navUsd), totalSupply: nav && big(nav.totalSupply), sharePrice: nav && big(nav.sharePriceUsd) }).toEqual({
      trigger: NavTrigger.PRICE,
      navUsd: total,
      totalSupply: supply,
      sharePrice: (total * 10n ** 18n) / supply,
    });
  });

  it("a USDC round gives a PricePoint and no NavSnapshot", async () => {
    await backfill(deps(), fixed);
    expect(await db().pricePoint.count({ where: { chainId: ANVIL_CHAIN_ID, asset: lower(fixed.usdc), blockNumber: usdcMove.blockNumber } })).toBe(1);
    expect(await navAt(usdcMove.blockNumber)).toBeNull();
  });

  it("a mint and a price move in the same block give one NavSnapshot, EVENT, with the values at the end of the block", async () => {
    await backfill(deps(), fixed);
    const rows = await db().navSnapshot.findMany({ where: { chainId: ANVIL_CHAIN_ID, indexAddress: index, blockNumber: shared.mint.blockNumber } });
    expect(rows.map((r) => r.trigger)).toEqual([NavTrigger.EVENT]);
    expect(big(rows[0]?.navUsd ?? { toFixed: () => "0" })).toBe(await usdValueAt(shared.mint.blockNumber));
  });

  it("a feed switched through a proposal: the proposal EXECUTED, PriceFeed on the new feed with its decimals, a PricePoint of it in the same block", async () => {
    await backfill(deps(), fixed);
    const proposal = await db().priceFeedProposal.findFirstOrThrow({ where: { chainId: ANVIL_CHAIN_ID, txHash: switchProposed.transactionHash } });
    expect({ status: proposal.status, feed: proposal.feed, closedTx: proposal.closedTxHash }).toEqual({ status: ProposalStatus.EXECUTED, feed: lower(LINK_FEED), closedTx: switchExecuted.transactionHash });
    const row = await db().priceFeed.findUniqueOrThrow({ where: { chainId_asset: { chainId: ANVIL_CHAIN_ID, asset: lower(asset0) } } });
    const decimals = await client.readContract({ address: LINK_FEED, abi: feedAbi, functionName: "decimals" });
    expect({ feed: row.feed, decimals: row.decimals, updatedBlock: row.updatedBlock }).toEqual({ feed: lower(LINK_FEED), decimals, updatedBlock: switchExecuted.blockNumber });
    expect(await db().pricePoint.count({ where: { chainId: ANVIL_CHAIN_ID, feed: lower(LINK_FEED), asset: lower(asset0), blockNumber: switchExecuted.blockNumber } })).toBe(1);
    // The NAV of that block uses the new feed, as the contract does.
    expect(big((await navAt(switchExecuted.blockNumber))?.navUsd ?? { toFixed: () => "0" })).toBe(await usdValueAt(switchExecuted.blockNumber));
  });

  it("a feed proposal notifies the holders of the Indexes with that asset with PRICE_FEED_PROPOSED, old and new feed", async () => {
    await backfill(deps(), fixed);
    const event = parseEventLogs({ abi: priceFeedManagerAbi, eventName: "PriceFeedUpdateProposed", logs: switchProposed.logs })[0];
    const withAsset0 = (await db().index.findMany({ where: { chainId: ANVIL_CHAIN_ID, OR: [{ asset0: lower(asset0) }, { asset1: lower(asset0) }] } })).map((row) => row.address);
    expect(withAsset0).toContain(index);
    const holders = await holdersAt(switchProposed.blockNumber, withAsset0);
    const rows = await db().notification.findMany({ where: { chainId: ANVIL_CHAIN_ID, type: "PRICE_FEED_PROPOSED", txHash: switchProposed.transactionHash }, orderBy: { recipient: "asc" } });
    expect(rows.map((n) => ({ recipient: n.recipient, indexAddress: n.indexAddress, dedupKey: n.dedupKey, payload: n.payload }))).toEqual(
      holders.map((recipient) => ({
        recipient,
        indexAddress: null,
        dedupKey: `${switchProposed.transactionHash}:${event?.logIndex}`,
        payload: { type: "PRICE_FEED_PROPOSED", asset: lower(asset0), oldFeed: lower(oldFeed0), newFeed: lower(LINK_FEED), maxDelay: Number(event?.args.maxDelay), executableAt: Number(event?.args.executableAt) },
      })),
    );
  });

  it("PRICE_FEED_STALE comes at the first block where the round is older than maxDelay, to the holders of that block, USDC to every Index's", async () => {
    await backfill(deps(), fixed);
    const rows = await db().notification.findMany({ where: { chainId: ANVIL_CHAIN_ID, type: "PRICE_FEED_STALE" }, orderBy: [{ blockNumber: "asc" }, { recipient: "asc" }] });
    // The two days of the feed switch leave USDC without a new round.
    expect(rows.some((n) => (n.payload as { asset: string }).asset === lower(fixed.usdc) && (n.blockNumber ?? 0n) > switchProposed.blockNumber)).toBe(true);
    const allIndexes = (await db().index.findMany({ where: { chainId: ANVIL_CHAIN_ID }, select: { address: true } })).map((row) => row.address);
    for (const key of new Set(rows.map((n) => n.dedupKey))) {
      const group = rows.filter((n) => n.dedupKey === key);
      const first = group[0];
      if (first === undefined) continue;
      const payload = first.payload as { asset: Address; feed: Address; lastUpdatedAt: number; maxDelay: number };
      const blockNumber = first.blockNumber ?? 0n;
      expect(group.every((n) => n.blockNumber === blockNumber && n.txHash === null && n.indexAddress === null)).toBe(true);
      expect(key).toBe(`stale:${payload.feed}:${payload.lastUpdatedAt}`);
      // Stale at its block, by the chain's round and maxDelay at that block.
      const staleAt = async (n: bigint) => {
        const [, , , updatedAt] = await client.readContract({ address: payload.feed, abi: feedAbi, functionName: "latestRoundData", blockNumber: n });
        const { timestamp } = await client.getBlock({ blockNumber: n });
        return { updatedAt: Number(updatedAt), stale: Number(timestamp) - Number(updatedAt) > payload.maxDelay };
      };
      const config = await client.readContract({ address: fixed.priceFeedManager, abi: priceFeedManagerAbi, functionName: "getPriceFeedConfig", args: [payload.asset], blockNumber });
      expect({ feed: lower(config.feed), maxDelay: Number(config.maxDelay) }).toEqual({ feed: payload.feed, maxDelay: payload.maxDelay });
      expect(await staleAt(blockNumber)).toEqual({ updatedAt: payload.lastUpdatedAt, stale: true });
      // The first block for that round: one block earlier it was another round, or not stale yet.
      const before = await staleAt(blockNumber - 1n);
      expect(before.updatedAt !== payload.lastUpdatedAt || !before.stale).toBe(true);
      const indexes = payload.asset === lower(fixed.usdc) ? allIndexes : (await db().index.findMany({ where: { chainId: ANVIL_CHAIN_ID, OR: [{ asset0: payload.asset }, { asset1: payload.asset }] } })).map((row) => row.address);
      expect(group.map((n) => n.recipient)).toEqual(await holdersAt(blockNumber, indexes));
    }
  });

  it("a feed whose read fails writes an IndexerError and the block goes on", async () => {
    await backfill(deps(), fixed);
    const fork = await testClient.snapshot();
    try {
      const usdcFeed = await feedOf(fixed.usdc);
      // No code at the feed: latestRoundData() returns nothing, and the call fails for that feed only.
      await testClient.setCode({ address: usdcFeed, bytecode: "0x" });
      await testClient.mine({ blocks: 1 });
      const head = await client.getBlockNumber({ cacheTime: 0 });
      await backfill(deps(), fixed);
      expect((await db().checkpoint.findUniqueOrThrow({ where: { chainId: ANVIL_CHAIN_ID } })).lastBlockNumber).toBe(head);
      const errors = await db().indexerError.findMany({ where: { chainId: ANVIL_CHAIN_ID, blockNumber: head } });
      expect(errors.map((e) => e.context?.split(" ")[0])).toEqual(["priceRead"]);
    } finally {
      await testClient.revert({ id: fork });
    }
  });

  // Last: it moves the chain (its own snapshot, reverted inside).
  it("a reorg that cancels a price move and a feed switch gives back the old round, the old feed and its decimals", async () => {
    await resetDatabase(db());
    await backfill(deps(), fixed);
    const fork = await testClient.snapshot();
    const before = await dumpChainState(db(), ANVIL_CHAIN_ID);
    // On top: a price move of the new feed, and asset0 switched back to its old feed.
    await minter.movePrice(asset0, 110n, 100n);
    const maxDelay = (await client.readContract({ address: fixed.priceFeedManager, abi: priceFeedManagerAbi, functionName: "getPriceFeedConfig", args: [asset0] })).maxDelay;
    await minter.sendAsMultiSig(PriceFeedManagerCalls.proposePriceFeedUpdateCallParameters({ priceFeedManager: fixed.priceFeedManager, asset: asset0, feed: oldFeed0, maxDelay }));
    await minter.timeTravel(2n * DAY + 60n);
    await minter.refreshFeed(oldFeed0);
    await minter.sendAsMultiSig(PriceFeedManagerCalls.executePriceFeedUpdateCallParameters({ priceFeedManager: fixed.priceFeedManager, asset: asset0 }));
    await backfill(deps(), fixed);
    expect((await db().priceFeed.findUniqueOrThrow({ where: { chainId_asset: { chainId: ANVIL_CHAIN_ID, asset: lower(asset0) } } })).feed).toBe(lower(oldFeed0));

    await testClient.revert({ id: fork });
    await testClient.mine({ blocks: 3 });
    const result = await backfill(deps(), fixed);
    expect(result.range.reorgs).toHaveLength(1);
    expect(result.range.reorgs[0]?.summary).toMatchObject({ priceFeedsRestored: 1, priceFeedProposals: 1 });
    const row = await db().priceFeed.findUniqueOrThrow({ where: { chainId_asset: { chainId: ANVIL_CHAIN_ID, asset: lower(asset0) } } });
    expect(row.feed).toBe(lower(LINK_FEED));
    // Everything of the chain before the cancelled blocks is as it was, prices included.
    const after = await dumpChainState(db(), ANVIL_CHAIN_ID);
    expect(after.PriceFeed).toEqual(before.PriceFeed);
    expect(after.PricePoint?.length).toBeGreaterThanOrEqual(before.PricePoint?.length ?? 0);

    const afterRollback = await dumpChainState(db(), ANVIL_CHAIN_ID);
    await resetDatabase(db());
    await backfill(deps(), fixed);
    expect(await dumpChainState(db(), ANVIL_CHAIN_ID)).toEqual(afterRollback);
  });
});
