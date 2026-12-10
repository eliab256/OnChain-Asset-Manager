// Access to personal data (api.md §7, "Accesso"; db.md, "Sessioni"): a session sees the data of its wallet and of every
// wallet of its group (WalletLink). The group is read on every request, never stored in the session, so unlinking a
// wallet takes its access away at once. walletGroupOf is the function the indexer uses for the costs.
import { walletGroupOf, type PrismaClient } from "@oam/db";
import type { SessionInfo } from "../http/session.js";

/** The wallets of the session's group, lowercase and sorted: the session's wallet alone when it has no link. */
export function sessionGroup(prisma: PrismaClient, session: SessionInfo): Promise<string[]> {
  return walletGroupOf(prisma, session.address);
}

/**
 * The group of `address` if the session may see its personal data (the session's wallet is in it), else null.
 * @param address Lowercase.
 */
export async function groupVisibleTo(prisma: PrismaClient, session: SessionInfo | undefined, address: string): Promise<string[] | null> {
  if (session === undefined) return null;
  const group = await walletGroupOf(prisma, address);
  return group.includes(session.address) ? group : null;
}
