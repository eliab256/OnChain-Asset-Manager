// Index routes and histories on rows written through Prisma (roadmap steps 5 and 6): valuation with the SDK, holders
// and their cursor, stats over a period, series with and without an interval, limits and 404s.
import { describe, expect, it } from "vitest";
import { allPages, useApp } from "./helpers/app.js";
import { useTestDatabase } from "./helpers/db.js";
import { numberPaths } from "./helpers/json.js";
import { address, at, CHAIN, createIndex, createSnapshot, createTokens, createTrade, setHead, txHash } from "./helpers/rows.js";

const INDEX = address(0x1001);
const OTHER_INDEX = address(0x1002);
const E18 = 10n ** 18n;
const base = `/v1/${CHAIN}/indexes/${INDEX}`;

describe("Index routes", () => {
  const db = useTestDatabase();
  const { get } = useApp(db);

  it("lists the Indexes with TVL from the latest snapshot, filtered by asset and state", async () => {
    await createTokens(db());
    await createIndex(db(), { address: INDEX, initialized: true, createdBlock: 2n });
    await createIndex(db(), { address: OTHER_INDEX, asset1: address(0xa9), createdBlock: 3n });
    await createSnapshot(db(), INDEX, 5n, at(5), { navUsd: (123n * E18).toString(), sharePriceUsd: E18.toString() });

    const all = await get<{ data: { address: string; tvlUsd: string | null; asset0: { symbol: string | null } }[] }>(`/v1/${CHAIN}/indexes`);
    expect(all.data.map((i) => i.address)).toEqual([INDEX, OTHER_INDEX]);
    expect(all.data[0]).toMatchObject({ tvlUsd: (123n * E18).toString(), asset0: { symbol: "WETH" } });
    expect(all.data[1]?.tvlUsd).toBeNull();
    expect(numberPaths(all).filter((p) => !/weight|feePercentage|holderCount|decimals|chainId/i.test(p))).toEqual([]);

    expect((await get<{ data: unknown[] }>(`/v1/${CHAIN}/indexes?status=INITIALIZED`)).data).toHaveLength(1);
    expect((await get<{ data: unknown[] }>(`/v1/${CHAIN}/indexes?asset=${address(0xa9)}`)).data).toHaveLength(1);
    expect((await get<{ data: unknown[] }>(`/v1/${CHAIN}/indexes?asset=${address(0xa0)}&asset=${address(0xa9)}`)).data).toHaveLength(2);
  });

  it("answers 404 INDEX_NOT_FOUND for an unknown Index on every Index route", async () => {
    for (const path of ["", "/composition", "/stats", "/holders", "/weight-proposals", "/weight-proposals/pending", "/trades", "/rebalances", "/fees"]) {
      expect((await get<{ code: string }>(`${base}${path}`, 404)).code).toBe("INDEX_NOT_FOUND");
    }
    expect((await get<{ code: string }>(`${base}/nav?from=2026-01-01T00:00:00Z&to=2026-02-01T00:00:00Z`, 404)).code).toBe("INDEX_NOT_FOUND");
  });

  it("values the composition with the SDK: reserves × prices of the latest snapshot, effective weights in 1e6", async () => {
    await createTokens(db(), 18, 8);
    // 1 WETH at 2,000 USD and 0.05 WBTC at 60,000 USD (3,000 USD): 40% / 60%, against a 50/50 target.
    await createIndex(db(), { address: INDEX, initialized: true, reserve0: E18.toString(), reserve1: (5n * 10n ** 6n).toString() });
    await createSnapshot(db(), INDEX, 5n, at(5));

    const { data } = await get<{ data: { valuation: Record<string, unknown> } }>(`${base}/composition`);

    expect(data.valuation).toMatchObject({
      usdValue0: (2000n * E18).toString(),
      usdValue1: (3000n * E18).toString(),
      totalUsdValue: (5000n * E18).toString(),
      effectiveWeight0: 400_000,
      effectiveWeight1: 600_000,
      needsRebalance: true,
      pricedAtBlock: "5",
    });
  });

  it("has no valuation without a snapshot, and needsRebalance null before initialization", async () => {
    await createTokens(db());
    await createIndex(db(), { address: INDEX, reserve0: "1", reserve1: "1" });
    expect((await get<{ data: { valuation: unknown } }>(`${base}/composition`)).data.valuation).toBeNull();

    await createSnapshot(db(), INDEX, 5n, at(5));
    expect((await get<{ data: { valuation: { needsRebalance: unknown } } }>(`${base}/composition`)).data.valuation.needsRebalance).toBeNull();
  });

  it("walks the holders by balance with the cursor, ties broken by address, empty positions left out", async () => {
    await createIndex(db(), { address: INDEX });
    const balances = [5n, 9n, 9n, 1n, 0n, 7n];
    for (const [i, balance] of balances.entries()) {
      await db().position.create({ data: { chainId: CHAIN, indexAddress: INDEX, user: address(0x2000 + i), balance: balance.toString(), updatedBlock: 1n } });
    }

    const holders = await allPages<{ address: string; balance: string }>((p) => get(p), `${base}/holders`, 2);

    expect(holders.map((h) => `${h.balance}:${h.address.slice(-4)}`)).toEqual(["9:2001", "9:2002", "7:2005", "5:2000", "1:2003"]);
  });

  it("walks the weight proposals newest first and filters them by status", async () => {
    await createIndex(db(), { address: INDEX });
    const proposal = (block: bigint, status: "PENDING" | "EXECUTED" | "CANCELLED" | "EXPIRED") =>
      db().weightProposal.create({
        data: { chainId: CHAIN, indexAddress: INDEX, oldWeight0: 500_000, oldWeight1: 500_000, newWeight0: 600_000, newWeight1: 400_000, executableAt: at(10), expiresAt: at(20), status, txHash: txHash(), logIndex: 0, blockNumber: block, timestamp: at(Number(block)) },
      });
    await proposal(1n, "EXECUTED");
    await proposal(2n, "CANCELLED");
    await proposal(3n, "EXECUTED");
    await proposal(4n, "PENDING");
    // Another Index: never in this list.
    await createIndex(db(), { address: address(0x9999) });
    await db().weightProposal.create({
      data: { chainId: CHAIN, indexAddress: address(0x9999), oldWeight0: 1, oldWeight1: 1, newWeight0: 1, newWeight1: 1, executableAt: at(10), expiresAt: at(20), status: "EXECUTED", txHash: txHash(), logIndex: 0, blockNumber: 5n, timestamp: at(5) },
    });

    const all = await allPages<{ blockNumber: string; status: string }>((p) => get(p), `${base}/weight-proposals`, 1);
    const executed = await allPages<{ blockNumber: string }>((p) => get(p), `${base}/weight-proposals?status=EXECUTED`, 1);

    expect(all.map((w) => `${w.blockNumber}:${w.status}`)).toEqual(["4:PENDING", "3:EXECUTED", "2:CANCELLED", "1:EXECUTED"]);
    expect(executed.map((w) => w.blockNumber)).toEqual(["3", "1"]);
  });

  it("sums volume and fees over the period only, and refuses more than a year", async () => {
    await createIndex(db(), { address: INDEX, accruedFees: "7" });
    await setHead(db(), 100n, 10_000_000);
    await createTrade(db(), INDEX, address(1), { blockNumber: 10n, timestamp: at(9_999_000) }, { usdcAmount: "100", feeAmount: "1" });
    await createTrade(db(), INDEX, address(1), { blockNumber: 11n, timestamp: at(9_999_500) }, { kind: "REDEEM", usdcAmount: "40", feeAmount: "2" });
    // In the head block itself: the default period includes it.
    await createTrade(db(), INDEX, address(1), { blockNumber: 100n, timestamp: at(10_000_000) }, { usdcAmount: "5", feeAmount: "0" });
    // Before the default period (30 days, 2,592,000 s, before the head): not counted.
    await createTrade(db(), INDEX, address(1), { blockNumber: 1n, timestamp: at(1) }, { usdcAmount: "1000", feeAmount: "10" });
    await db().feeCollection.create({ data: { chainId: CHAIN, indexAddress: INDEX, feeCollector: address(9), amount: "13", txHash: `0x${"01".repeat(32)}`, logIndex: 0, blockNumber: 12n, timestamp: at(9_999_600) } });
    // A collection before the period: out of feesCollectedUsdc, like the old trade.
    await db().feeCollection.create({ data: { chainId: CHAIN, indexAddress: INDEX, feeCollector: address(9), amount: "500", txHash: `0x${"02".repeat(32)}`, logIndex: 0, blockNumber: 2n, timestamp: at(2) } });

    const { data } = await get<{ data: Record<string, unknown> }>(`${base}/stats`);

    expect(data).toMatchObject({ mintCount: 2, redeemCount: 1, mintVolumeUsdc: "105", redeemVolumeUsdc: "40", feesUsdc: "3", feesCollectedUsdc: "13", accruedFeesUsdc: "7", to: new Date(10_000_000_001).toISOString() });
    // An explicit `to` stays excluded: the head block's trade is out.
    const explicit = await get<{ data: { mintCount: number } }>(`${base}/stats?to=${at(10_000_000).toISOString()}`);
    expect(explicit.data.mintCount).toBe(1);
    expect((await get<{ code: string }>(`${base}/stats?from=2024-01-01T00:00:00Z&to=2026-01-01T00:00:00Z`, 400)).code).toBe("RANGE_TOO_LARGE");
  });
});

describe("series", () => {
  const db = useTestDatabase();
  const { get } = useApp(db);
  const hour = 3600;
  const range = `from=${at(0).toISOString()}&to=${at(10 * hour).toISOString()}`;

  it("gives every point without an interval and the last point of each hour with interval=1h", async () => {
    await createIndex(db(), { address: INDEX });
    // Two points in the first hour, one in the third.
    await createSnapshot(db(), INDEX, 1n, at(60), { navUsd: "100" });
    await createSnapshot(db(), INDEX, 2n, at(1800), { navUsd: "110" });
    await createSnapshot(db(), INDEX, 3n, at(2 * hour + 10), { navUsd: "120" });

    const every = await get<{ data: { navUsd: string }[] }>(`${base}/nav?${range}`);
    expect(every.data.map((p) => p.navUsd)).toEqual(["100", "110", "120"]);

    // The SQL path returns Prisma Decimals: the schema must still write them as strings.
    const hourly = await get<{ data: { navUsd: string; blockNumber: string }[] }>(`${base}/nav?${range}&interval=1h`);
    expect(hourly.data.map((p) => `${p.blockNumber}:${p.navUsd}`)).toEqual(["2:110", "3:120"]);
    expect(numberPaths(hourly)).toEqual(["meta.chainId"]);
  });

  it("refuses more than 1,000 points, a reversed range, a missing bound and an unknown interval", async () => {
    await createIndex(db(), { address: INDEX });
    await db().navSnapshot.createMany({
      data: Array.from({ length: 1001 }, (_, i) => ({
        chainId: CHAIN, indexAddress: INDEX, blockNumber: BigInt(i + 1), timestamp: at(i + 1), trigger: "PRICE" as const,
        reserve0: "1", reserve1: "1", totalSupply: "1", price0Usd: "1", price1Usd: "1", navUsd: "1", sharePriceUsd: "1",
      })),
    });

    expect((await get<{ code: string }>(`${base}/nav?${range}`, 400)).code).toBe("TOO_MANY_POINTS");
    expect((await get<{ data: unknown[] }>(`${base}/nav?${range}&interval=1h`)).data).toHaveLength(1);
    expect((await get<{ code: string }>(`${base}/nav?from=${at(10).toISOString()}&to=${at(5).toISOString()}`, 400)).code).toBe("VALIDATION_FAILED");
    expect((await get<{ code: string }>(`${base}/nav?from=${at(10).toISOString()}`, 400)).code).toBe("VALIDATION_FAILED");
    expect((await get<{ code: string }>(`${base}/nav?${range}&interval=5m`, 400)).code).toBe("VALIDATION_FAILED");
  });

  it("reads the price series by asset across a feed replacement, with decimals only for the current feed", async () => {
    const asset = address(0xa0);
    await db().priceFeed.create({ data: { chainId: CHAIN, asset, feed: address(0xf2), maxDelay: 3600, decimals: 8, registeredBlock: 1n, updatedBlock: 2n } });
    await db().pricePoint.createMany({
      data: [
        { chainId: CHAIN, asset, feed: address(0xf1), roundId: "1", answer: "200000000000", updatedAt: at(100), blockNumber: 1n, timestamp: at(100) },
        { chainId: CHAIN, asset, feed: address(0xf2), roundId: "7", answer: "210000000000", updatedAt: at(200), blockNumber: 2n, timestamp: at(200) },
      ],
    });

    const { data } = await get<{ data: { feed: string; decimals: number | null; priceUsd: string | null }[] }>(`/v1/${CHAIN}/assets/${asset}/prices?${range}`);

    expect(data.map((p) => p.feed)).toEqual([address(0xf1), address(0xf2)]);
    expect(data[0]).toMatchObject({ decimals: null, priceUsd: null });
    expect(data[1]).toMatchObject({ decimals: 8, priceUsd: (2100n * E18).toString() });
    expect((await get<{ code: string }>(`/v1/${CHAIN}/assets/${address(0xbb)}/prices?${range}`, 404)).code).toBe("ASSET_NOT_FOUND");
  });
});
