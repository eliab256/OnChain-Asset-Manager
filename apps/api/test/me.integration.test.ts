// Personal data of a session (roadmap step 11) on oam_test with rows written through Prisma: getUserPositions with and
// without access, the notifications of a wallet group, markNotificationsRead, the pending transfer costs and the linked
// wallets. Sessions are Session rows with a known token, sent as the cookie: the SIWE flow is in session.anvil.
import type { NotificationType, Prisma } from "@oam/db";
import { describe, expect, it } from "vitest";
import { hashToken, SESSION_COOKIE } from "../src/http/session.js";
import { allPages, FRONTEND, useApp } from "./helpers/app.js";
import { useTestDatabase } from "./helpers/db.js";
import { numberPaths } from "./helpers/json.js";
import { address, at, CHAIN, createIndex, createSnapshot, setHead, txHash } from "./helpers/rows.js";

const E18 = 10n ** 18n;
const W1 = address(0x101);
const W2 = address(0x102);
const STRANGER = address(0x1ff);
const INDEX_A = address(0xa001);
const INDEX_B = address(0xb001);

describe("personal data of a session", () => {
  const db = useTestDatabase();
  const { get, request } = useApp(db);

  /** A valid session of `wallet` and the Cookie header that carries it. */
  async function login(wallet: string): Promise<string> {
    const token = `${wallet.slice(2, 45).padEnd(43, "x")}`.slice(0, 43);
    await db().session.create({
      data: { tokenHash: hashToken(token), address: wallet, chainId: CHAIN, issuedAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000), lastSeenAt: new Date() },
    });
    return `${SESSION_COOKIE}=${token}`;
  }

  async function link(...wallets: string[]): Promise<void> {
    const group = await db().walletGroup.create({ data: {} });
    await db().walletLink.createMany({ data: wallets.map((w) => ({ address: w, groupId: group.id, signature: "0x", linkedAt: at(1_000) })) });
  }

  async function authGet<T = Record<string, unknown>>(path: string, cookie: string, expected = 200): Promise<T> {
    const res = await request(path, { headers: { cookie } });
    const body = (await res.json()) as T;
    expect(res.status, `${path}: ${JSON.stringify(body)}`).toBe(expected);
    return body;
  }

  async function position(index: string, user: string, balance: bigint, cost?: { costBasisUsd: bigint; unknownCostShares: bigint; realizedPnlUsd: bigint }): Promise<void> {
    await db().position.create({ data: { chainId: CHAIN, indexAddress: index, user, balance: balance.toString(), updatedBlock: 1n } });
    if (cost === undefined) return;
    await db().positionCost.create({
      data: {
        chainId: CHAIN,
        indexAddress: index,
        user,
        costBasisUsd: cost.costBasisUsd.toString(),
        unknownCostShares: cost.unknownCostShares.toString(),
        realizedPnlUsd: cost.realizedPnlUsd.toString(),
      },
    });
  }

  describe("GET /v1/{chainId}/users/{address}/positions", () => {
    type Answer = { data: { personal: Record<string, unknown> | null }; meta: { access: string } };

    /**
     * W1 and W2 linked. Index A at 1.5 USD per share: W1 holds 10 shares, 2 of them without a known cost; W2 holds 4.
     * Index B has no NavSnapshot. Created first, A comes first.
     */
    async function seed(): Promise<void> {
      await createIndex(db(), { address: INDEX_A, createdBlock: 1n });
      await createIndex(db(), { address: INDEX_B, createdBlock: 2n });
      await createSnapshot(db(), INDEX_A, 5n, at(5), { sharePriceUsd: ((3n * E18) / 2n).toString() });
      await position(INDEX_A, W1, 10n * E18, { costBasisUsd: 8n * E18, unknownCostShares: 2n * E18, realizedPnlUsd: E18 });
      await position(INDEX_A, W2, 4n * E18, { costBasisUsd: 6n * E18, unknownCostShares: 0n, realizedPnlUsd: -E18 });
      await position(INDEX_B, W2, 3n * E18, { costBasisUsd: 2n * E18, unknownCostShares: 0n, realizedPnlUsd: 0n });
      await link(W1, W2);
    }

    it("keeps personal null without a session and for a session outside the group", async () => {
      await seed();
      const stranger = await login(STRANGER);

      const anonymous = await get<Answer>(`/v1/${CHAIN}/users/${W1}/positions`);
      const outsider = await authGet<Answer>(`/v1/${CHAIN}/users/${W1}/positions`, stranger);

      for (const answer of [anonymous, outsider]) {
        expect(answer.data.personal).toBeNull();
        expect(answer.meta.access).toBe("public");
      }
    });

    it("gives the group's cost and PnL to a session of another wallet of the group, wallet by wallet and in total", async () => {
      await seed();
      const cookie = await login(W2);

      const answer = await authGet<Answer>(`/v1/${CHAIN}/users/${W1}/positions`, cookie);

      expect(answer.meta.access).toBe("owner");
      const personal = answer.data.personal as { wallets: string[]; positions: Record<string, unknown>[]; totals: Record<string, unknown>[] };
      expect(personal.wallets).toEqual([W1, W2]);
      expect(personal.positions.map((p) => [p.index, p.wallet])).toEqual([
        [INDEX_A, W1],
        [INDEX_A, W2],
        [INDEX_B, W2],
      ]);
      // W1: value 10 × 1.5 = 15; unrealized (10 − 2) × 1.5 − 8 = 4; pnl 1 + 4 = 5; partial (2 shares without cost).
      expect(personal.positions[0]).toEqual({
        wallet: W1,
        index: INDEX_A,
        balance: (10n * E18).toString(),
        costBasisUsd: (8n * E18).toString(),
        unknownCostShares: (2n * E18).toString(),
        realizedPnlUsd: E18.toString(),
        valueUsd: (15n * E18).toString(),
        unrealizedPnlUsd: (4n * E18).toString(),
        pnlUsd: (5n * E18).toString(),
        partial: true,
      });
      // W2: value 6, unrealized 6 − 6 = 0, pnl −1.
      expect(personal.positions[1]).toMatchObject({ valueUsd: (6n * E18).toString(), unrealizedPnlUsd: "0", pnlUsd: (-E18).toString(), partial: false });
      // B has no price: no value and no unrealized PnL, the realized part stays.
      expect(personal.positions[2]).toMatchObject({ valueUsd: null, unrealizedPnlUsd: null, pnlUsd: null, realizedPnlUsd: "0" });
      expect(personal.totals).toEqual([
        {
          index: INDEX_A,
          balance: (14n * E18).toString(),
          costBasisUsd: (14n * E18).toString(),
          unknownCostShares: (2n * E18).toString(),
          realizedPnlUsd: "0",
          valueUsd: (21n * E18).toString(),
          unrealizedPnlUsd: (4n * E18).toString(),
          pnlUsd: (4n * E18).toString(),
          partial: true,
        },
        expect.objectContaining({ index: INDEX_B, balance: (3n * E18).toString(), valueUsd: null, pnlUsd: null }),
      ]);
      expect(numberPaths(answer)).toEqual(["meta.chainId"]);
    });

    it("gives a wallet without links its own data, and takes the group's away as soon as the link is removed", async () => {
      await seed();
      const cookie = await login(W2);
      await db().walletLink.delete({ where: { address: W1 } });

      const other = await authGet<Answer>(`/v1/${CHAIN}/users/${W1}/positions`, cookie);
      const own = await authGet<Answer>(`/v1/${CHAIN}/users/${W2}/positions`, cookie);

      expect(other.data.personal).toBeNull();
      expect(own.meta.access).toBe("owner");
      expect((own.data.personal as { wallets: string[] }).wallets).toEqual([W2]);
    });
  });

  describe("notifications", () => {
    type Group = { type: string; dedupKey: string; count: number; recipients: string[]; read: boolean; blockNumber: string | null; payload: Record<string, unknown> };
    type Page = { data: Group[]; page: { nextCursor: string | null } };

    async function notify(recipient: string, type: NotificationType, dedupKey: string, block: bigint | null, payload: Prisma.InputJsonValue, extra: { chainId?: number; read?: boolean } = {}): Promise<void> {
      await db().notification.create({
        data: {
          chainId: extra.chainId ?? CHAIN,
          recipient,
          type,
          dedupKey,
          payload,
          blockNumber: block,
          txHash: block === null ? null : txHash(),
          read: extra.read ?? false,
          createdAt: at(Number(block ?? 900n)),
        },
      });
    }

    const trade = (shares: string) => ({ type: "TRADE_CONFIRMED", kind: "MINT", shares, usdcAmount: "100", feeAmount: "1" });
    const received = (from: string) => ({ type: "SHARES_RECEIVED", from, shares: "5" });

    /** A notification of both wallets of the group, one of W1 alone, a stale feed, and two SHARES_RECEIVED. */
    async function seed(): Promise<void> {
      await link(W1, W2);
      await notify(W1, "REBALANCE_EXECUTED", "0xaa:1", 10n, { type: "REBALANCE_EXECUTED", origin: "DIRECT" });
      await notify(W2, "REBALANCE_EXECUTED", "0xaa:1", 10n, { type: "REBALANCE_EXECUTED", origin: "DIRECT" }, { read: true });
      await notify(W1, "TRADE_CONFIRMED", "0xbb:0", 12n, trade("7"));
      await notify(W1, "PRICE_FEED_STALE", `stale:${INDEX_A}:5`, 11n, { type: "PRICE_FEED_STALE", asset: INDEX_A, feed: INDEX_B, lastUpdatedAt: 5, maxDelay: 3600 });
      // From the other wallet of the group: left out. From a stranger: kept.
      await notify(W2, "SHARES_RECEIVED", "0xcc:0", 13n, received(W1));
      await notify(W2, "SHARES_RECEIVED", "0xdd:0", 14n, received(STRANGER));
      // Another chain, and a wallet outside the group: never shown.
      await notify(W1, "TRADE_CONFIRMED", "0xee:0", 15n, trade("1"), { chainId: 31338 });
      await notify(STRANGER, "TRADE_CONFIRMED", "0xff:0", 16n, trade("1"));
    }

    it("answers 401 without a session", async () => {
      const body = await get<{ code: string }>(`/v1/${CHAIN}/me/notifications`, 401);
      expect(body.code).toBe("SESSION_REQUIRED");
    });

    it("groups the rows of the group's wallets by (type, dedupKey), newest block first, without internal transfers", async () => {
      await seed();
      const cookie = await login(W1);

      const page = await authGet<Page>(`/v1/${CHAIN}/me/notifications`, cookie);

      expect(page.data.map((g) => [g.type, g.dedupKey])).toEqual([
        ["SHARES_RECEIVED", "0xdd:0"],
        ["TRADE_CONFIRMED", "0xbb:0"],
        ["PRICE_FEED_STALE", `stale:${INDEX_A}:5`],
        ["REBALANCE_EXECUTED", "0xaa:1"],
      ]);
      const rebalance = page.data[3];
      expect(rebalance).toMatchObject({ count: 2, recipients: [W1, W2], read: false, blockNumber: "10", payload: { type: "REBALANCE_EXECUTED", origin: "DIRECT" } });
      expect(page.data[0]?.payload).toEqual(received(STRANGER));
      expect(page.page.nextCursor).toBeNull();
    });

    it("never splits a group across pages and filters the unread ones", async () => {
      await seed();
      const cookie = await login(W2);
      const pageGet = (path: string) => authGet<Page>(path, cookie);

      const all = await allPages(pageGet, `/v1/${CHAIN}/me/notifications`, 1);
      const unread = await allPages(pageGet, `/v1/${CHAIN}/me/notifications?unread=true`, 2);

      expect(all.map((g) => g.dedupKey)).toEqual(["0xdd:0", "0xbb:0", `stale:${INDEX_A}:5`, "0xaa:1"]);
      expect(all.find((g) => g.dedupKey === "0xaa:1")?.count).toBe(2);
      expect(unread).toHaveLength(4);

      await db().notification.updateMany({ where: { dedupKey: "0xaa:1" }, data: { read: true } });
      const after = await allPages(pageGet, `/v1/${CHAIN}/me/notifications?unread=true`, 2);
      expect(after.map((g) => g.dedupKey)).toEqual(["0xdd:0", "0xbb:0", `stale:${INDEX_A}:5`]);
    });

    it("refuses a cursor of another filter", async () => {
      await seed();
      const cookie = await login(W1);
      const first = await authGet<Page>(`/v1/${CHAIN}/me/notifications?limit=1`, cookie);

      const body = await authGet<{ code: string }>(`/v1/${CHAIN}/me/notifications?limit=1&unread=true&cursor=${first.page.nextCursor ?? ""}`, cookie, 400);

      expect(body.code).toBe("INVALID_CURSOR");
    });

    describe("POST /v1/{chainId}/me/notifications/read", () => {
      const path = `/v1/${CHAIN}/me/notifications/read`;
      // origin null sends no Origin header (undefined would take the default).
      const post = (cookie: string | undefined, body: unknown, origin: string | null = FRONTEND) =>
        request(path, {
          method: "POST",
          headers: { "content-type": "application/json", ...(cookie === undefined ? {} : { cookie }), ...(origin === null ? {} : { origin }) },
          body: JSON.stringify(body),
        });

      it("marks the pair for every wallet of the group, with readAt, and counts only the rows it changed", async () => {
        await seed();
        const cookie = await login(W1);

        const res = await post(cookie, { items: [{ type: "REBALANCE_EXECUTED", dedupKey: "0xaa:1" }, { type: "TRADE_CONFIRMED", dedupKey: "0xbb:0" }, { type: "TRADE_CONFIRMED", dedupKey: "0x00:0" }] });

        expect(res.status).toBe(200);
        // W2's rebalance row was already read: W1's rebalance and W1's trade only.
        expect(((await res.json()) as { data: unknown }).data).toEqual({ updated: 2 });
        const rows = await db().notification.findMany({ where: { dedupKey: { in: ["0xaa:1", "0xbb:0"] } }, orderBy: [{ recipient: "asc" }, { dedupKey: "asc" }] });
        expect(rows.every((row) => row.read)).toBe(true);
        expect(rows.filter((row) => row.readAt !== null).map((row) => [row.recipient, row.dedupKey])).toEqual([
          [W1, "0xaa:1"],
          [W1, "0xbb:0"],
        ]);
        // The stranger's and the other chain's rows are untouched.
        expect(await db().notification.count({ where: { read: true, recipient: { notIn: [W1, W2] } } })).toBe(0);
      });

      it("refuses a missing Origin, a missing session and an empty list", async () => {
        const cookie = await login(W1);
        const pair = { items: [{ type: "TRADE_CONFIRMED", dedupKey: "0xbb:0" }] };

        expect((await post(cookie, pair, null)).status).toBe(403);
        expect((await post(undefined, pair)).status).toBe(401);
        expect((await post(cookie, { items: [] })).status).toBe(400);
        expect((await post(cookie, { items: Array.from({ length: 101 }, (_, i) => ({ type: "TRADE_CONFIRMED", dedupKey: `0x${i}:0` })) })).status).toBe(400);
      });
    });
  });

  describe("GET /v1/{chainId}/me/transfer-costs/pending", () => {
    async function transfer(from: string, to: string, block: bigint, cost: { selfTransfer: boolean; costBasisUsd: bigint | null } | null): Promise<void> {
      const row = await db().shareTransfer.create({
        data: { chainId: CHAIN, indexAddress: INDEX_A, from, to, value: "5", blockNumber: block, txHash: txHash(), logIndex: 0, timestamp: at(Number(block)) },
      });
      if (cost !== null) await db().transferCost.create({ data: { transferId: row.id, selfTransfer: cost.selfTransfer, costBasisUsd: cost.costBasisUsd?.toString() ?? null } });
    }

    it("lists the transfers from other people to the group still without a price, newest first", async () => {
      await createIndex(db(), { address: INDEX_A });
      await link(W1, W2);
      await transfer(STRANGER, W1, 10n, { selfTransfer: false, costBasisUsd: null });
      await transfer(STRANGER, W2, 11n, { selfTransfer: false, costBasisUsd: null });
      await transfer(STRANGER, W2, 12n, { selfTransfer: false, costBasisUsd: E18 });
      await transfer(W1, W2, 13n, { selfTransfer: true, costBasisUsd: null });
      await transfer(W1, STRANGER, 14n, { selfTransfer: false, costBasisUsd: null });
      await setHead(db(), 14n, 14);
      const cookie = await login(W1);

      const body = await authGet<{ data: Record<string, unknown>[] }>(`/v1/${CHAIN}/me/transfer-costs/pending`, cookie);

      expect(body.data.map((t) => [t.to, t.blockNumber])).toEqual([
        [W2, "11"],
        [W1, "10"],
      ]);
      expect(body.data[0]).toMatchObject({ index: INDEX_A, from: STRANGER, value: "5", logIndex: 0 });
      expect(await get<{ code: string }>(`/v1/${CHAIN}/me/transfer-costs/pending`, 401)).toMatchObject({ code: "SESSION_REQUIRED" });
    });
  });

  describe("GET /v1/me/wallets", () => {
    it("answers the session's wallet alone without links, and the whole group with them", async () => {
      const alone = await login(STRANGER);
      await link(W2, W1);
      const linked = await login(W2);

      expect((await authGet<{ data: unknown }>("/v1/me/wallets", alone)).data).toEqual({ wallets: [{ address: STRANGER, linkedAt: null }] });
      expect((await authGet<{ data: unknown }>("/v1/me/wallets", linked)).data).toEqual({
        wallets: [
          { address: W1, linkedAt: at(1_000).toISOString() },
          { address: W2, linkedAt: at(1_000).toISOString() },
        ],
      });
      expect((await get<{ code: string }>("/v1/me/wallets", 401)).code).toBe("SESSION_REQUIRED");
    });
  });
});
