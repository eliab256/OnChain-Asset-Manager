// Handlers of the PriceFeedManager events (roadmap step 12; db.md, "Evento → tabella", "Proposte scadute", "Proposte
// sovrascritte"). PriceFeed holds the feed of each asset; a feed change goes through a PriceFeedProposal with the same
// life as a WeightProposal (2 days of delay, 3 of execution, overwritten when a new proposal follows in the tx). The
// prices themselves come from the read at every block (endOfBlock.ts), not from these events.
import { ContractKind, ProposalStatus } from "@oam/db";
import { BaseError } from "viem";
import { errorMessage } from "../logger.js";
import { readFeedDecimals } from "../chain/feeds.js";
import { recordIndexerError } from "../repositories/errors.js";
import { holdersOfAsset } from "../repositories/notifications.js";
import { insertPriceFeed, setPriceFeedConfig } from "../repositories/priceFeeds.js";
import { closePriceFeedProposal, insertPriceFeedProposal, openPriceFeedProposals } from "../repositories/proposals.js";
import { notifyFromLog, usdcOf } from "./common.js";
import type { Handler, HandlerContext } from "./types.js";

/**
 * decimals() of the feed at the block. A secondary read (indexer.md §5, "Errori"): if it fails the row keeps decimals
 * null, an IndexerError row says so, and the block goes on; the NAV of that asset is then skipped with its own error.
 */
async function decimalsOf(context: HandlerContext<"PriceFeedRegistered"> | HandlerContext<"PriceFeedUpdated">, feed: string): Promise<number | null> {
  const { db, chainId, client, block, log } = context;
  try {
    return await readFeedDecimals(client, feed, block.number);
  } catch (error) {
    await recordIndexerError(db, {
      chainId,
      blockNumber: block.number,
      context: `feedDecimals ${feed} at ${log.txHash}:${log.logIndex}`,
      // shortMessage: viem's full message can carry the provider URL with its API key, and this row stays in the DB.
      message: `decimals() of the feed failed: ${error instanceof BaseError ? error.shortMessage : errorMessage(error)}`,
    });
    return null;
  }
}

/** PriceFeedRegistered: the PriceFeed row of the asset, with decimals read at the block and no round yet. */
export const priceFeedRegistered: Handler<"PriceFeedRegistered"> = {
  kinds: [ContractKind.PRICE_FEED_MANAGER],
  async handle(context) {
    const { db, chainId, block, log, blockIsNew } = context;
    if (!blockIsNew) return undefined;
    const { asset, feed, maxDelay } = log.args;
    await insertPriceFeed(db, chainId, { asset, feed, maxDelay: Number(maxDelay), decimals: await decimalsOf(context, feed), blockNumber: block.number });
    return undefined;
  },
};

/**
 * PriceFeedUpdateProposed: a PENDING PriceFeedProposal (expiresAt = executableAt + 3 days). A second open proposal of the
 * same asset means an event was missed: an IndexerError row, and the new row is written anyway.
 */
export const priceFeedUpdateProposed: Handler<"PriceFeedUpdateProposed"> = {
  kinds: [ContractKind.PRICE_FEED_MANAGER],
  async handle(context) {
    const { db, chainId, block, log } = context;
    const { asset, feed, maxDelay, executableAt } = log.args;
    // The feed in use before the proposal: read before anything of this event is written.
    const current = await db.priceFeed.findUnique({ where: { chainId_asset: { chainId, asset: asset.toLowerCase() } }, select: { feed: true } });
    await notifyFromLog(context, await holdersOfAsset(db, chainId, asset, usdcOf(chainId)), null, {
      type: "PRICE_FEED_PROPOSED",
      asset: asset.toLowerCase(),
      oldFeed: current?.feed ?? null,
      newFeed: feed.toLowerCase(),
      maxDelay: Number(maxDelay),
      executableAt: Number(executableAt),
    });
    const open = await openPriceFeedProposals(db, chainId, asset);
    const inserted = await insertPriceFeedProposal(db, {
      chainId,
      asset,
      feed,
      maxDelay: Number(maxDelay),
      executableAt,
      blockNumber: block.number,
      txHash: log.txHash,
      logIndex: log.logIndex,
      timestamp: block.timestamp,
    });
    if (inserted && open.length > 0) {
      await recordIndexerError(db, {
        chainId,
        blockNumber: block.number,
        context: `twoOpenPriceFeedProposals ${asset} at ${log.txHash}:${log.logIndex}`,
        message: `PriceFeedUpdateProposed while ${open.length} proposal(s) of the asset are still open: an earlier PriceFeedUpdated or PriceFeedUpdateCancelled is missing`,
      });
    }
    return undefined;
  },
};

/** Closes the open proposal of the asset; an IndexerError row when there is none. Only on a block written for the first time. */
async function closeOpen(
  context: HandlerContext<"PriceFeedUpdated"> | HandlerContext<"PriceFeedUpdateCancelled">,
  asset: string,
  status: typeof ProposalStatus.EXECUTED | typeof ProposalStatus.CANCELLED,
  overwritten: boolean,
): Promise<void> {
  const { db, chainId, block, log } = context;
  const [open] = await openPriceFeedProposals(db, chainId, asset);
  if (open === undefined) {
    await recordIndexerError(db, {
      chainId,
      blockNumber: block.number,
      context: `noOpenPriceFeedProposal ${asset} at ${log.txHash}:${log.logIndex}`,
      message: `${log.eventName} but no open PriceFeedProposal for the asset: its PriceFeedUpdateProposed is missing`,
    });
    return;
  }
  await closePriceFeedProposal(db, open.id, { status, blockNumber: block.number, txHash: log.txHash, timestamp: block.timestamp, overwritten });
}

/**
 * PriceFeedUpdated: the open proposal becomes EXECUTED and the asset points at the new feed, with its maxDelay and
 * decimals; last* becomes the last round already seen of the new feed (none if new). The read at the end of this same
 * block includes the new feed (endOfBlock.ts looks at the block's logs), so its first round is recorded right away.
 */
export const priceFeedUpdated: Handler<"PriceFeedUpdated"> = {
  kinds: [ContractKind.PRICE_FEED_MANAGER],
  async handle(context) {
    const { db, chainId, block, log, blockIsNew } = context;
    if (!blockIsNew) return undefined;
    const { asset, newFeed, maxDelay } = log.args;
    await closeOpen(context, asset, ProposalStatus.EXECUTED, false);
    if ((await db.priceFeed.count({ where: { chainId, asset: asset.toLowerCase() } })) === 0) {
      await recordIndexerError(db, {
        chainId,
        blockNumber: block.number,
        context: `unknownPriceFeed ${asset} at ${log.txHash}:${log.logIndex}`,
        message: "PriceFeedUpdated for an asset without a PriceFeed row: its PriceFeedRegistered is missing",
      });
      return undefined;
    }
    await setPriceFeedConfig(db, chainId, { asset, feed: newFeed, maxDelay: Number(maxDelay), decimals: await decimalsOf(context, newFeed), blockNumber: block.number });
    return undefined;
  },
};

/** PriceFeedUpdateCancelled: the open proposal becomes CANCELLED, overwritten when a PriceFeedUpdateProposed of the same asset follows in the tx. */
export const priceFeedUpdateCancelled: Handler<"PriceFeedUpdateCancelled"> = {
  kinds: [ContractKind.PRICE_FEED_MANAGER],
  async handle(context) {
    const { log, txLogs, blockIsNew } = context;
    if (!blockIsNew) return undefined;
    const asset = log.args.asset;
    const overwritten = txLogs.some(
      (other) =>
        other.kind === "decoded" && other.eventName === "PriceFeedUpdateProposed" && other.logIndex > log.logIndex && other.args.asset.toLowerCase() === asset.toLowerCase(),
    );
    await closeOpen(context, asset, ProposalStatus.CANCELLED, overwritten);
    return undefined;
  },
};
