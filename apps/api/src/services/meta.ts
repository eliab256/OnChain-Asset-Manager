// Data of the envelope's meta (api.md §7, "Envelope").
import type { PrismaClient } from "@oam/db";

/**
 * The last block written by the indexer for a chain (Checkpoint), or null when the indexer has not written any block.
 * @param prisma The client of the API.
 * @param chainId Chain of the request.
 */
export async function getIndexedBlock(prisma: PrismaClient, chainId: number): Promise<bigint | null> {
  const checkpoint = await prisma.checkpoint.findUnique({ where: { chainId }, select: { lastBlockNumber: true } });
  return checkpoint?.lastBlockNumber ?? null;
}
