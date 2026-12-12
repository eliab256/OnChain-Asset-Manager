// Writes of the wallet groups (api.md §10; db.md, "Index metrics and personal metrics" and "Costo delle
// posizioni"): linkWallets with two EIP-712 signatures, unlinkWallet with the session. A group holds on every chain, so
// every write takes the cost locks of all supported chains, changes WalletLink and recomputes the personal costs of
// every (chain, Index) where a wallet of the old or new groups has a Position, all in one transaction.
import { supportedChainIds } from "@oam/abi";
import { lockPersonalCosts, recomputeCostsOfUsers, walletGroupOf, type Prisma, type PrismaClient } from "@oam/db";
import { buildLinkWalletsTypedData } from "@oam/sdk";
import { verifyTypedData, zeroAddress, type Address, type Hex } from "viem";
import { ApiError } from "../http/problem.js";
import { getLinkedWallets } from "./me.js";

/** Furthest deadline of a LinkWallets message from the server's clock: bounds the reuse of a pair after an unlink. */
export const MAX_LINK_DEADLINE_SECONDS = 3600n;
/** Recomputing every Index of a group can take longer than Prisma's default of 5 s, waiting on the indexer included. */
const WRITE_TX_TIMEOUT_MS = 30_000;

type SignedWallet = { address: Address; signature: Hex };

/**
 * Recomputes PositionCost and TransferCost of `wallets` (and their current groups) in every (chain, Index) where one of
 * them has a Position. Call it inside the transaction that changed WalletLink or a declaration, after the locks.
 */
async function recomputeEverywhere(tx: Prisma.TransactionClient, wallets: readonly string[]): Promise<void> {
  const positions = await tx.position.findMany({
    where: { user: { in: [...wallets] } },
    distinct: ["chainId", "indexAddress"],
    select: { chainId: true, indexAddress: true },
    orderBy: [{ chainId: "asc" }, { indexAddress: "asc" }],
  });
  for (const { chainId, indexAddress } of positions) await recomputeCostsOfUsers(tx, chainId, indexAddress, wallets);
}

/**
 * Checks the two LinkWallets signatures (EOA only, by ECDSA recovery: api.md §10) and the deadline against the server's
 * clock: a link holds on every chain, so no chain's time applies.
 * @throws ApiError INVALID_SIGNATURE, VALIDATION_FAILED for the same wallet twice.
 */
async function checkLinkSignatures(wallets: readonly [SignedWallet, SignedWallet], deadline: bigint, now: Date): Promise<void> {
  const nowSeconds = BigInt(Math.floor(now.getTime() / 1000));
  if (deadline <= nowSeconds) throw new ApiError("INVALID_SIGNATURE", "The LinkWallets message has expired: sign a new one");
  if (deadline > nowSeconds + MAX_LINK_DEADLINE_SECONDS) {
    throw new ApiError("INVALID_SIGNATURE", `The deadline is more than ${MAX_LINK_DEADLINE_SECONDS} seconds ahead: sign a message with a nearer one`);
  }
  const [first, second] = wallets;
  if (first.address === second.address) {
    throw new ApiError("VALIDATION_FAILED", "The two wallets are the same address", [{ location: "body", path: "wallets", message: "Two different addresses expected" }]);
  }
  wallets.forEach((wallet, i) => {
    // No key controls it: no signature can be valid, and the SDK refuses to build the message.
    if (wallet.address === zeroAddress) {
      throw new ApiError("VALIDATION_FAILED", "The zero address cannot be linked", [{ location: "body", path: `wallets.${i}.address`, message: "Not the zero address" }]);
    }
  });
  // Same struct as the front-end's, from the SDK: the pair sorted, so the order of the body does not matter.
  const typedData = buildLinkWalletsTypedData({ walletA: first.address, walletB: second.address, deadline, nowSeconds });
  for (const wallet of wallets) {
    let valid: boolean;
    try {
      valid = await verifyTypedData({ ...typedData, address: wallet.address, signature: wallet.signature });
    } catch {
      valid = false;
    }
    if (!valid) throw new ApiError("INVALID_SIGNATURE", `The signature of ${wallet.address} is not its signature of this LinkWallets message`);
  }
}

/**
 * Two wallets already in one group: the link changes no group, hence no cost, so it takes no lock and recomputes
 * nothing; only a different signature is written (MEDIA-1 of the 2026-12-12 review: a signed body stays valid until its
 * deadline, and every copy used to hold the cost lock of every chain, which the indexer waits for at each block).
 * @returns The group, or null when the two wallets are not in one group, or stopped being in one meanwhile (an unlink
 *   in parallel): the locked path then does the whole link.
 */
async function refreshSameGroup(prisma: PrismaClient, wallets: readonly [SignedWallet, SignedWallet]) {
  const links = await prisma.walletLink.findMany({ where: { address: { in: wallets.map((w) => w.address) } }, select: { address: true, groupId: true, signature: true } });
  const [first, second] = links;
  if (first === undefined || second === undefined || first.groupId !== second.groupId) return null;
  for (const wallet of wallets) {
    if (links.find((link) => link.address === wallet.address)?.signature.toLowerCase() === wallet.signature.toLowerCase()) continue;
    // Only while the wallet is still in that group: otherwise the locked path rewrites both signatures anyway.
    const { count } = await prisma.walletLink.updateMany({ where: { address: wallet.address, groupId: first.groupId }, data: { signature: wallet.signature } });
    if (count === 0) return null;
  }
  const group = await getLinkedWallets(prisma, wallets[0].address);
  // Read after the writes: an unlink committed since the first read takes a wallet out, and the locked path links it again.
  return wallets.every((wallet) => group.wallets.some((member) => member.address === wallet.address)) ? group : null;
}

/**
 * Links two wallets (docs/apis.md, linkWallets). Two wallets already in different groups merge the groups: the link is
 * transitive (db.md). Linking two wallets already together only refreshes their signatures.
 * @param wallets Lowercase addresses with their signatures.
 * @param deadline Unix seconds of the signed message.
 * @returns The merged group.
 * @throws ApiError INVALID_SIGNATURE, VALIDATION_FAILED.
 */
export async function linkWallets(prisma: PrismaClient, wallets: readonly [SignedWallet, SignedWallet], deadline: bigint, now: Date) {
  // Before any write and outside the transaction: a refused request holds no lock.
  await checkLinkSignatures(wallets, deadline, now);
  const unchanged = await refreshSameGroup(prisma, wallets);
  if (unchanged !== null) return unchanged;
  const [a, b] = wallets;

  return prisma.$transaction(
    async (tx) => {
      await lockPersonalCosts(tx, supportedChainIds);
      const before = new Set([...(await walletGroupOf(tx, a.address)), ...(await walletGroupOf(tx, b.address))]);
      const links = await tx.walletLink.findMany({ where: { address: { in: [a.address, b.address] } }, select: { address: true, groupId: true } });
      const groupOf = new Map(links.map((link) => [link.address, link.groupId]));
      const groupA = groupOf.get(a.address);
      const groupB = groupOf.get(b.address);

      let groupId: bigint;
      if (groupA === undefined && groupB === undefined) {
        groupId = (await tx.walletGroup.create({ data: { createdAt: now }, select: { id: true } })).id;
      } else if (groupA !== undefined && groupB !== undefined && groupA !== groupB) {
        // Into the older group (lower id), so the earliest linkedAt of every wallet is kept.
        const [kept, merged] = groupA < groupB ? [groupA, groupB] : [groupB, groupA];
        await tx.walletLink.updateMany({ where: { groupId: merged }, data: { groupId: kept } });
        await tx.walletGroup.delete({ where: { id: merged } });
        groupId = kept;
      } else {
        groupId = (groupA ?? groupB) as bigint;
      }
      for (const wallet of [a, b]) {
        await tx.walletLink.upsert({
          where: { address: wallet.address },
          create: { address: wallet.address, groupId, signature: wallet.signature, linkedAt: now },
          update: { groupId, signature: wallet.signature },
        });
      }
      await recomputeEverywhere(tx, [...before]);
      return getLinkedWallets(tx, a.address);
    },
    { timeout: WRITE_TX_TIMEOUT_MS },
  );
}

/**
 * Takes `address` out of the session's group (docs/apis.md, unlinkWallet): the session's own wallet or another of its group.
 * A group left with one wallet is deleted: a wallet alone is a group of its own (db.md). Unlinking a wallet without
 * links changes nothing.
 * @param sessionAddress The session's wallet, lowercase.
 * @param address Lowercase.
 * @returns The session's group after the change.
 * @throws ApiError NOT_IN_GROUP when `address` is not in the session's group.
 */
export async function unlinkWallet(prisma: PrismaClient, sessionAddress: string, address: string) {
  return prisma.$transaction(
    async (tx) => {
      await lockPersonalCosts(tx, supportedChainIds);
      // Read after the lock: a link committed meanwhile is seen.
      const group = await walletGroupOf(tx, sessionAddress);
      if (!group.includes(address)) throw new ApiError("NOT_IN_GROUP", `${address} is not a wallet of the session's group`);
      const link = await tx.walletLink.findUnique({ where: { address }, select: { groupId: true } });
      if (link === null) return getLinkedWallets(tx, sessionAddress);

      await tx.walletLink.delete({ where: { address } });
      const left = await tx.walletLink.count({ where: { groupId: link.groupId } });
      // The cascade removes the last link with the group.
      if (left < 2) await tx.walletGroup.delete({ where: { id: link.groupId } });
      await recomputeEverywhere(tx, group);
      return getLinkedWallets(tx, sessionAddress);
    },
    { timeout: WRITE_TX_TIMEOUT_MS },
  );
}
