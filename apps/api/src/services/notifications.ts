// Notifications of a session (roadmap step 11; db.md, "Notifications"; api.md §7, "Ordering"). The indexer writes one
// row per recipient wallet; the API reads the rows of every wallet of the session's group and groups them by
// (type, dedupKey) in SQL, so a group is never split across two pages. SHARES_RECEIVED sent by a wallet of the same
// group are left out with the links of the moment: the indexer writes them without looking at WalletLink.
import { Prisma, type NotificationPayload, type NotificationType, type PrismaClient } from "@oam/db";
import { z } from "zod";
import type { CursorKey } from "../http/cursor.js";

/** Sort key of a group, newest first: its block (-1 without block, so last), the time of its latest row, type, dedupKey. */
export type NotificationKey = { block: bigint; createdAt: Date; type: string; dedupKey: string };

export const notificationCursorKey = z
  .object({ b: z.string().regex(/^-?\d+$/), c: z.iso.datetime(), t: z.string().min(1).max(64), d: z.string().min(1).max(200) })
  .transform((key): NotificationKey => ({ block: BigInt(key.b), createdAt: new Date(key.c), type: key.t, dedupKey: key.d }));

export type NotificationGroupRow = {
  type: NotificationType;
  dedupKey: string;
  index: string | null;
  /** The Json the indexer wrote (NotificationPayload of @oam/db); the response schema checks it on the way out. */
  payload: NotificationPayload;
  read: boolean;
  count: number;
  recipients: string[];
  blockNumber: bigint | null;
  txHash: string | null;
  createdAt: Date;
  /** Sort key, for the cursor only: blockNumber, or -1 without block. */
  sortBlock: bigint;
};

export function notificationKeyOf(row: NotificationGroupRow): CursorKey {
  return { b: row.sortBlock.toString(), c: row.createdAt.toISOString(), t: row.type, d: row.dedupKey };
}

type RawGroup = Omit<NotificationGroupRow, "index"> & { indexAddress: string | null };

/**
 * Groups of notifications of the wallets of a group, newest first.
 * @param wallets The session's group (sessionGroup), lowercase.
 * @param unread Only groups with at least one unread row.
 */
export async function getNotificationGroups(
  prisma: PrismaClient,
  chainId: number,
  wallets: string[],
  unread: boolean,
  take: number,
  after: NotificationKey | undefined,
): Promise<NotificationGroupRow[]> {
  const conditions = [Prisma.sql`TRUE`];
  if (unread) conditions.push(Prisma.sql`NOT g."read"`);
  // Row comparison: Postgres compares (a, b, c, d) < (w, x, y, z) left to right, which is the descending order below.
  if (after !== undefined) {
    conditions.push(Prisma.sql`(g."sortBlock", g."createdAt", g."type", g."dedupKey") < (${after.block}::bigint, ${after.createdAt}, ${after.type}::text, ${after.dedupKey}::text)`);
  }
  // The latest row of a group gives payload, index and tx: the rows of one (type, dedupKey) come from the same log, so
  // they differ only in the recipient (and the payload of MULTISIG_* in its confirmations count, hence the latest).
  const rows = await prisma.$queryRaw<RawGroup[]>`
    SELECT * FROM (
      SELECT
        n."type"::text AS "type",
        n."dedupKey",
        (array_agg(n."indexAddress" ORDER BY n."createdAt" DESC, n."id" DESC))[1] AS "indexAddress",
        (array_agg(n."payload" ORDER BY n."createdAt" DESC, n."id" DESC))[1] AS "payload",
        bool_and(n."read") AS "read",
        count(*)::int AS "count",
        array_agg(n."recipient" ORDER BY n."recipient") AS "recipients",
        max(n."blockNumber") AS "blockNumber",
        (array_agg(n."txHash" ORDER BY n."createdAt" DESC, n."id" DESC))[1] AS "txHash",
        max(n."createdAt") AS "createdAt",
        COALESCE(max(n."blockNumber"), -1) AS "sortBlock"
      FROM "Notification" n
      WHERE n."chainId" = ${chainId}
        AND n."recipient" = ANY(${wallets}::varchar[])
        AND NOT (n."type" = 'SHARES_RECEIVED' AND n."payload"->>'from' = ANY(${wallets}::varchar[]))
      GROUP BY n."type", n."dedupKey"
    ) g
    WHERE ${Prisma.join(conditions, " AND ")}
    ORDER BY g."sortBlock" DESC, g."createdAt" DESC, g."type" DESC, g."dedupKey" DESC
    LIMIT ${take}`;
  return rows.map(({ indexAddress, ...row }) => ({ ...row, index: indexAddress }));
}

/**
 * Marks as read every unread row of the group's wallets with one of the pairs, and sets readAt: readAt is what tells a
 * row read by a person from one closed by the indexer, which a rollback may reopen (db.md, "Notifications").
 * @returns The rows updated.
 */
export async function markNotificationsRead(
  prisma: PrismaClient,
  chainId: number,
  wallets: string[],
  items: readonly { type: NotificationType; dedupKey: string }[],
  now: Date,
): Promise<number> {
  const { count } = await prisma.notification.updateMany({
    where: { chainId, recipient: { in: wallets }, read: false, OR: items.map(({ type, dedupKey }) => ({ type, dedupKey })) },
    data: { read: true, readAt: now },
  });
  return count;
}
