// Routes of the histories (api.md §7, table "Index"; roadmap step 6).
import { z } from "zod";
import { checkRange, eventCursorKey, eventKeyOf, isoQueryTime, timeRangeQuery } from "../http/events.js";
import { listRoute, resourceRoute } from "../http/route.js";
import { addressIn } from "../http/schemas.js";
import { FeeCollection, NavPoint, PricePoint, Rebalance, Trade } from "../schemas/history.js";
import { getIndexFeeCollections, getIndexRebalances, getIndexTrades, getNavSeries, getPriceSeries, MAX_SERIES_POINTS, SERIES_INTERVALS } from "../services/history.js";

const indexParam = { index: addressIn.meta({ description: "Address of the Index" }) };
const seriesQuery = {
  from: isoQueryTime.meta({ description: "Start of the series, included (ISO 8601)" }),
  to: isoQueryTime.meta({ description: "End of the series, excluded (ISO 8601); at most one year after `from`" }),
  interval: z.enum(SERIES_INTERVALS).optional().meta({ description: `Last point of each interval; without it every point. At most ${MAX_SERIES_POINTS} points (400 TOO_MANY_POINTS)` }),
};

export const getIndexNavHistoryRoute = resourceRoute({
  operationId: "getIndexNavHistory",
  summary: "NAV and share price of an Index over time, oldest first",
  method: "get",
  path: "/indexes/:index/nav",
  scope: "chain",
  access: "public",
  params: indexParam,
  query: seriesQuery,
  response: z.array(NavPoint),
  handler: ({ params, query }, ctx) => {
    checkRange(query.from, query.to, true);
    return getNavSeries(ctx.prisma, ctx.chainId, params.index, query.from, query.to, query.interval);
  },
});

export const getAssetPriceHistoryRoute = resourceRoute({
  operationId: "getAssetPriceHistory",
  summary: "Chainlink rounds of an asset's price, oldest first, across feed replacements",
  method: "get",
  path: "/assets/:asset/prices",
  scope: "chain",
  access: "public",
  params: { asset: addressIn.meta({ description: "Address of the asset (token)" }) },
  query: seriesQuery,
  response: z.array(PricePoint),
  handler: ({ params, query }, ctx) => {
    checkRange(query.from, query.to, true);
    return getPriceSeries(ctx.prisma, ctx.chainId, params.asset, query.from, query.to, query.interval);
  },
});

export const getIndexTradesRoute = listRoute({
  operationId: "getIndexTrades",
  summary: "Seed, buys and sales of an Index, newest first",
  method: "get",
  path: "/indexes/:index/trades",
  scope: "chain",
  access: "public",
  params: indexParam,
  query: { kind: z.enum(["SEED", "MINT", "REDEEM"]).optional(), ...timeRangeQuery },
  item: Trade,
  cursorKey: eventCursorKey,
  keyOf: eventKeyOf,
  handler: ({ params, query }, page, ctx) => {
    checkRange(query.from, query.to, false);
    return getIndexTrades(ctx.prisma, ctx.chainId, params.index, query, page.take, page.after);
  },
});

export const getIndexRebalancesRoute = listRoute({
  operationId: "getIndexRebalances",
  summary: "Rebalances of an Index (direct and after a weight update: done, skipped, failed), newest first",
  method: "get",
  path: "/indexes/:index/rebalances",
  scope: "chain",
  access: "public",
  params: indexParam,
  query: { outcome: z.enum(["SUCCESS", "FAILED", "SKIPPED"]).optional(), ...timeRangeQuery },
  item: Rebalance,
  cursorKey: eventCursorKey,
  keyOf: eventKeyOf,
  handler: ({ params, query }, page, ctx) => {
    checkRange(query.from, query.to, false);
    return getIndexRebalances(ctx.prisma, ctx.chainId, params.index, query, page.take, page.after);
  },
});

export const getIndexFeesHistoryRoute = listRoute({
  operationId: "getIndexFeesHistory",
  summary: "Fee collections of an Index, newest first (the fee of each trade is in the trades)",
  method: "get",
  path: "/indexes/:index/fees",
  scope: "chain",
  access: "public",
  params: indexParam,
  query: timeRangeQuery,
  item: FeeCollection,
  cursorKey: eventCursorKey,
  keyOf: eventKeyOf,
  handler: ({ params, query }, page, ctx) => {
    checkRange(query.from, query.to, false);
    return getIndexFeeCollections(ctx.prisma, ctx.chainId, params.index, query, page.take, page.after);
  },
});
