// Routes of an address (api.md §7, table "Utente").
import { z } from "zod";
import { checkRange, eventCursorKey, eventKeyOf, timeRangeQuery } from "../http/events.js";
import { listRoute, resourceRoute } from "../http/route.js";
import { addressIn } from "../http/schemas.js";
import { Trade } from "../schemas/history.js";
import { ShareTransfer, UserAllowance, UserBalance, UserPositions } from "../schemas/positions.js";
import { groupVisibleTo } from "../services/access.js";
import { getPersonalPositions, getPublicPositions } from "../services/positions.js";
import { getUserAllowances, getUserBalances, getUserTrades, getUserTransfers } from "../services/users.js";

const addressParam = { address: addressIn.meta({ description: "The user's address" }) };

/**
 * getUserPositions: public chain data of every position of the address, and `personal` (cost and PnL of its wallet
 * group) only for a session of that group. A session outside the group gets the public answer, which does not tell
 * whether the address has links.
 */
export const getUserPositionsRoute = resourceRoute({
  operationId: "getUserPositions",
  summary: "Positions of an address on every Index, with the value at the latest price in the DB",
  method: "get",
  path: "/users/:address/positions",
  scope: "chain",
  access: "public",
  personal: true,
  params: addressParam,
  response: UserPositions,
  handler: async ({ params }, ctx) => {
    const group = await groupVisibleTo(ctx.prisma, ctx.session, params.address);
    return {
      address: params.address,
      positions: await getPublicPositions(ctx.prisma, ctx.chainId, params.address),
      personal: group === null ? null : await getPersonalPositions(ctx.prisma, ctx.chainId, group),
    };
  },
});

export const getUserBalancesRoute = resourceRoute({
  operationId: "getUserBalances",
  summary: "Shares held by an address on every Index (open positions only)",
  method: "get",
  path: "/users/:address/balances",
  scope: "chain",
  access: "public",
  params: addressParam,
  response: z.array(UserBalance),
  handler: ({ params }, ctx) => getUserBalances(ctx.prisma, ctx.chainId, params.address),
});

export const getUserTradesRoute = listRoute({
  operationId: "getUserTrades",
  summary: "Buys and sales of an address, on every Index or on one, newest first",
  method: "get",
  path: "/users/:address/trades",
  scope: "chain",
  access: "public",
  params: addressParam,
  query: { index: addressIn.optional().meta({ description: "Only this Index" }), kind: z.enum(["SEED", "MINT", "REDEEM"]).optional(), ...timeRangeQuery },
  item: Trade,
  cursorKey: eventCursorKey,
  keyOf: eventKeyOf,
  handler: ({ params, query }, page, ctx) => {
    checkRange(query.from, query.to, false);
    return getUserTrades(ctx.prisma, ctx.chainId, params.address, query, page.take, page.after);
  },
});

export const getUserTransfersRoute = listRoute({
  operationId: "getUserTransfers",
  summary: "Transfers of shares to and from an address, outside buys and sales, newest first",
  method: "get",
  path: "/users/:address/transfers",
  scope: "chain",
  access: "public",
  params: addressParam,
  query: {
    direction: z.enum(["in", "out", "all"]).optional().meta({ description: "in: received; out: sent; all (default): both. A self-transfer is in both" }),
    index: addressIn.optional().meta({ description: "Only this Index" }),
  },
  item: ShareTransfer,
  cursorKey: eventCursorKey,
  keyOf: eventKeyOf,
  handler: ({ params, query }, page, ctx) => getUserTransfers(ctx.prisma, ctx.chainId, params.address, query, page.take, page.after),
});

export const getUserAllowancesRoute = resourceRoute({
  operationId: "getUserAllowances",
  summary: "Allowances of an address's shares that are not zero, for the open-allowance warning",
  method: "get",
  path: "/users/:address/allowances",
  scope: "chain",
  access: "public",
  params: addressParam,
  response: z.array(UserAllowance),
  handler: ({ params }, ctx) => getUserAllowances(ctx.prisma, ctx.chainId, params.address),
});
