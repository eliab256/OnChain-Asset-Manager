// Allowance: the last known allowance of each (Index, owner, spender), from Approval and from the rereads after a
// Transfer of the owner (db.md, "`Allowance` e `transferFrom`"; indexer.md §5, "Allowance"). Unlike the other event
// tables it holds a current value, not one row per log: an Approval has no row of its own to skip on a block
// processed again, so its handler runs only on a block written for the first time.
import { maxUint256 } from "viem";
import type { Db } from "./db.js";

/** type(uint256).max: an unlimited allowance, which transferFrom never lowers and the indexer never reads again. */
export const UNLIMITED_ALLOWANCE = maxUint256;

export type AllowanceKey = { chainId: number; indexAddress: string; owner: string; spender: string };

export type AllowanceInput = AllowanceKey & {
  /** Shares, 18 decimals. */
  value: bigint;
  /** Block and transaction of the event that set the value: an Approval, or the Transfer that caused the reread. */
  blockNumber: bigint;
  txHash: string;
};

const lower = (key: AllowanceKey): AllowanceKey => ({
  chainId: key.chainId,
  indexAddress: key.indexAddress.toLowerCase(),
  owner: key.owner.toLowerCase(),
  spender: key.spender.toLowerCase(),
});

/** The key as one string, for the maps of values read over RPC. */
export const allowanceId = (key: AllowanceKey): string => {
  const { indexAddress, owner, spender } = lower(key);
  return `${indexAddress}:${owner}:${spender}`;
};

/** Writes the allowance of (owner, spender) in an Index, creating the row at the first Approval. */
export async function setAllowance(db: Db, input: AllowanceInput): Promise<void> {
  const key = lower(input);
  const values = { value: input.value.toString(), updatedBlock: input.blockNumber, updatedTx: input.txHash.toLowerCase() };
  await db.allowance.upsert({ where: { chainId_indexAddress_owner_spender: key }, create: { ...key, ...values }, update: values });
}

/**
 * The spenders of `owner` in an Index whose allowance must be read again after a Transfer of the owner: every row but
 * the unlimited ones. Zero is read too: whether a row is at zero depends on earlier reads, while "not unlimited" depends
 * only on the last Approval, so a rollback can tell which Transfers caused a read without the RPC history.
 */
export async function rereadableSpenders(db: Db, chainId: number, indexAddress: string, owner: string): Promise<string[]> {
  const rows = await db.allowance.findMany({
    where: { chainId, indexAddress: indexAddress.toLowerCase(), owner: owner.toLowerCase(), value: { not: UNLIMITED_ALLOWANCE.toString() } },
    select: { spender: true },
    orderBy: { spender: "asc" },
  });
  return rows.map((row) => row.spender);
}

/**
 * The rows a rollback to `blockNumber` must fix: updated after it, in an Index that existed at it (the others go with
 * their Index). Read before the rollback's transaction, to read their values at the common block over RPC.
 */
export async function allowancesUpdatedAfter(db: Db, chainId: number, blockNumber: bigint): Promise<AllowanceKey[]> {
  return db.allowance.findMany({
    where: { chainId, updatedBlock: { gt: blockNumber }, index: { createdBlock: { lte: blockNumber } } },
    select: { chainId: true, indexAddress: true, owner: true, spender: true },
    orderBy: [{ indexAddress: "asc" }, { owner: "asc" }, { spender: "asc" }],
  });
}

/**
 * Rebuilds the rows updated after `common` as a replay up to `common` would have left them (db.md, "Reorg", point 3):
 * - no Approval of the pair up to `common` left in RawEvent: the row goes;
 * - otherwise the value is the chain's at `common` (`valuesAtCommon`, read before the transaction), and updatedBlock /
 *   updatedTx are those of the last event that set it: the last Approval if it was unlimited, else the last Transfer
 *   of the owner after that Approval, if any.
 * Must run after the event tables were cut at `common` and inside the rollback's transaction.
 * @param valuesAtCommon allowance(owner, spender) at `common`, by allowanceId, for every row of allowancesUpdatedAfter.
 * @returns How many rows were rewritten and deleted.
 */
export async function recomputeAllowancesAfter(
  db: Db,
  chainId: number,
  common: bigint,
  valuesAtCommon: ReadonlyMap<string, bigint>,
): Promise<{ rewritten: number; deleted: number }> {
  let rewritten = 0;
  let deleted = 0;
  for (const key of await allowancesUpdatedAfter(db, chainId, common)) {
    const approval = await db.rawEvent.findFirst({
      where: {
        chainId,
        address: key.indexAddress,
        eventName: "Approval",
        blockNumber: { lte: common },
        AND: [{ args: { path: ["owner"], equals: key.owner } }, { args: { path: ["spender"], equals: key.spender } }],
      },
      orderBy: [{ blockNumber: "desc" }, { logIndex: "desc" }],
      select: { blockNumber: true, logIndex: true, txHash: true, args: true },
    });
    if (approval === null) {
      await db.allowance.delete({ where: { chainId_indexAddress_owner_spender: key } });
      deleted++;
      continue;
    }

    let updated = { blockNumber: approval.blockNumber, txHash: approval.txHash };
    const approved = BigInt((approval.args as { value: string }).value);
    if (approved !== UNLIMITED_ALLOWANCE) {
      const lastTransfer = await db.shareTransfer.findFirst({
        where: {
          chainId,
          indexAddress: key.indexAddress,
          from: key.owner,
          blockNumber: { lte: common },
          OR: [{ blockNumber: { gt: approval.blockNumber } }, { blockNumber: approval.blockNumber, logIndex: { gt: approval.logIndex } }],
        },
        orderBy: [{ blockNumber: "desc" }, { logIndex: "desc" }],
        select: { blockNumber: true, txHash: true },
      });
      if (lastTransfer !== null) updated = lastTransfer;
    }
    const value = valuesAtCommon.get(allowanceId(key));
    if (value === undefined) throw new Error(`recomputeAllowancesAfter: no value read at block ${common} for ${allowanceId(key)}`);
    await setAllowance(db, { ...key, value, ...updated });
    rewritten++;
  }
  return { rewritten, deleted };
}
