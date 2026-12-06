// "Now" for the rules that compare a time with the chain (proposals executable or expired, stale feeds, default
// ranges): the timestamp of the last block the indexer wrote, never the server's clock. The contracts compare with
// block.timestamp, and on anvil the chain clock can be far from the server's (evm_increaseTime, --load-state).
import type { PrismaClient } from "@oam/db";

/**
 * Timestamp of the block of the Checkpoint, or the server's clock when the indexer has not written a block yet.
 * @param prisma The client of the API.
 * @param chainId Chain of the request.
 */
export async function getChainNow(prisma: PrismaClient, chainId: number): Promise<Date> {
  const checkpoint = await prisma.checkpoint.findUnique({ where: { chainId }, select: { lastBlockNumber: true } });
  if (checkpoint === null) return new Date();
  const block = await prisma.block.findUnique({ where: { chainId_number: { chainId, number: checkpoint.lastBlockNumber } }, select: { timestamp: true } });
  return block?.timestamp ?? new Date();
}
