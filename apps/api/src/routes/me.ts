// Personal data of the session (api.md §7, tables "Utente" and "Sessione e wallet collegati"; roadmap steps 11 and 12,
// api.md §9 and §10). Every
// route reads the group of the session's wallet on each request (services/access.ts): unlinking a wallet takes its
// data out of the answers at once. The builder answers 401 SESSION_REQUIRED without a session, and checks Origin on
// the write.
import { listRoute, resourceRoute } from "../http/route.js";
import { addressIn } from "../http/schemas.js";
import { DeclaredTransferCost, DeclareTransferCostBody, LinkedWallets, LinkWalletsBody, PendingTransferCost } from "../schemas/me.js";
import { MarkNotificationsReadBody, MarkNotificationsReadResult, NotificationGroup } from "../schemas/notifications.js";
import { z } from "zod";
import { sessionGroup } from "../services/access.js";
import { getLinkedWallets, getPendingTransferCosts } from "../services/me.js";
import { declareTransferCost } from "../services/transferCosts.js";
import { linkWallets, unlinkWallet } from "../services/walletLinks.js";
import { getNotificationGroups, markNotificationsRead, notificationCursorKey, notificationKeyOf } from "../services/notifications.js";
import { requireSession } from "../http/session.js";

export const getUserNotificationsRoute = listRoute({
  operationId: "getUserNotifications",
  summary: "Notifications of the session's wallet group, one row per (type, dedupKey), newest first",
  method: "get",
  path: "/me/notifications",
  scope: "chain",
  access: "session",
  query: {
    unread: z
      .enum(["true", "false"])
      .optional()
      .transform((value) => value === "true")
      .meta({ description: "true: only groups with at least one unread row" }),
  },
  item: NotificationGroup,
  cursorKey: notificationCursorKey,
  keyOf: notificationKeyOf,
  handler: async ({ query }, page, ctx) => {
    const wallets = await sessionGroup(ctx.prisma, requireSession(ctx.session));
    return getNotificationGroups(ctx.prisma, ctx.chainId, wallets, query.unread, page.take, page.after);
  },
});

export const markNotificationsReadRoute = resourceRoute({
  operationId: "markNotificationsRead",
  summary: "Marks (type, dedupKey) pairs as read for every wallet of the session's group",
  method: "post",
  path: "/me/notifications/read",
  scope: "chain",
  access: "session",
  body: MarkNotificationsReadBody,
  response: MarkNotificationsReadResult,
  handler: async ({ body }, ctx) => {
    const wallets = await sessionGroup(ctx.prisma, requireSession(ctx.session));
    return { updated: await markNotificationsRead(ctx.prisma, ctx.chainId, wallets, body.items, ctx.now) };
  },
});

export const getPendingTransferCostsRoute = resourceRoute({
  operationId: "getPendingTransferCosts",
  summary: "Transfers received by the session's group from other people that still have no declared price, newest first",
  method: "get",
  path: "/me/transfer-costs/pending",
  scope: "chain",
  access: "session",
  response: z.array(PendingTransferCost),
  handler: async (_input, ctx) => {
    const wallets = await sessionGroup(ctx.prisma, requireSession(ctx.session));
    return getPendingTransferCosts(ctx.prisma, ctx.chainId, wallets);
  },
});

export const getLinkedWalletsRoute = resourceRoute({
  operationId: "getLinkedWallets",
  summary: "The wallets of the session's group (the session's wallet alone without links)",
  method: "get",
  path: "/me/wallets",
  scope: "global",
  access: "session",
  response: LinkedWallets,
  handler: (_input, ctx) => getLinkedWallets(ctx.prisma, requireSession(ctx.session).address),
});

export const declareTransferCostRoute = resourceRoute({
  operationId: "declareTransferCost",
  summary: "Declares the purchase price of shares received from another person; a new declaration replaces the old one",
  method: "post",
  path: "/me/transfer-costs",
  scope: "chain",
  access: "session",
  rateLimit: "costWrite",
  body: DeclareTransferCostBody,
  response: DeclaredTransferCost,
  handler: ({ body }, ctx) => declareTransferCost(ctx.prisma, ctx.chainId, requireSession(ctx.session).address, body, ctx.now),
});

export const linkWalletsRoute = resourceRoute({
  operationId: "linkWallets",
  summary: "Links two wallets of the same person with an EIP-712 LinkWallets signature of each; groups already formed merge",
  method: "post",
  path: "/wallet-links",
  scope: "global",
  // The two signatures prove both wallets: no session, no cookie, so no Origin check (a forged request needs the keys).
  access: "signature",
  rateLimit: "costWrite",
  body: LinkWalletsBody,
  response: LinkedWallets,
  handler: ({ body }, ctx) => {
    const [first, second] = body.wallets;
    if (first === undefined || second === undefined) throw new Error("linkWallets: the schema lets through fewer than two wallets");
    return linkWallets(ctx.prisma, [first, second], body.deadline, ctx.now);
  },
});

export const unlinkWalletRoute = resourceRoute({
  operationId: "unlinkWallet",
  summary: "Takes a wallet out of the session's group (the session's own or another of the group); answers the group after",
  method: "delete",
  path: "/me/wallets/:address",
  scope: "global",
  access: "session",
  rateLimit: "costWrite",
  params: { address: addressIn },
  response: LinkedWallets,
  handler: ({ params }, ctx) => unlinkWallet(ctx.prisma, requireSession(ctx.session).address, params.address),
});
