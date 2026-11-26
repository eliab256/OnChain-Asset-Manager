// Handlers of the events of an Index (indexer.md §5): the buy flow of step 6 of localHelpers/indexer-roadmap.md.
// In a mint the Index emits Transfer(0, user) first and SharesMinted after it, in the same transaction: Transfer moves
// the shares (Position.balance, totalSupply, holderCount), SharesMinted records the trade and what the user paid.
import { ContractKind, TradeKind } from "@oam/db";
import { zeroAddress } from "viem";
import { recordIndexerError } from "../repositories/errors.js";
import { insertShareTransfer, insertTrade, type EventLocation } from "../repositories/events.js";
import { applyIndexDelta } from "../repositories/indexes.js";
import { applyPositionDelta, type BalanceChange } from "../repositories/positions.js";
import type { EventName, Handler, HandlerContext } from "./types.js";

function locationOf<E extends EventName>(context: HandlerContext<E>): EventLocation {
  const { chainId, block, log } = context;
  return { chainId, indexAddress: log.address, blockNumber: block.number, txHash: log.txHash, logIndex: log.logIndex, timestamp: block.timestamp };
}

/** +1 when a balance goes from zero to positive, -1 when it goes back to zero, 0 otherwise. */
export function holderCountChange({ before, after }: BalanceChange): number {
  if (before <= 0n && after > 0n) return 1;
  if (before > 0n && after <= 0n) return -1;
  return 0;
}

/**
 * SharesMinted: a Trade MINT, the position's sharesMinted, usdcIn and feesPaid, and the Index's accruedFees and
 * reserves. The balance is not touched here: the Transfer(0, user) of the same mint does it.
 *
 * The reserves are increments from the mints only, so they match the chain only once the seed (IndexInitialized,
 * step 9), the redeems (step 9) and the rebalances (step 11) are handled too.
 */
export const sharesMinted: Handler<"SharesMinted"> = {
  kinds: [ContractKind.INDEX],
  async handle(context) {
    const { db, chainId, block, log } = context;
    const { user, sharesMinted: shares, asset0Amount, asset1Amount, usdcAmountIn, feeAmount } = log.args;
    const inserted = await insertTrade(db, {
      ...locationOf(context),
      kind: TradeKind.MINT,
      user,
      shares,
      asset0Amount,
      asset1Amount,
      usdcAmount: usdcAmountIn,
      feeAmount,
    });
    if (!inserted) return undefined;
    await applyPositionDelta(db, chainId, log.address, user, { sharesMinted: shares, usdcIn: usdcAmountIn, feesPaid: feeAmount }, block.number);
    await applyIndexDelta(db, chainId, log.address, { accruedFees: feeAmount, reserve0: asset0Amount, reserve1: asset1Amount }, block.number);
    return undefined;
  },
};

/**
 * Transfer of an Index's shares: a ShareTransfer row for every transfer (mint and burn included), the balances of
 * `from` and `to` (never of the zero address), totalSupply on mint and burn, holderCount when a balance goes from zero
 * to positive or back to zero. A zero-value transfer leaves only its ShareTransfer row.
 *
 * A balance that goes below zero means an event was missed (or the indexer started after the Index was created):
 * it writes an IndexerError row and the block goes on, so the gap is visible instead of stopping the protocol.
 */
export const transfer: Handler<"Transfer"> = {
  kinds: [ContractKind.INDEX],
  async handle(context) {
    const { db, chainId, block, log } = context;
    const { from, to, value } = log.args;
    const inserted = await insertShareTransfer(db, { ...locationOf(context), from, to, value });
    if (!inserted || value === 0n) return undefined;

    let supply = 0n;
    let holders = 0;
    if (from === zeroAddress) supply += value;
    else {
      const change = await applyPositionDelta(db, chainId, log.address, from, { balance: -value }, block.number);
      holders += holderCountChange(change);
      if (change.after < 0n) {
        await recordIndexerError(db, {
          chainId,
          blockNumber: block.number,
          context: `negativeBalance ${log.address} ${from} at ${log.txHash}:${log.logIndex}`,
          message: `Position balance of ${from} in ${log.address} went to ${change.after} after a Transfer of ${value}: an earlier event is missing`,
        });
      }
    }
    if (to === zeroAddress) supply -= value;
    else holders += holderCountChange(await applyPositionDelta(db, chainId, log.address, to, { balance: value }, block.number));

    await applyIndexDelta(db, chainId, log.address, { totalSupply: supply, holderCount: holders }, block.number);
    return undefined;
  },
};
