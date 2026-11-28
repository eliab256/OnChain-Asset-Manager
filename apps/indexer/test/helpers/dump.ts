// The tables the indexer derives from the chain, read back ordered and without service columns (ids, createdAt,
// updatedAt): two databases built from the same chain give the same dump. Used by the reorg tests to compare the
// state after a rollback with a replay from scratch. Step 8 of the roadmap extends it to every table it covers;
// IndexerError stays out on purpose (db.md, "Reorg", point 6: a log of errors, not state).
import type { PrismaClient } from "@oam/db";

export async function dumpChainState(prisma: PrismaClient, chainId: number) {
  const where = { chainId };
  const byLog = [{ blockNumber: "asc" as const }, { logIndex: "asc" as const }];
  return {
    checkpoint: await prisma.checkpoint.findUnique({ where: { chainId }, omit: { updatedAt: true } }),
    blocks: await prisma.block.findMany({ where, orderBy: { number: "asc" } }),
    contracts: await prisma.contract.findMany({ where, orderBy: { address: "asc" }, omit: { createdAt: true } }),
    rawEvents: await prisma.rawEvent.findMany({ where, orderBy: byLog, omit: { id: true } }),
    indexes: await prisma.index.findMany({ where, orderBy: { address: "asc" } }),
    tokens: await prisma.token.findMany({ where, orderBy: { address: "asc" } }),
    trades: await prisma.trade.findMany({ where, orderBy: byLog, omit: { id: true } }),
    transfers: await prisma.shareTransfer.findMany({ where, orderBy: byLog, omit: { id: true } }),
    positions: await prisma.position.findMany({ where, orderBy: [{ indexAddress: "asc" }, { user: "asc" }] }),
  };
}

export type ChainStateDump = Awaited<ReturnType<typeof dumpChainState>>;
