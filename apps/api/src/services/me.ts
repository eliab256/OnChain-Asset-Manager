// Personal data of the session that are not positions or notifications (roadmap step 11): the wallet group and the
// transfers still waiting for a declared price. Every function takes the session's group, already resolved.
import type { Prisma, PrismaClient } from "@oam/db";
import { EVENT_ORDER } from "../http/events.js";

/**
 * The wallets of the group of `address`, with the time each was linked. A wallet without links is a group of its own
 * (db.md, "Costo medio e PnL personali"): it comes back alone, with linkedAt null.
 * @param address The session's wallet, lowercase.
 */
export async function getLinkedWallets(prisma: Prisma.TransactionClient, address: string): Promise<{ wallets: { address: string; linkedAt: Date | null }[] }> {
  const link = await prisma.walletLink.findUnique({ where: { address }, select: { groupId: true } });
  if (link === null) return { wallets: [{ address, linkedAt: null }] };
  const wallets = await prisma.walletLink.findMany({ where: { groupId: link.groupId }, select: { address: true, linkedAt: true }, orderBy: { address: "asc" } });
  return { wallets };
}

/**
 * Transfers received by the group from another person with no declared price yet (TransferCost.costBasisUsd null and
 * not a self-transfer), newest first: the pop-up of the front-end. TransferCost is written by the recipient's group,
 * so selfTransfer is already relative to the group of the session.
 * @param wallets The session's group, lowercase.
 */
export async function getPendingTransferCosts(prisma: PrismaClient, chainId: number, wallets: string[]) {
  const rows = await prisma.shareTransfer.findMany({
    where: { chainId, to: { in: wallets }, cost: { is: { selfTransfer: false, costBasisUsd: null } } },
    orderBy: [...EVENT_ORDER],
  });
  return rows.map((row) => ({ ...row, index: row.indexAddress }));
}
