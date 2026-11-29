// Handlers of the events of an Index (indexer.md §5): the buy flow of step 6 and the seed, redeem and allowances of
// step 9 of localHelpers/indexer-roadmap.md. In a seed or a mint the Index emits Transfer(0, user) first and
// IndexInitialized / SharesMinted after it; in a redeem Transfer(user, 0) and then SharesBurned, in the same
// transaction. Transfer moves the shares (Position.balance, totalSupply, holderCount); the other event records the
// trade, what the user paid or received, and the reserves.
import { ContractKind, RebalanceOrigin, RebalanceOutcome, TradeKind } from "@oam/db";
import { erc20Abi, zeroAddress, type Address } from "viem";
import { readContractAt } from "../chain/reads.js";
import { insertRebalance } from "../repositories/actions.js";
import { rereadableSpenders, setAllowance } from "../repositories/allowances.js";
import { logContext, recordIndexerError } from "../repositories/errors.js";
import { insertShareTransfer, insertTrade } from "../repositories/events.js";
import { applyIndexDelta, getReserves, markIndexInitialized } from "../repositories/indexes.js";
import { holdersOf } from "../repositories/notifications.js";
import { applyPositionDelta, type BalanceChange } from "../repositories/positions.js";
import { callerOf, locationOf, notifyFromLog } from "./common.js";
import type { Handler, HandlerContext } from "./types.js";



/** +1 when a balance goes from zero to positive, -1 when it goes back to zero, 0 otherwise. */
export function holderCountChange({ before, after }: BalanceChange): number {
  if (before <= 0n && after > 0n) return 1;
  if (before > 0n && after <= 0n) return -1;
  return 0;
}

/**
 * TRADE_CONFIRMED for the user of a SharesMinted or SharesBurned (db.md, "Notifiche"), keyed by the log.
 */
async function notifyTradeConfirmed(
  context: HandlerContext<"SharesMinted"> | HandlerContext<"SharesBurned">,
  user: string,
  trade: { kind: "MINT" | "REDEEM"; shares: bigint; usdcAmount: bigint; feeAmount: bigint },
): Promise<void> {
  await notifyFromLog(context, [user], context.log.address, {
    type: "TRADE_CONFIRMED",
    kind: trade.kind,
    shares: trade.shares.toString(),
    usdcAmount: trade.usdcAmount.toString(),
    feeAmount: trade.feeAmount.toString(),
  });
}

/**
 * SharesMinted: a Trade MINT, the position's sharesMinted, usdcIn and feesPaid, and the Index's accruedFees and
 * reserves. The balance is not touched here: the Transfer(0, user) of the same mint does it.
 *
 * The reserves are increments from seed, mints, redeems and rebalances.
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
    await notifyTradeConfirmed(context, user, { kind: "MINT", shares, usdcAmount: usdcAmountIn, feeAmount });
    return undefined;
  },
};

/**
 * IndexInitialized: a Trade SEED for the depositor (shares, amounts and their USD values, no USDC and no fee), the
 * position's seedUsdValue, the Index's reserves and its initialized fields. The shares of the seed are moved by the
 * Transfer(0, depositor) just before it, as for a mint; sharesMinted counts the mints only, next to usdcIn.
 */
export const indexInitialized: Handler<"IndexInitialized"> = {
  kinds: [ContractKind.INDEX],
  async handle(context) {
    const { db, chainId, block, log } = context;
    const { depositor, asset0Amount, asset1Amount, asset0UsdValue, asset1UsdValue, sharesMinted: shares } = log.args;
    const inserted = await insertTrade(db, {
      ...locationOf(context),
      kind: TradeKind.SEED,
      user: depositor,
      shares,
      asset0Amount,
      asset1Amount,
      usdcAmount: null,
      feeAmount: null,
      asset0UsdValue,
      asset1UsdValue,
    });
    if (!inserted) return undefined;
    await applyPositionDelta(db, chainId, log.address, depositor, { seedUsdValue: asset0UsdValue + asset1UsdValue }, block.number);
    await applyIndexDelta(db, chainId, log.address, { reserve0: asset0Amount, reserve1: asset1Amount }, block.number);
    await markIndexInitialized(db, chainId, log.address, block.number, block.timestamp, await callerOf(context));
    return undefined;
  },
};

/**
 * SharesBurned: a Trade REDEEM (usdcAmount is the net USDC sent to the user), the position's sharesBurned, usdcOut and
 * feesPaid, and the Index's accruedFees and reserves (the assets swapped out). The balance and the supply are moved by
 * the Transfer(user, 0) just before it.
 */
export const sharesBurned: Handler<"SharesBurned"> = {
  kinds: [ContractKind.INDEX],
  async handle(context) {
    const { db, chainId, block, log } = context;
    const { user, sharesBurned: shares, asset0Amount, asset1Amount, usdcAmountOut, feeAmount } = log.args;
    const inserted = await insertTrade(db, {
      ...locationOf(context),
      kind: TradeKind.REDEEM,
      user,
      shares,
      asset0Amount,
      asset1Amount,
      usdcAmount: usdcAmountOut,
      feeAmount,
    });
    if (!inserted) return undefined;
    await applyPositionDelta(db, chainId, log.address, user, { sharesBurned: shares, usdcOut: usdcAmountOut, feesPaid: feeAmount }, block.number);
    await applyIndexDelta(db, chainId, log.address, { accruedFees: feeAmount, reserve0: -asset0Amount, reserve1: -asset1Amount }, block.number);
    await notifyTradeConfirmed(context, user, { kind: "REDEEM", shares, usdcAmount: usdcAmountOut, feeAmount });
    return undefined;
  },
};

/**
 * IndexRebalanced: a Rebalance row SUCCESS with the reserves before and after, and the Index's reserves moved by
 * after − before (an increment, as the recomputation sums them). Origin WEIGHTS_UPDATE when a WeightsUpdated of the same
 * Index comes before it in the transaction (the rebalance inside executeWeightUpdate), DIRECT otherwise. The caller is
 * the paired IndexActionTriggered's. A `before` that differs from the stored reserves means an event was missed: an
 * IndexerError row, and the increment is applied anyway, so the gap stays visible instead of being hidden by an overwrite.
 */
export const indexRebalanced: Handler<"IndexRebalanced"> = {
  kinds: [ContractKind.INDEX],
  async handle(context) {
    const { db, chainId, block, log, txLogs } = context;
    const { asset0ReserveBefore: before0, asset1ReserveBefore: before1, asset0ReserveAfter: after0, asset1ReserveAfter: after1 } = log.args;
    const afterWeights = txLogs.some(
      (other) => other.kind === "decoded" && other.eventName === "WeightsUpdated" && other.address === log.address && other.logIndex < log.logIndex,
    );
    const inserted = await insertRebalance(db, {
      ...locationOf(context),
      origin: afterWeights ? RebalanceOrigin.WEIGHTS_UPDATE : RebalanceOrigin.DIRECT,
      outcome: RebalanceOutcome.SUCCESS,
      caller: await callerOf(context),
      reserves: { before0, before1, after0, after1 },
      reasonData: null,
    });
    if (!inserted) return undefined;
    const stored = await getReserves(db, chainId, log.address);
    if (stored.reserve0 !== before0 || stored.reserve1 !== before1) {
      await recordIndexerError(db, {
        chainId,
        blockNumber: block.number,
        kind: "reserveMismatch",
        context: logContext(log, log.address),
        message: `IndexRebalanced says reserves before were ${before0}/${before1}, the DB has ${stored.reserve0}/${stored.reserve1}: an earlier event is missing`,
      });
    }
    await applyIndexDelta(db, chainId, log.address, { reserve0: after0 - before0, reserve1: after1 - before1 }, block.number);
    await notifyFromLog(context, await holdersOf(db, chainId, [log.address]), log.address, {
      type: "REBALANCE_EXECUTED",
      origin: afterWeights ? RebalanceOrigin.WEIGHTS_UPDATE : RebalanceOrigin.DIRECT,
    });
    return undefined;
  },
};

/**
 * Approval (approve and permit): the allowance of (owner, spender) takes the value of the event. It has no row of its
 * own, so on a block processed again (blockIsNew false) it writes nothing: rewriting the value would undo the reread
 * of a later Transfer of the same block.
 */
export const approval: Handler<"Approval"> = {
  kinds: [ContractKind.INDEX],
  async handle(context) {
    const { db, chainId, block, log, blockIsNew } = context;
    if (!blockIsNew) return undefined;
    const { owner, spender, value } = log.args;
    await setAllowance(db, { chainId, indexAddress: log.address, owner, spender, value, blockNumber: block.number, txHash: log.txHash });
    return undefined;
  },
};

/**
 * After a Transfer from `owner`: reads again, at the block, every allowance of the owner but the unlimited ones
 * (db.md, "`Allowance` e `transferFrom`"). In OZ v5 transferFrom lowers the allowance without an Approval, and the
 * Transfer does not say who the spender was. The read gives the value at the end of the block.
 */
async function rereadAllowances(context: HandlerContext<"Transfer">, owner: string): Promise<void> {
  const { db, chainId, client, block, log } = context;
  const spenders = await rereadableSpenders(db, chainId, log.address, owner);
  for (const spender of spenders) {
    const value = await readContractAt(client, {
      address: log.address,
      abi: erc20Abi,
      functionName: "allowance",
      args: [owner as Address, spender as Address],
      blockNumber: block.number,
    });
    await setAllowance(db, { chainId, indexAddress: log.address, owner, spender, value, blockNumber: block.number, txHash: log.txHash });
  }
}

/**
 * Transfer of an Index's shares: a ShareTransfer row for every transfer (mint and burn included), the balances of
 * `from` and `to` (never of the zero address), totalSupply on mint and burn, holderCount when a balance goes from zero
 * to positive or back to zero. A zero-value transfer leaves only its ShareTransfer row.
 *
 * A balance that goes below zero means an event was missed (or the indexer started after the Index was created):
 * it writes an IndexerError row and the block goes on, so the gap is visible instead of stopping the protocol.
 * Every Transfer with `from` ≠ 0, zero-value ones included, also reads again the allowances of `from` (rereadAllowances).
 */
export const transfer: Handler<"Transfer"> = {
  kinds: [ContractKind.INDEX],
  async handle(context) {
    const { db, chainId, block, log } = context;
    const { from, to, value } = log.args;
    const inserted = await insertShareTransfer(db, { ...locationOf(context), from, to, value });
    if (!inserted) return undefined;
    if (from !== zeroAddress) await rereadAllowances(context, from);
    if (value === 0n) return undefined;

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
          kind: "negativeBalance",
          context: logContext(log, log.address, from),
          message: `Position balance of ${from} in ${log.address} went to ${change.after} after a Transfer of ${value}: an earlier event is missing`,
        });
      }
    }
    if (to === zeroAddress) supply -= value;
    else holders += holderCountChange(await applyPositionDelta(db, chainId, log.address, to, { balance: value }, block.number));

    await applyIndexDelta(db, chainId, log.address, { totalSupply: supply, holderCount: holders }, block.number);
    // Between two different addresses, not mint or burn. Linked wallets are left to the API, which reads the groups
    // when it serves the notifications: a link can change after the block, and the row must depend only on the chain.
    if (from !== zeroAddress && to !== zeroAddress && from.toLowerCase() !== to.toLowerCase()) {
      await notifyFromLog(context, [to], log.address, { type: "SHARES_RECEIVED", from: from.toLowerCase(), shares: value.toString() });
    }
    return undefined;
  },
};
