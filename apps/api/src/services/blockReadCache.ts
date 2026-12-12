// RPC reads cached per block of the indexer's checkpoint (api.md §11, "RPC reads per block"; point 3 of the fourth
// security review, 2026-12-12). A read at a given block always returns the same value, and the key holds the block's
// number and hash, so the cache never changes an answer: it only changes how often the RPC is asked. One block per
// chain is kept; when the checkpoint moves (or a reorg changes its hash) the chain's entries go.
import type { PrismaClient } from "@oam/db";

/** The indexer's checkpoint of a chain: the block every cached read is made at. */
export type CheckpointBlock = { number: bigint; hash: string };

/** Reads cached per block and chain, at most: past it a read is made and not kept. */
export const MAX_READS_PER_BLOCK = 1_000;

export class BlockReadCache {
  private readonly chains = new Map<number, { block: string; reads: Map<string, Promise<unknown>> }>();

  constructor(private readonly maxPerBlock = MAX_READS_PER_BLOCK) {}

  /**
   * The value of `key` at `block`, from the cache or from `read`. Concurrent calls share one read; a read that fails is
   * forgotten, so the next call tries again.
   */
  get<T>(chainId: number, block: CheckpointBlock, key: string, read: () => Promise<T>): Promise<T> {
    const blockKey = `${block.number}:${block.hash}`;
    let entry = this.chains.get(chainId);
    if (entry === undefined || entry.block !== blockKey) {
      entry = { block: blockKey, reads: new Map() };
      this.chains.set(chainId, entry);
    }
    const cached = entry.reads.get(key);
    if (cached !== undefined) return cached as Promise<T>;
    const promise = read();
    if (entry.reads.size < this.maxPerBlock) {
      const reads = entry.reads;
      reads.set(key, promise);
      promise.catch(() => {
        if (reads.get(key) === promise) reads.delete(key);
      });
    }
    return promise;
  }
}

/** The cache of the process: shared by every request, as the reads are the same for everyone. */
export const blockReadCache = new BlockReadCache();

/** The checkpoint of a chain, or null before the indexer wrote a block. */
export async function checkpointOf(prisma: Pick<PrismaClient, "checkpoint">, chainId: number): Promise<CheckpointBlock | null> {
  const row = await prisma.checkpoint.findUnique({ where: { chainId }, select: { lastBlockNumber: true, lastBlockHash: true } });
  return row === null ? null : { number: row.lastBlockNumber, hash: row.lastBlockHash };
}
