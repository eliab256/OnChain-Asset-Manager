// Routes of the keeper and operations section of the admin page (api.md §7, table "Keeper e operativo"; roadmap step 9).
import { z } from "zod";
import { eventCursorKey, eventKeyOf } from "../http/events.js";
import { listRoute, resourceRoute } from "../http/route.js";
import { addressIn } from "../http/schemas.js";
import { CollectableFees, ExecutableWeightUpdate, FailedAction, IndexerStatus, KeeperAttempt, RebalanceCandidate, StalePriceFeed } from "../schemas/keeper.js";
import { getCollectableFees, getExecutableWeightUpdates, getFailedActions, getIndexerStatus, getIndexesToRebalance, getKeeperAttempts, getStalePriceFeeds } from "../services/keeper.js";
import { INDEX_ACTIONS } from "./governance.js";

export const getIndexesToRebalanceRoute = resourceRoute({
  operationId: "getIndexesToRebalance",
  summary: "Initialized Indexes whose effective weight is beyond the rebalance threshold (3%)",
  method: "get",
  path: "/keeper/rebalance-candidates",
  scope: "chain",
  access: "public",
  response: z.array(RebalanceCandidate),
  handler: (_input, ctx) => getIndexesToRebalance(ctx.prisma, ctx.chainId),
});

export const getExecutableWeightUpdatesRoute = resourceRoute({
  operationId: "getExecutableWeightUpdates",
  summary: "Weight proposals executable now and not expired (time of the last indexed block)",
  method: "get",
  path: "/keeper/executable-weight-updates",
  scope: "chain",
  access: "public",
  response: z.array(ExecutableWeightUpdate),
  handler: (_input, ctx) => getExecutableWeightUpdates(ctx.prisma, ctx.chainId),
});

export const getCollectableFeesRoute = resourceRoute({
  operationId: "getCollectableFees",
  summary: "Indexes with fees accrued and not collected yet, largest first",
  method: "get",
  path: "/keeper/collectable-fees",
  scope: "chain",
  access: "public",
  response: z.array(CollectableFees),
  handler: (_input, ctx) => getCollectableFees(ctx.prisma, ctx.chainId),
});

export const getFailedActionsRoute = listRoute({
  operationId: "getFailedActions",
  summary: "Failed actions (rebalance, weight execution, fee collection, rebalance after a weight update) with the revert decoded, newest first",
  method: "get",
  path: "/keeper/failed-actions",
  scope: "chain",
  access: "public",
  query: { action: z.enum(INDEX_ACTIONS).optional(), index: addressIn.optional().meta({ description: "Only this Index" }) },
  item: FailedAction,
  cursorKey: eventCursorKey,
  keyOf: eventKeyOf,
  handler: ({ query }, page, ctx) => getFailedActions(ctx.prisma, ctx.chainId, query, page.take, page.after),
});

export const getStalePriceFeedsRoute = resourceRoute({
  operationId: "getStalePriceFeeds",
  summary: "Feeds older than their maxDelay at the last indexed block, with the Indexes they block",
  method: "get",
  path: "/keeper/stale-price-feeds",
  scope: "chain",
  access: "public",
  response: z.array(StalePriceFeed),
  handler: (_input, ctx) => getStalePriceFeeds(ctx.prisma, ctx.chainId),
});

export const getKeeperAttemptsRoute = listRoute({
  operationId: "getKeeperAttempts",
  summary: "Attempts of the keeper by job, with the result per Index of batch calls, newest first",
  method: "get",
  path: "/keeper/attempts",
  scope: "chain",
  access: "public",
  query: { job: z.enum(["REBALANCE", "EXECUTE_WEIGHTS", "COLLECT_FEES"]).optional(), status: z.enum(["PENDING", "SUCCESS", "PARTIAL", "FAILED"]).optional() },
  item: KeeperAttempt,
  cursorKey: z.object({ t: z.iso.datetime(), id: z.string().regex(/^\d+$/) }).transform((key) => ({ createdAt: new Date(key.t), id: BigInt(key.id) })),
  // The id is in the rows the service returns but not in the answer (api.md §7: DB ids never leave the API); here it is
  // stable, because a reorg never touches the keeper's off-chain rows, so it can break the ties of createdAt.
  keyOf: (row: Awaited<ReturnType<typeof getKeeperAttempts>>[number]) => ({ t: row.createdAt.toISOString(), id: row.id.toString() }),
  handler: ({ query }, page, ctx) => getKeeperAttempts(ctx.prisma, ctx.chainId, query, page.take, page.after),
});

export const getIndexerStatusRoute = resourceRoute({
  operationId: "getIndexerStatus",
  summary: "Last indexed block, distance from the head, speed and recent errors of the indexer, from the DB only",
  method: "get",
  path: "/indexer/status",
  scope: "chain",
  access: "public",
  response: IndexerStatus,
  handler: (_input, ctx) => getIndexerStatus(ctx.prisma, ctx.chainId),
});
