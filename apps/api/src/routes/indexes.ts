// Routes of the Indexes (api.md §7, table "Index"; roadmap step 5). Public chain data, read from the DB.
import { z } from "zod";
import { checkRange, eventCursorKey, eventKeyOf, isoQueryTime } from "../http/events.js";
import { listRoute, resourceRoute } from "../http/route.js";
import { addressIn, integerString, queryList } from "../http/schemas.js";
import { IndexComposition, IndexDetail, IndexHolder, IndexStats, IndexSummary, WeightProposal } from "../schemas/indexes.js";
import { getChainNow } from "../services/chainTime.js";
import {
  getIndexComposition,
  getIndexDetail,
  getIndexHolders,
  getIndexStats,
  getIndexWeightProposals,
  getPendingWeightProposal,
  listIndexes,
  requireIndex,
} from "../services/indexes.js";

const indexParam = { index: addressIn.meta({ description: "Address of the Index" }) };
/** Default period of getIndexStats: the last 30 days of chain time. */
const DEFAULT_STATS_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;
const proposalStatus = z.enum(["PENDING", "EXECUTED", "CANCELLED", "EXPIRED"]);

export const listIndexesRoute = resourceRoute({
  operationId: "listIndexes",
  summary: "Every Index of the chain, by creation, with weights, fees, TVL and share price",
  method: "get",
  path: "/indexes",
  scope: "chain",
  access: "public",
  query: {
    asset: queryList(addressIn).meta({ description: "Only Indexes holding one of these assets (repeat the parameter)" }),
    status: z.enum(["CREATED", "INITIALIZED"]).optional().meta({ description: "CREATED: not initialized yet" }),
  },
  response: z.array(IndexSummary),
  handler: ({ query }, ctx) => listIndexes(ctx.prisma, ctx.chainId, query),
});

export const getIndexRoute = resourceRoute({
  operationId: "getIndex",
  summary: "One Index: assets, weights, fees, reserves, supply, open weight proposal",
  method: "get",
  path: "/indexes/:index",
  scope: "chain",
  access: "public",
  params: indexParam,
  response: IndexDetail,
  handler: ({ params }, ctx) => getIndexDetail(ctx.prisma, ctx.chainId, params.index),
});

export const getIndexCompositionRoute = resourceRoute({
  operationId: "getIndexComposition",
  summary: "Reserves and effective weights (by value) against the target weights",
  method: "get",
  path: "/indexes/:index/composition",
  scope: "chain",
  access: "public",
  params: indexParam,
  response: IndexComposition,
  handler: ({ params }, ctx) => getIndexComposition(ctx.prisma, ctx.chainId, params.index),
});

export const getIndexStatsRoute = resourceRoute({
  operationId: "getIndexStats",
  summary: "TVL, holders, volume and fees of an Index over a period (default: the last 30 days)",
  method: "get",
  path: "/indexes/:index/stats",
  scope: "chain",
  access: "public",
  params: indexParam,
  query: {
    from: isoQueryTime.optional().meta({ description: "Start of the period (default: 30 days before `to`)" }),
    to: isoQueryTime.optional().meta({ description: "End of the period, excluded (default: 1 ms after the time of the last indexed block, so that its trades count)" }),
  },
  response: IndexStats,
  handler: async ({ params, query }, ctx) => {
    // `to` is excluded: the default ends just after the last indexed block, or its own trades (at exactly that time)
    // would stay out until another block arrives. Block times are whole seconds, so 1 ms never reaches the next block.
    const to = query.to ?? new Date((await getChainNow(ctx.prisma, ctx.chainId)).getTime() + 1);
    const from = query.from ?? new Date(to.getTime() - DEFAULT_STATS_PERIOD_MS);
    checkRange(from, to, true);
    return getIndexStats(ctx.prisma, ctx.chainId, params.index, from, to);
  },
});

export const getIndexHoldersRoute = listRoute({
  operationId: "getIndexHolders",
  summary: "Holders of an Index by balance, largest first",
  method: "get",
  path: "/indexes/:index/holders",
  scope: "chain",
  access: "public",
  params: indexParam,
  item: IndexHolder,
  cursorKey: z.object({ b: z.string().regex(/^\d+$/), u: z.string().regex(/^0x[0-9a-f]{40}$/) }).transform((key) => ({ balance: key.b, user: key.u })),
  keyOf: (row) => ({ b: integerString(row.balance), u: row.address }),
  handler: ({ params }, page, ctx) => getIndexHolders(ctx.prisma, ctx.chainId, params.index, page.take, page.after),
});

export const getPendingWeightProposalRoute = resourceRoute({
  operationId: "getPendingWeightProposal",
  summary: "The open weight proposal of an Index (PENDING or EXPIRED), or null",
  method: "get",
  path: "/indexes/:index/weight-proposals/pending",
  scope: "chain",
  access: "public",
  params: indexParam,
  response: WeightProposal.nullable(),
  handler: async ({ params }, ctx) => {
    await requireIndex(ctx.prisma, ctx.chainId, params.index);
    return getPendingWeightProposal(ctx.prisma, ctx.chainId, params.index);
  },
});

export const getIndexWeightsHistoryRoute = listRoute({
  operationId: "getIndexWeightsHistory",
  summary: "Weight proposals of an Index: proposed, executed, cancelled (or replaced) and expired",
  method: "get",
  path: "/indexes/:index/weight-proposals",
  scope: "chain",
  access: "public",
  params: indexParam,
  query: { status: proposalStatus.optional() },
  item: WeightProposal,
  cursorKey: eventCursorKey,
  keyOf: eventKeyOf,
  handler: ({ params, query }, page, ctx) => getIndexWeightProposals(ctx.prisma, ctx.chainId, params.index, query.status, page.take, page.after),
});
