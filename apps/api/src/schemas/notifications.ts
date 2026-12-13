// Schemas of the notifications (api.md §7, table "User"; db.md, "Notifications"; roadmap step 11). The payload is the
// Json written by the indexer, typed in @oam/db as NotificationPayload: here it gets one zod schema per type, so that
// the OpenAPI document describes every shape. The enum is the API's own (api.md §7, "Enums"); the checks at the bottom
// fail to compile when a NotificationType of Prisma has no schema here or a schema drifts from @oam/db's type.
import type { NotificationPayloadOf, NotificationType } from "@oam/db";
import { z } from "zod";
import { addressOut, blockNumberString, isoDate, txHashOut } from "../http/schemas.js";

export const NOTIFICATION_TYPES = [
  "TRADE_CONFIRMED",
  "SHARES_RECEIVED",
  "REBALANCE_EXECUTED",
  "REBALANCE_FAILED",
  "WEIGHTS_PROPOSED",
  "WEIGHTS_UPDATED",
  "WEIGHTS_CANCELLED",
  "PRICE_FEED_STALE",
  "PRICE_FEED_PROPOSED",
  "UPGRADE_SCHEDULED",
  "MULTISIG_TO_SIGN",
  "MULTISIG_READY",
] as const;

export const NotificationTypeSchema = z.enum(NOTIFICATION_TYPES).meta({ id: "NotificationType" });

const uint = (description: string) => z.string().regex(/^\d+$/).meta({ description });
const unixSeconds = (description: string) => z.number().int().meta({ description: `${description}, Unix seconds` });
const weight = z.number().int().meta({ description: "Weight, 1_000_000 = 100%" });

const multisigFields = {
  multisig: addressOut,
  txId: uint("MultiSig transaction id, uint256"),
  target: addressOut.meta({ description: "Target of the proposed call" }),
  confirmations: z.number().int().meta({ description: "Confirmations after the event" }),
  required: z.number().int().meta({ description: "Confirmations required" }),
};

const payloads = {
  TRADE_CONFIRMED: z.object({
    type: z.literal("TRADE_CONFIRMED"),
    kind: z.enum(["MINT", "REDEEM"]),
    shares: uint("Shares minted or burned, 18 decimals"),
    usdcAmount: uint("USDC 6 decimals: gross in for MINT, net out for REDEEM"),
    feeAmount: uint("USDC 6 decimals"),
  }),
  SHARES_RECEIVED: z.object({ type: z.literal("SHARES_RECEIVED"), from: addressOut, shares: uint("18 decimals") }),
  REBALANCE_EXECUTED: z.object({ type: z.literal("REBALANCE_EXECUTED"), origin: z.enum(["DIRECT", "WEIGHTS_UPDATE"]) }),
  REBALANCE_FAILED: z.object({
    type: z.literal("REBALANCE_FAILED"),
    origin: z.enum(["DIRECT", "WEIGHTS_UPDATE"]),
    error: z.string().nullable().meta({ description: "Name of the protocol's custom error, null when it is not one of them" }),
  }),
  WEIGHTS_PROPOSED: z.object({
    type: z.literal("WEIGHTS_PROPOSED"),
    oldWeight0: weight,
    oldWeight1: weight,
    newWeight0: weight,
    newWeight1: weight,
    executableAt: unixSeconds("From when the update can be executed"),
  }),
  WEIGHTS_UPDATED: z.object({ type: z.literal("WEIGHTS_UPDATED"), weight0: weight, weight1: weight }),
  WEIGHTS_CANCELLED: z.object({ type: z.literal("WEIGHTS_CANCELLED"), weight0: weight, weight1: weight }),
  PRICE_FEED_STALE: z.object({
    type: z.literal("PRICE_FEED_STALE"),
    asset: addressOut,
    feed: addressOut,
    lastUpdatedAt: unixSeconds("Last round of the feed"),
    maxDelay: z.number().int().meta({ description: "Seconds" }),
  }),
  PRICE_FEED_PROPOSED: z.object({
    type: z.literal("PRICE_FEED_PROPOSED"),
    asset: addressOut,
    oldFeed: addressOut.nullable(),
    newFeed: addressOut,
    maxDelay: z.number().int().meta({ description: "Seconds" }),
    executableAt: unixSeconds("From when the update can be executed"),
  }),
  UPGRADE_SCHEDULED: z.object({
    type: z.literal("UPGRADE_SCHEDULED"),
    proxy: addressOut,
    newImplementation: addressOut,
    operationId: z.string().regex(/^0x[0-9a-fA-F]{64}$/).meta({ description: "Timelock operation id, bytes32" }),
    readyAt: unixSeconds("From when the operation can be executed"),
  }),
  MULTISIG_TO_SIGN: z.object({ type: z.literal("MULTISIG_TO_SIGN"), ...multisigFields }),
  MULTISIG_READY: z.object({ type: z.literal("MULTISIG_READY"), ...multisigFields }),
} satisfies Record<NotificationType, z.ZodType>;

export const NotificationPayloadSchema = z
  .discriminatedUnion("type", [
    payloads.TRADE_CONFIRMED,
    payloads.SHARES_RECEIVED,
    payloads.REBALANCE_EXECUTED,
    payloads.REBALANCE_FAILED,
    payloads.WEIGHTS_PROPOSED,
    payloads.WEIGHTS_UPDATED,
    payloads.WEIGHTS_CANCELLED,
    payloads.PRICE_FEED_STALE,
    payloads.PRICE_FEED_PROPOSED,
    payloads.UPGRADE_SCHEDULED,
    payloads.MULTISIG_TO_SIGN,
    payloads.MULTISIG_READY,
  ])
  .meta({ id: "NotificationPayload", description: "The payload of the latest notification of the group; `type` repeats the type" });

/** One group of notifications with the same (type, dedupKey): the same event, seen by one or more wallets of the group. */
export const NotificationGroup = z
  .object({
    type: NotificationTypeSchema,
    dedupKey: z.string().meta({ description: "\"<txHash>:<logIndex>\" of the source log, \"stale:<feed>:<lastUpdatedAt>\" for PRICE_FEED_STALE. With type, the id of the notification" }),
    index: addressOut.nullable().meta({ description: "The Index concerned, null for the MultiSig and protocol-wide ones" }),
    payload: NotificationPayloadSchema,
    read: z.boolean().meta({ description: "Every row of the group is read" }),
    count: z.number().int().meta({ description: "Rows in the group: one per wallet of the group that received it" }),
    recipients: z.array(addressOut).meta({ description: "Wallets of the group that received it, sorted" }),
    blockNumber: blockNumberString.nullable().meta({ description: "Block of the source log (for PRICE_FEED_STALE, the block that first saw the feed stale)" }),
    txHash: txHashOut.nullable().meta({ description: "Transaction of the source log; null for PRICE_FEED_STALE" }),
    createdAt: isoDate.meta({ description: "When the indexer wrote the latest row of the group (not the block time)" }),
  })
  .meta({ id: "NotificationGroup" });

/** Most pairs of one markNotificationsRead: a page of the list is at most 200 groups, a click marks a few. */
export const MAX_MARK_READ = 100;

export const MarkNotificationsReadBody = {
  items: z
    .array(z.strictObject({ type: NotificationTypeSchema, dedupKey: z.string().min(1).max(200) }))
    .min(1)
    .max(MAX_MARK_READ)
    .meta({ description: `The (type, dedupKey) pairs to mark as read, at most ${MAX_MARK_READ}` }),
};

export const MarkNotificationsReadResult = z
  .object({ updated: z.number().int().meta({ description: "Rows marked as read now: every wallet of the group, unknown or already read pairs count 0" }) })
  .meta({ id: "MarkNotificationsReadResult" });

// Compile-time checks against @oam/db: every type has a schema (`satisfies` above, and the enum below), and the output
// of each schema is assignable to the payload the indexer writes.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const enumCoversPrisma: Same<(typeof NOTIFICATION_TYPES)[number], NotificationType> = true;
const payloadsMatchDb: { [T in NotificationType]: z.output<(typeof payloads)[T]> extends NotificationPayloadOf<T> ? true : false } = {
  TRADE_CONFIRMED: true,
  SHARES_RECEIVED: true,
  REBALANCE_EXECUTED: true,
  REBALANCE_FAILED: true,
  WEIGHTS_PROPOSED: true,
  WEIGHTS_UPDATED: true,
  WEIGHTS_CANCELLED: true,
  PRICE_FEED_STALE: true,
  PRICE_FEED_PROPOSED: true,
  UPGRADE_SCHEDULED: true,
  MULTISIG_TO_SIGN: true,
  MULTISIG_READY: true,
};
void enumCoversPrisma;
void payloadsMatchDb;
