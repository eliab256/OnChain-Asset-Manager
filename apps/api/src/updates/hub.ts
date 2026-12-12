// The SSE streams of one API instance and what they receive (api.md §12). The indexer's notices of a chain are
// handled one at a time; notices that arrive meanwhile are merged into one range of blocks, read once from the DB and
// sent to every stream of the chain: block and index to all, position and notification only to the streams whose
// session (read again at every range) has the wallet in its group. The hub keeps only the open streams and where each
// chain got to: nothing that an answer depends on.
import type { BlockNotification, PrismaClient } from "@oam/db";
import { errorFields, logger } from "@oam/node-utils";
import { NETWORK_ROUTE_FACTOR } from "../http/rateLimit.js";

/** One open SSE stream. */
export type UpdateStream = {
  chainId: number;
  /** clientKey of the request, for the per-client limit. */
  client: string;
  /** networkKey of the request (IPv6 /48), undefined for IPv4: a /48 counts NETWORK_ROUTE_FACTOR clients. */
  network: string | undefined;
  /** SHA-256 of the session token at the opening, if any: the session is checked again at every range. */
  tokenHash: string | undefined;
  /** Writes one event (event + data lines). */
  send: (event: UpdateEvent, data: Record<string, unknown>) => void;
  /** Ends the response: the browser reconnects. */
  close: () => void;
};

export type UpdateEvent = "block" | "index" | "position" | "notification";

export type StreamLimits = {
  /** Open streams of one client on this instance (SSE_MAX_PER_CLIENT). */
  perClient: number;
  /** Open streams on this instance (SSE_MAX_CONNECTIONS). */
  total: number;
};

export const DEFAULT_STREAM_LIMITS: StreamLimits = { perClient: 5, total: 1000 };

type ChainState = {
  /** Last block sent, or null before the first range (and after the LISTEN connection came back). */
  lastHandled: bigint | null;
  /** Blocks notified and not handled yet: the lowest and the highest. */
  pending: { min: bigint; max: bigint } | null;
  running: boolean;
};

/** Personal events of a range, before the session filter. */
type Personal = { event: "position" | "notification"; owner: string; data: Record<string, unknown> }[];

export class UpdatesHub {
  private readonly streams = new Set<UpdateStream>();
  private readonly chains = new Map<number, ChainState>();
  private readonly idle = new Set<() => void>();
  /** Whether the LISTEN connection is open: without it a new stream would never receive anything. */
  private listening = false;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly limits: StreamLimits = DEFAULT_STREAM_LIMITS,
    private readonly now: () => Date = () => new Date(),
  ) {}

  get available(): boolean {
    return this.listening;
  }

  /** Streams open now (metrics and tests). */
  get size(): number {
    return this.streams.size;
  }

  /**
   * Registers a stream if the limits allow it.
   * @returns "ok", or the limit that refused it.
   */
  open(stream: UpdateStream): "ok" | "client" | "network" | "total" {
    if (this.streams.size >= this.limits.total) return "total";
    let ofClient = 0;
    let ofNetwork = 0;
    for (const other of this.streams) {
      if (other.client === stream.client) ofClient += 1;
      if (stream.network !== undefined && other.network === stream.network) ofNetwork += 1;
    }
    if (ofClient >= this.limits.perClient) return "client";
    if (ofNetwork >= this.limits.perClient * NETWORK_ROUTE_FACTOR) return "network";
    this.streams.add(stream);
    return "ok";
  }

  /** Forgets a stream (its connection closed). */
  remove(stream: UpdateStream): void {
    this.streams.delete(stream);
  }

  /** Ends every stream: shutdown, or the LISTEN connection lost. */
  closeAll(): void {
    for (const stream of [...this.streams]) {
      this.streams.delete(stream);
      stream.close();
    }
  }

  /**
   * The state of the LISTEN connection. Lost: every stream ends (the browsers reconnect and read the state again) and
   * the chains forget where they got to, because the notices of the outage are gone.
   */
  setListening(listening: boolean): void {
    this.listening = listening;
    if (listening) return;
    this.closeAll();
    for (const state of this.chains.values()) {
      state.lastHandled = null;
      state.pending = null;
    }
  }

  /** A notice of the indexer: queued, and handled as soon as the chain's previous range is done. */
  notify(notice: BlockNotification): void {
    const state = this.stateOf(notice.chainId);
    const block = notice.blockNumber;
    state.pending = state.pending === null ? { min: block, max: block } : { min: block < state.pending.min ? block : state.pending.min, max: block > state.pending.max ? block : state.pending.max };
    if (!state.running) void this.drain(notice.chainId, state);
  }

  /** Resolves when no chain has a range running or pending (tests). */
  whenIdle(): Promise<void> {
    if (![...this.chains.values()].some((state) => state.running)) return Promise.resolve();
    return new Promise((resolve) => this.idle.add(resolve));
  }

  private stateOf(chainId: number): ChainState {
    let state = this.chains.get(chainId);
    if (state === undefined) {
      state = { lastHandled: null, pending: null, running: false };
      this.chains.set(chainId, state);
    }
    return state;
  }

  private async drain(chainId: number, state: ChainState): Promise<void> {
    state.running = true;
    try {
      while (state.pending !== null) {
        const { min, max } = state.pending;
        state.pending = null;
        // Blocks not after the last one sent are blocks written again after a reorg: from just before the lowest.
        const from = state.lastHandled === null || min <= state.lastHandled ? min - 1n : state.lastHandled;
        state.lastHandled = max;
        const streams = [...this.streams].filter((stream) => stream.chainId === chainId);
        if (streams.length === 0) continue;
        try {
          await this.sendRange(chainId, from, max, streams);
        } catch (error) {
          // The streams miss this range: their next event, or a reconnection, brings them back to the DB's state.
          logger.warn("updates: range not sent", { chainId, from: from.toString(), to: max.toString(), ...errorFields(error) });
        }
      }
    } finally {
      state.running = false;
      if (![...this.chains.values()].some((other) => other.running)) {
        for (const resolve of this.idle) resolve();
        this.idle.clear();
      }
    }
  }

  /** Reads the changes of the blocks (from, to] and sends them. */
  private async sendRange(chainId: number, from: bigint, to: bigint, streams: UpdateStream[]): Promise<void> {
    const range = { gt: from, lte: to };
    const withSession = streams.filter((stream) => stream.tokenHash !== undefined);
    // The groups first: positions and notifications are read only for their wallets (point 6 of the fourth review).
    const groups = withSession.length === 0 ? new Map<string, Set<string>>() : await this.groupsOf(withSession);
    const wallets = [...new Set([...groups.values()].flatMap((group) => [...group]))];
    const [indexes, navs, positions, notifications] = await Promise.all([
      this.prisma.index.findMany({ where: { chainId, updatedBlock: range }, select: { address: true, updatedBlock: true } }),
      this.prisma.navSnapshot.findMany({ where: { chainId, blockNumber: range }, select: { indexAddress: true, blockNumber: true } }),
      wallets.length === 0 ? [] : this.prisma.position.findMany({ where: { chainId, updatedBlock: range, user: { in: wallets } }, select: { indexAddress: true, user: true, updatedBlock: true } }),
      wallets.length === 0
        ? []
        : this.prisma.notification.findMany({ where: { chainId, blockNumber: range, recipient: { in: wallets } }, select: { type: true, dedupKey: true, recipient: true, blockNumber: true } }),
    ]);

    // The last block of each Index in the range, from its own events or from a NAV moved by a price.
    const changed = new Map<string, bigint>();
    for (const [address, block] of [...indexes.map((i) => [i.address, i.updatedBlock] as const), ...navs.map((n) => [n.indexAddress, n.blockNumber] as const)]) {
      const seen = changed.get(address);
      if (seen === undefined || block > seen) changed.set(address, block);
    }
    const personal: Personal = [
      ...positions.map((p) => ({ event: "position" as const, owner: p.user, data: { chainId, index: p.indexAddress, address: p.user, blockNumber: p.updatedBlock.toString() } })),
      ...notifications.map((n) => ({
        event: "notification" as const,
        owner: n.recipient,
        data: { chainId, type: n.type, dedupKey: n.dedupKey, recipient: n.recipient, blockNumber: n.blockNumber?.toString() ?? null },
      })),
    ];

    for (const stream of streams) {
      stream.send("block", { chainId, blockNumber: to.toString() });
      for (const [index, block] of changed) stream.send("index", { chainId, index, blockNumber: block.toString() });
      const group = stream.tokenHash === undefined ? undefined : groups.get(stream.tokenHash);
      if (group === undefined) continue;
      for (const item of personal) if (group.has(item.owner)) stream.send(item.event, item.data);
    }
  }

  /**
   * The wallet group of each valid session among the streams, by token hash, read now: a session revoked, expired or
   * whose wallet was unlinked loses its personal events at once (api.md §12).
   */
  private async groupsOf(streams: UpdateStream[]): Promise<Map<string, Set<string>>> {
    const hashes = [...new Set(streams.map((stream) => stream.tokenHash).filter((hash): hash is string => hash !== undefined))];
    const sessions = await this.prisma.session.findMany({ where: { tokenHash: { in: hashes }, revokedAt: null, expiresAt: { gt: this.now() } }, select: { tokenHash: true, address: true } });
    const addresses = [...new Set(sessions.map((session) => session.address))];
    const links = await this.prisma.walletLink.findMany({ where: { address: { in: addresses } }, select: { address: true, groupId: true } });
    const members = links.length === 0 ? [] : await this.prisma.walletLink.findMany({ where: { groupId: { in: [...new Set(links.map((link) => link.groupId))] } }, select: { address: true, groupId: true } });
    const byGroup = new Map<bigint, Set<string>>();
    for (const member of members) {
      const set = byGroup.get(member.groupId) ?? new Set<string>();
      set.add(member.address);
      byGroup.set(member.groupId, set);
    }
    const groupOf = new Map(links.map((link) => [link.address, link.groupId]));
    const result = new Map<string, Set<string>>();
    for (const session of sessions) {
      const groupId = groupOf.get(session.address);
      result.set(session.tokenHash, groupId === undefined ? new Set([session.address]) : (byGroup.get(groupId) ?? new Set([session.address])));
    }
    return result;
  }
}
