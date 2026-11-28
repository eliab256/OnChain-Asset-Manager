// Reads of the Chainlink feed proxies (db.md, "Prezzi"; roadmap step 12). Prices come from no event: at every block the
// indexer reads latestRoundData() of every registered proxy, in one multicall, at that block's number. The read happens
// before the block's DB transaction (indexer.md §4, "RPC e transazione"), because it runs at every block.
import { BaseError, parseAbi, type Address, type PublicClient } from "viem";
import { multicallAt, readContractAt } from "./reads.js";

/** AggregatorV3Interface, only what the indexer reads. */
export const aggregatorV3Abi = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function decimals() view returns (uint8)",
]);

/** A round as latestRoundData returns it. roundId is the proxy's: phaseId << 64 | aggregator round id. */
export type FeedRound = { roundId: bigint; answer: bigint; updatedAt: bigint };

/** The result of one feed's read: its round, or the reason the call failed (the block goes on, db.md "Prezzi"). */
export type FeedRead = { ok: true; round: FeedRound } | { ok: false; error: string };

/**
 * latestRoundData() of every feed in `feeds` at `blockNumber`, in one deployless multicall. A call that reverts stays a
 * failure of that feed only. No feeds, no call.
 * @returns The read of each feed, by lowercase address.
 */
export async function readFeedRounds(client: PublicClient, feeds: readonly string[], blockNumber: bigint): Promise<Map<string, FeedRead>> {
  const list = [...new Set(feeds.map((feed) => feed.toLowerCase()))].sort();
  const reads = new Map<string, FeedRead>();
  if (list.length === 0) return reads;
  const results = await multicallAt(client, {
    contracts: list.map((feed) => ({ address: feed as Address, abi: aggregatorV3Abi, functionName: "latestRoundData" as const })),
    blockNumber,
  });
  results.forEach((result, i) => {
    const feed = list[i] as string;
    if (result.status === "success") {
      const [roundId, answer, , updatedAt] = result.result;
      reads.set(feed, { ok: true, round: { roundId, answer, updatedAt } });
    } else {
      // shortMessage: the full message of viem can carry the provider URL, with its API key (indexer.md §2, "Segreti negli URL").
      const error = result.error instanceof BaseError ? result.error.shortMessage : "latestRoundData reverted";
      reads.set(feed, { ok: false, error });
    }
  });
  return reads;
}

/** decimals() of a feed at a block: read once at registration and at every change of feed. */
export function readFeedDecimals(client: PublicClient, feed: string, blockNumber: bigint): Promise<number> {
  return readContractAt(client, { address: feed as Address, abi: aggregatorV3Abi, functionName: "decimals", blockNumber });
}
