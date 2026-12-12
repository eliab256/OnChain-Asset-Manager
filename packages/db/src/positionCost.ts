// The personal cost of the positions (db.md, "Costo delle posizioni"): average cost per wallet, in PositionCost, and the
// cost carried by every transfer between users, in TransferCost. One function, shared by the indexer (after every
// block and after a reorg) and by the API (after a wallet link or a price declaration changes), so the two can never
// disagree. It lives here because it works only on rows of this database.
//
// The computation is always from scratch, per (Index, wallet group): a group is the wallets linked together in
// WalletLink, or a single wallet. Groups are independent: a transfer to another person leaves the sender's group at cost
// and enters the recipient's group with the declared price (or unknown cost), whatever the other side does.
import type { Prisma } from "./generated/prisma/client.js";

/** USDC has 6 decimals, USD values 18: USDC amounts are scaled by 10^12. */
const USDC_TO_USD = 10n ** 12n;
const E18 = 10n ** 18n;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** An event of the group's wallets in one Index, in chain order. Mints and burns enter as trades, not as transfers. */
export type CostEvent =
  | { kind: "SEED"; user: string; shares: bigint; seedUsd: bigint }
  | { kind: "MINT"; user: string; shares: bigint; usdcIn: bigint }
  | { kind: "REDEEM"; user: string; shares: bigint; usdcOut: bigint }
  | { kind: "TRANSFER"; transferId: bigint; from: string; to: string; value: bigint; txHash: string };

export type WalletCost = { costBasisUsd: bigint; unknownCostShares: bigint; realizedPnlUsd: bigint };
export type TransferCostRow = { transferId: bigint; selfTransfer: boolean; costBasisUsd: bigint | null };

export type GroupCosts = {
  /** Every wallet of the group (lowercase), at zero when no event touched it. */
  wallets: Map<string, WalletCost>;
  /** The transfers whose recipient is in the group: their TransferCost row. */
  transfers: TransferCostRow[];
};

/**
 * Applies the events of one group in one Index, in order, with the average cost method of db.md. Pure: no I/O.
 * @param group The wallets of the group, lowercase.
 * @param declaredPrice The declared price per share (USD 18 decimals) of a transfer received by `recipient` in `txHash`,
 *   or undefined when there is none (TransferCostDeclaration).
 */
export function computeGroupCosts(
  group: ReadonlySet<string>,
  events: readonly CostEvent[],
  declaredPrice: (txHash: string, recipient: string) => bigint | undefined,
): GroupCosts {
  const state = new Map<string, WalletCost & { balance: bigint }>();
  const of = (user: string) => {
    let wallet = state.get(user);
    if (wallet === undefined) {
      wallet = { balance: 0n, costBasisUsd: 0n, unknownCostShares: 0n, realizedPnlUsd: 0n };
      state.set(user, wallet);
    }
    return wallet;
  };
  /**
   * `s` shares leave a wallet: in proportion from the known-cost part and from the unknown one. Returns the known
   * shares out and their cost, and updates the wallet. A balance at zero (an event missed) moves nothing.
   */
  const exit = (user: string, s: bigint) => {
    const wallet = of(user);
    if (wallet.balance <= 0n) return { knownOut: 0n, costOut: 0n };
    const known = wallet.balance - wallet.unknownCostShares;
    const knownOut = (s * known) / wallet.balance;
    const costOut = known <= 0n ? 0n : (wallet.costBasisUsd * knownOut) / known;
    wallet.unknownCostShares -= s - knownOut;
    wallet.costBasisUsd -= costOut;
    wallet.balance -= s;
    return { knownOut, costOut };
  };

  const transfers: TransferCostRow[] = [];
  for (const event of events) {
    if (event.kind === "SEED") {
      const wallet = of(event.user);
      wallet.balance += event.shares;
      wallet.costBasisUsd += event.seedUsd;
    } else if (event.kind === "MINT") {
      const wallet = of(event.user);
      wallet.balance += event.shares;
      // Gross: the fee is part of the cost.
      wallet.costBasisUsd += event.usdcIn * USDC_TO_USD;
    } else if (event.kind === "REDEEM") {
      const { knownOut, costOut } = exit(event.user, event.shares);
      const proceeds = event.shares === 0n ? 0n : (event.usdcOut * USDC_TO_USD * knownOut) / event.shares;
      of(event.user).realizedPnlUsd += proceeds - costOut;
    } else {
      const fromIn = group.has(event.from);
      const toIn = group.has(event.to);
      const selfTransfer = fromIn && toIn;
      if (event.from === event.to) {
        // To itself: nothing moves, the row says what the shares would carry.
        const wallet = of(event.from);
        const known = wallet.balance - wallet.unknownCostShares;
        const knownOut = wallet.balance <= 0n ? 0n : (event.value * known) / wallet.balance;
        const costOut = known <= 0n ? 0n : (wallet.costBasisUsd * knownOut) / known;
        if (toIn) transfers.push({ transferId: event.transferId, selfTransfer: true, costBasisUsd: costOut });
        continue;
      }
      const out = fromIn ? exit(event.from, event.value) : { knownOut: 0n, costOut: 0n };
      if (!toIn) continue;
      const recipient = of(event.to);
      recipient.balance += event.value;
      if (selfTransfer) {
        // A linked wallet: the cost and the unknown part move with the shares, the group's total does not change.
        recipient.costBasisUsd += out.costOut;
        recipient.unknownCostShares += event.value - out.knownOut;
        transfers.push({ transferId: event.transferId, selfTransfer: true, costBasisUsd: out.costOut });
        continue;
      }
      const price = declaredPrice(event.txHash, event.to);
      if (price === undefined) {
        recipient.unknownCostShares += event.value;
        transfers.push({ transferId: event.transferId, selfTransfer: false, costBasisUsd: null });
      } else {
        const cost = (price * event.value) / E18;
        recipient.costBasisUsd += cost;
        transfers.push({ transferId: event.transferId, selfTransfer: false, costBasisUsd: cost });
      }
    }
  }

  // Every wallet of the group, at zero when no event touched its cost: recomputing must overwrite a row whose events a
  // reorg removed, and a replay must write the same rows.
  const wallets = new Map<string, WalletCost>();
  for (const user of group) {
    const wallet = state.get(user);
    wallets.set(user, { costBasisUsd: wallet?.costBasisUsd ?? 0n, unknownCostShares: wallet?.unknownCostShares ?? 0n, realizedPnlUsd: wallet?.realizedPnlUsd ?? 0n });
  }
  return { wallets, transfers };
}

/**
 * First key of the advisory locks of the personal costs ("oam" in ASCII); the second key is the chain id.
 * pg_advisory_xact_lock(int, int) has its own key space, apart from the single-bigint locks.
 */
const COST_LOCK_NAMESPACE = 0x6f616d;

/**
 * Takes the transaction-level advisory lock of the personal costs of each chain, in ascending order (db.md, "Costo
 * delle posizioni", "Concorrenza"). Who recomputes PositionCost or TransferCost, or changes what they are computed from
 * (WalletLink, TransferCostDeclaration), holds the lock of the chain first: without it the indexer could read the wallet
 * groups, wait on a row the API is writing, and then overwrite the API's result with costs of the old groups.
 * The indexer takes the lock of its chain as the first statement of a block or rollback transaction; the API takes the
 * locks of every chain a write touches before reading anything. The order makes a deadlock impossible: the indexer
 * holds one lock, the API takes its own in ascending order. Released at commit or rollback; taking it again in the same
 * transaction is free. Outside a transaction it is released at once: always call it inside one.
 */
export async function lockPersonalCosts(db: Prisma.TransactionClient, chainIds: Iterable<number>): Promise<void> {
  for (const chainId of [...new Set(chainIds)].sort((a, b) => a - b)) {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(${COST_LOCK_NAMESPACE}::int, ${chainId}::int)`;
  }
}

const big = (value: { toFixed: () => string } | null): bigint => (value === null ? 0n : BigInt(value.toFixed()));

/** The wallets of the group of `wallet`: its WalletLink group, or itself alone. Lowercase. */
export async function walletGroupOf(db: Prisma.TransactionClient, wallet: string): Promise<string[]> {
  const address = wallet.toLowerCase();
  const link = await db.walletLink.findUnique({ where: { address }, select: { groupId: true } });
  if (link === null) return [address];
  const members = await db.walletLink.findMany({ where: { groupId: link.groupId }, select: { address: true }, orderBy: { address: "asc" } });
  return members.map((row) => row.address);
}

/**
 * Recomputes PositionCost of every wallet of the group that has a Position in the Index (at zero when no event touched
 * its cost, so a row left by events a reorg removed is overwritten), and TransferCost of every
 * transfer between users received by the group, from Trade, ShareTransfer, WalletLink and TransferCostDeclaration.
 * Call it inside the transaction that wrote the rows it reads.
 * @param wallets The wallets of one group (walletGroupOf), lowercase.
 */
export async function recomputeGroupCosts(db: Prisma.TransactionClient, chainId: number, indexAddress: string, wallets: readonly string[]): Promise<void> {
  const index = indexAddress.toLowerCase();
  const group = new Set(wallets.map((w) => w.toLowerCase()));
  const users = [...group];
  const where = { chainId, indexAddress: index };

  const [trades, transfers, declarations] = await Promise.all([
    db.trade.findMany({ where: { ...where, user: { in: users } }, orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }] }),
    db.shareTransfer.findMany({
      where: { ...where, from: { not: ZERO_ADDRESS }, to: { not: ZERO_ADDRESS }, OR: [{ from: { in: users } }, { to: { in: users } }] },
      orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }],
    }),
    db.transferCostDeclaration.findMany({ where: { ...where, recipient: { in: users } } }),
  ]);

  type Positioned = CostEvent & { blockNumber: bigint; logIndex: number };
  const events: Positioned[] = [
    ...trades.map((t): Positioned => {
      const at = { blockNumber: t.blockNumber, logIndex: t.logIndex, user: t.user, shares: big(t.shares) };
      if (t.kind === "SEED") return { ...at, kind: "SEED", seedUsd: big(t.asset0UsdValue) + big(t.asset1UsdValue) };
      if (t.kind === "MINT") return { ...at, kind: "MINT", usdcIn: big(t.usdcAmount) };
      return { ...at, kind: "REDEEM", usdcOut: big(t.usdcAmount) };
    }),
    ...transfers.map((t): Positioned => ({ kind: "TRANSFER", blockNumber: t.blockNumber, logIndex: t.logIndex, transferId: t.id, from: t.from, to: t.to, value: big(t.value), txHash: t.txHash })),
  ].sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));

  const prices = new Map(declarations.map((d) => [`${d.txHash}:${d.recipient}`, big(d.pricePerShareUsd)]));
  const costs = computeGroupCosts(group, events, (txHash, recipient) => prices.get(`${txHash}:${recipient}`));

  const positions = new Set((await db.position.findMany({ where: { ...where, user: { in: users } }, select: { user: true } })).map((p) => p.user));
  for (const [user, cost] of costs.wallets) {
    if (!positions.has(user)) continue;
    const values = { costBasisUsd: cost.costBasisUsd.toString(), unknownCostShares: cost.unknownCostShares.toString(), realizedPnlUsd: cost.realizedPnlUsd.toString() };
    await db.positionCost.upsert({ where: { chainId_indexAddress_user: { chainId, indexAddress: index, user } }, create: { chainId, indexAddress: index, user, ...values }, update: values });
  }
  for (const row of costs.transfers) {
    const values = { selfTransfer: row.selfTransfer, costBasisUsd: row.costBasisUsd?.toString() ?? null };
    await db.transferCost.upsert({ where: { transferId: row.transferId }, create: { transferId: row.transferId, ...values }, update: values });
  }
}

/**
 * recomputeGroupCosts for the groups of `users` in an Index, each group once even when several of its wallets are in
 * the list. What the indexer calls after a block and after a reorg, and the API after a link or a declaration changes.
 */
export async function recomputeCostsOfUsers(db: Prisma.TransactionClient, chainId: number, indexAddress: string, users: Iterable<string>): Promise<void> {
  // Already held by the indexer and the API at this point; taken again for any other caller (free when held).
  await lockPersonalCosts(db, [chainId]);
  const done = new Set<string>();
  for (const user of users) {
    if (done.has(user.toLowerCase())) continue;
    const group = await walletGroupOf(db, user);
    for (const wallet of group) done.add(wallet);
    await recomputeGroupCosts(db, chainId, indexAddress, group);
  }
}
