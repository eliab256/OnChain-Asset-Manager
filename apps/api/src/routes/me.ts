// Personal data of the session (api.md §7, tables "Utente" and "Sessione e wallet collegati"; roadmap step 11). Every
// route reads the group of the session's wallet on each request (services/access.ts): unlinking a wallet takes its
// data out of the answers at once. The builder answers 401 SESSION_REQUIRED without a session, and checks Origin on
// the write.
import { listRoute, resourceRoute } from "../http/route.js";
import { LinkedWallets, PendingTransferCost } from "../schemas/me.js";
import { MarkNotificationsReadBody, MarkNotificationsReadResult, NotificationGroup } from "../schemas/notifications.js";
import { z } from "zod";
import { sessionGroup } from "../services/access.js";
import { getLinkedWallets, getPendingTransferCosts } from "../services/me.js";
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
