// Building blocks of the event lists (api.md §7, "Ordinamento"): every list of chain events is sorted by
// (timestamp, blockNumber, logIndex), newest first. The order is the chain's and survives reorg rollbacks and replays,
// unlike the autoincrement ids. The timestamp leads because the indexes of the event tables are (chainId, subject,
// timestamp); block and logIndex make the order total inside a block.
import { z } from "zod";
import type { CursorKey } from "./cursor.js";
import { ApiError } from "./problem.js";
import { blockNumberString, isoDate, txHashOut } from "./schemas.js";

/** Sort key of an event row, typed. */
export type EventKey = { timestamp: Date; blockNumber: bigint; logIndex: number };

/** The sort key in the cursor: ISO time, block as a string, logIndex as a number. */
export const eventCursorKey = z
  .object({ t: z.iso.datetime(), b: z.string().regex(/^\d+$/), l: z.number().int().min(0) })
  .transform((key): EventKey => ({ timestamp: new Date(key.t), blockNumber: BigInt(key.b), logIndex: key.l }));

/** JSON form of the sort key of a row. */
export function eventKeyOf(row: EventKey): CursorKey {
  return { t: row.timestamp.toISOString(), b: row.blockNumber.toString(), l: row.logIndex };
}

/** Prisma orderBy of every event list: newest first. */
export const EVENT_ORDER = [{ timestamp: "desc" }, { blockNumber: "desc" }, { logIndex: "desc" }] as const;

/**
 * Prisma condition "strictly after the cursor" for the descending order: an older timestamp, or the same timestamp and
 * an older block, or the same block and a lower logIndex. Prisma has no tuple comparison, hence the expansion.
 */
export function afterEvent(after: EventKey | undefined): object {
  if (after === undefined) return {};
  const { timestamp, blockNumber, logIndex } = after;
  return {
    OR: [
      { timestamp: { lt: timestamp } },
      { timestamp, blockNumber: { lt: blockNumber } },
      { timestamp, blockNumber, logIndex: { lt: logIndex } },
    ],
  };
}

/** Where an event happened: the fields every event row of an answer has. */
export const eventFields = {
  blockNumber: blockNumberString,
  txHash: txHashOut,
  logIndex: z.number().int().meta({ description: "Position of the log in its block" }),
  timestamp: isoDate,
};

/** ISO 8601 time in the query: `from` included, `to` excluded (api.md §7, "Filtri"). */
export const isoQueryTime = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value))
  .meta({ description: "ISO 8601 time, e.g. 2026-12-01T00:00:00Z" });

/** Optional `from` / `to` of an event list. */
export const timeRangeQuery = {
  from: isoQueryTime.optional().meta({ description: "Only events at or after this time (ISO 8601)" }),
  to: isoQueryTime.optional().meta({ description: "Only events before this time (ISO 8601)" }),
};

/** Longest range of a series or an aggregate (api.md §7): one year and a day, for leap years. */
export const MAX_RANGE_MS = 366 * 24 * 60 * 60 * 1000;

/**
 * Checks a time range: `from` before `to`, and at most MAX_RANGE_MS when `bounded` (series and aggregates, which are
 * not paginated). A paginated list may have an open range: the page size bounds its cost.
 */
export function checkRange(from: Date | undefined, to: Date | undefined, bounded: boolean): void {
  if (from !== undefined && to !== undefined && from >= to) {
    throw new ApiError("VALIDATION_FAILED", "`from` must be before `to`", [{ location: "query", path: "from", message: "Must be before `to`" }]);
  }
  if (bounded && from !== undefined && to !== undefined && to.getTime() - from.getTime() > MAX_RANGE_MS) {
    throw new ApiError("RANGE_TOO_LARGE", "At most one year per request");
  }
}

/** Prisma condition of a time range on `timestamp`. */
export function timeWhere(from: Date | undefined, to: Date | undefined): object {
  if (from === undefined && to === undefined) return {};
  return { timestamp: { ...(from === undefined ? {} : { gte: from }), ...(to === undefined ? {} : { lt: to }) } };
}
