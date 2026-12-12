// Writes of the personal data (roadmap step 12, api.md §10) on oam_test with rows written through Prisma: linkWallets
// with real EIP-712 signatures of local accounts, unlinkWallet, declareTransferCost, and the costs recomputed in the same
// transaction by recomputeCostsOfUsers of @oam/db. The chain rows are a mint of W1, a transfer W1 → W2 and a transfer
// BOB → W2; the starting costs are computed by the same function, as the indexer would have written them.
import { lockPersonalCosts, recomputeCostsOfUsers } from "@oam/db";
import { buildDeclareTransferCostTypedData, buildLinkWalletsTypedData } from "@oam/sdk";
import { keccak256, toHex, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { hashToken, SESSION_COOKIE } from "../src/http/session.js";
import { FRONTEND, useApp } from "./helpers/app.js";
import { useTestDatabase } from "./helpers/db.js";
import { numberPaths } from "./helpers/json.js";
import { address, at, CHAIN, createIndex, createTrade } from "./helpers/rows.js";

const E18 = 10n ** 18n;
const INDEX = address(0xa001);
const account = (label: string): PrivateKeyAccount => privateKeyToAccount(keccak256(toHex(label)));
const W1 = account("wallet one");
const W2 = account("wallet two");
const W3 = account("wallet three");
const W4 = account("wallet four");
const BOB = account("bob");
const lower = (a: PrivateKeyAccount): `0x${string}` => a.address.toLowerCase() as `0x${string}`;
const TX_SELF: Hex = `0x${"51".repeat(32)}`;
const TX_BOB: Hex = `0x${"b0".repeat(32)}`;

const nowSeconds = (): bigint => BigInt(Math.floor(Date.now() / 1000));

describe("writes of the personal data", () => {
  const db = useTestDatabase();
  const { request } = useApp(db);

  /** A valid session of `wallet` and the Cookie header that carries it. */
  async function login(wallet: PrivateKeyAccount): Promise<string> {
    const token = keccak256(toHex(`token ${wallet.address}`)).slice(2, 45);
    await db().session.create({
      data: { tokenHash: hashToken(token), address: lower(wallet), chainId: CHAIN, issuedAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000), lastSeenAt: new Date() },
    });
    return `${SESSION_COOKIE}=${token}`;
  }

  /** A JSON request with the front-end's Origin; `cookie` for the session routes. */
  async function send<T = Record<string, unknown>>(method: string, path: string, body: unknown, expected: number, cookie?: string): Promise<T> {
    const res = await request(path, {
      method,
      headers: { "content-type": "application/json", origin: FRONTEND, ...(cookie === undefined ? {} : { cookie }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await res.json()) as T;
    expect(res.status, `${method} ${path}: ${JSON.stringify(json)}`).toBe(expected);
    return json;
  }

  /** The body of linkWallets, each wallet signing the SDK's message; `order` only changes the order of the body. */
  async function linkBody(a: PrivateKeyAccount, b: PrivateKeyAccount, deadline = nowSeconds() + 600n, signers: [PrivateKeyAccount, PrivateKeyAccount] = [a, b]) {
    const typedData = buildLinkWalletsTypedData({ walletA: a.address, walletB: b.address, deadline, nowSeconds: deadline - 1n });
    return {
      wallets: [
        { address: a.address, signature: await signers[0].signTypedData(typedData) },
        { address: b.address, signature: await signers[1].signTypedData(typedData) },
      ],
      deadline: deadline.toString(),
    };
  }

  /** A group written directly, as a previous linkWallets would have. */
  async function group(...wallets: PrivateKeyAccount[]): Promise<void> {
    const row = await db().walletGroup.create({ data: {} });
    await db().walletLink.createMany({ data: wallets.map((w) => ({ address: lower(w), groupId: row.id, signature: "0x", linkedAt: at(1_000) })) });
  }

  async function transfer(from: PrivateKeyAccount, to: PrivateKeyAccount, value: bigint, tx: Hex, blockNumber: bigint): Promise<void> {
    await db().shareTransfer.create({ data: { chainId: CHAIN, indexAddress: INDEX, from: lower(from), to: lower(to), value: value.toString(), txHash: tx, logIndex: 0, blockNumber, timestamp: at(Number(blockNumber)) } });
  }

  /**
   * W1 mints 10 shares for 100 USDC, sends 4 to W2 (TX_SELF), BOB mints 5 and sends 2 to W2 (TX_BOB). Then the costs as
   * the indexer writes them, with the groups of the moment.
   */
  async function seed(): Promise<void> {
    await createIndex(db(), { address: INDEX });
    await createTrade(db(), INDEX, lower(W1), { blockNumber: 2n, timestamp: at(2) }, { shares: (10n * E18).toString(), usdcAmount: (100n * 10n ** 6n).toString() });
    await createTrade(db(), INDEX, lower(BOB), { blockNumber: 2n, logIndex: 1, timestamp: at(2) }, { shares: (5n * E18).toString(), usdcAmount: (50n * 10n ** 6n).toString() });
    await transfer(W1, W2, 4n * E18, TX_SELF, 3n);
    await transfer(BOB, W2, 2n * E18, TX_BOB, 4n);
    for (const [user, balance] of [
      [W1, 6n],
      [W2, 6n],
      [BOB, 3n],
    ] as const) {
      await db().position.create({ data: { chainId: CHAIN, indexAddress: INDEX, user: lower(user), balance: (balance * E18).toString(), updatedBlock: 4n } });
    }
    await recompute();
  }

  const recompute = () => db().$transaction((tx) => recomputeCostsOfUsers(tx, CHAIN, INDEX, [lower(W1), lower(W2), lower(BOB)]));

  async function cost(wallet: PrivateKeyAccount) {
    const row = await db().positionCost.findUniqueOrThrow({ where: { chainId_indexAddress_user: { chainId: CHAIN, indexAddress: INDEX, user: lower(wallet) } } });
    return { cost: BigInt(row.costBasisUsd.toFixed()), unknown: BigInt(row.unknownCostShares.toFixed()) };
  }
  async function transferCost(tx: Hex) {
    const row = await db().transferCost.findFirstOrThrow({ where: { transfer: { txHash: tx } } });
    return { self: row.selfTransfer, cost: row.costBasisUsd === null ? null : BigInt(row.costBasisUsd.toFixed()) };
  }
  const groupOf = async (wallet: PrivateKeyAccount) => (await db().walletLink.findUnique({ where: { address: lower(wallet) } }))?.groupId ?? null;

  describe("POST /v1/wallet-links", () => {
    it("links two wallets, whatever the order of the body, and moves the cost of the transfer between them", async () => {
      await seed();
      expect(await cost(W2)).toEqual({ cost: 0n, unknown: 6n * E18 });

      const answer = await send<{ data: { wallets: { address: string; linkedAt: string }[] } }>("POST", "/v1/wallet-links", await linkBody(W2, W1), 200);

      expect(answer.data.wallets.map((w) => w.address)).toEqual([lower(W1), lower(W2)].sort());
      expect(answer.data.wallets.every((w) => typeof w.linkedAt === "string")).toBe(true);
      expect(numberPaths(answer)).toEqual([]);
      // W1 sent 4 of its 10 shares at 10 USD each: 40 move to W2; BOB's 2 stay without a known cost.
      expect(await cost(W1)).toEqual({ cost: 60n * E18, unknown: 0n });
      expect(await cost(W2)).toEqual({ cost: 40n * E18, unknown: 2n * E18 });
      expect(await transferCost(TX_SELF)).toEqual({ self: true, cost: 40n * E18 });
      expect(await transferCost(TX_BOB)).toEqual({ self: false, cost: null });
      const links = await db().walletLink.findMany({ orderBy: { address: "asc" } });
      expect(links.every((l) => l.signature.length === 132)).toBe(true);
    });

    it("merges two groups into the older one, and answers the same group when linked again", async () => {
      await group(W1, W3);
      await group(W2, W4);
      const older = await groupOf(W1);

      await send("POST", "/v1/wallet-links", await linkBody(W1, W2), 200);
      const again = await send<{ data: { wallets: { address: string }[] } }>("POST", "/v1/wallet-links", await linkBody(W4, W3), 200);

      for (const wallet of [W1, W2, W3, W4]) expect(await groupOf(wallet)).toBe(older);
      expect(await db().walletGroup.count()).toBe(1);
      expect(again.data.wallets).toHaveLength(4);
    });

    it("refuses wrong, expired or too distant signatures and writes nothing", async () => {
      await seed();
      const now = nowSeconds();
      const cases: [string, unknown, number, string][] = [
        ["signed by another wallet", await linkBody(W1, W2, now + 600n, [W1, BOB]), 400, "INVALID_SIGNATURE"],
        ["expired", await linkBody(W1, W2, now - 5n), 400, "INVALID_SIGNATURE"],
        ["more than one hour ahead", await linkBody(W1, W2, now + 3_700n), 400, "INVALID_SIGNATURE"],
        ["signature of another deadline", { ...(await linkBody(W1, W2, now + 600n)), deadline: (now + 601n).toString() }, 400, "INVALID_SIGNATURE"],
        ["same wallet twice", { ...(await linkBody(W1, W2)), wallets: [{ address: W1.address, signature: `0x${"11".repeat(65)}` }, { address: lower(W1), signature: `0x${"11".repeat(65)}` }] }, 400, "VALIDATION_FAILED"],
        ["smart-wallet signature", { ...(await linkBody(W1, W2)), wallets: [{ address: W1.address, signature: `0x${"11".repeat(100)}` }, { address: W2.address, signature: `0x${"11".repeat(65)}` }] }, 400, "VALIDATION_FAILED"],
        ["one wallet", { wallets: [{ address: W1.address, signature: `0x${"11".repeat(65)}` }], deadline: (now + 600n).toString() }, 400, "VALIDATION_FAILED"],
        ["deadline as a number", { ...(await linkBody(W1, W2)), deadline: Number(now + 600n) }, 400, "VALIDATION_FAILED"],
      ];
      for (const [name, body, status, code] of cases) {
        const answer = await send<{ code: string }>("POST", "/v1/wallet-links", body, status);
        expect(answer.code, name).toBe(code);
      }
      expect(await db().walletLink.count()).toBe(0);
      expect(await cost(W2)).toEqual({ cost: 0n, unknown: 6n * E18 });
    });

    it("answers a body sent again, or new signatures of two wallets already together, without the cost locks", async () => {
      await seed();
      const body = await linkBody(W1, W2);
      await send("POST", "/v1/wallet-links", body, 200);
      const linked = await cost(W2);
      const fresh = await linkBody(W2, W1, nowSeconds() + 900n);

      // Every chain's lock held, as the indexer's block would: the two writes must not wait for it.
      let released = 0;
      const answered: number[] = [];
      const holder = db().$transaction(async (tx) => {
        await lockPersonalCosts(tx, [CHAIN]);
        await new Promise((resolve) => setTimeout(resolve, 400));
        released = Date.now();
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      for (const again of [body, fresh]) {
        const answer = await send<{ data: { wallets: { address: string }[] } }>("POST", "/v1/wallet-links", again, 200);
        answered.push(Date.now());
        expect(answer.data.wallets.map((w) => w.address)).toEqual([lower(W1), lower(W2)].sort());
      }
      await holder;

      for (const time of answered) expect(time).toBeLessThan(released);
      // The new signatures are kept; the group and the costs are the same.
      const rows = await db().walletLink.findMany({ orderBy: { address: "asc" }, select: { address: true, signature: true } });
      expect(rows.map((row) => row.signature.toLowerCase()).sort()).toEqual(fresh.wallets.map((w) => w.signature.toLowerCase()).sort());
      expect(await cost(W2)).toEqual(linked);
    });

    it("links again through the locked path a pair unlinked since its signatures were made", async () => {
      await seed();
      const body = await linkBody(W1, W2);
      await send("POST", "/v1/wallet-links", body, 200);
      const linked = await cost(W2);
      await send("DELETE", `/v1/me/wallets/${lower(W1)}`, undefined, 200, await login(W2));
      expect(await groupOf(W1)).toBeNull();

      // The known case of api.md §10: the same pair links the two wallets again until its deadline.
      await send("POST", "/v1/wallet-links", body, 200);

      expect(await groupOf(W1)).toBe(await groupOf(W2));
      expect(await groupOf(W1)).not.toBeNull();
      expect(await cost(W2)).toEqual(linked);
    });

    it("needs no session and no Origin: the two signatures are the proof", async () => {
      const res = await request("/v1/wallet-links", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(await linkBody(W1, W2)) });
      expect(res.status).toBe(200);
    });
  });

  describe("DELETE /v1/me/wallets/{address}", () => {
    it("takes a wallet out, deletes a group left with one wallet and gives the transfer its unknown cost back", async () => {
      await seed();
      await send("POST", "/v1/wallet-links", await linkBody(W1, W2), 200);
      const cookie = await login(W1);

      const answer = await send<{ data: { wallets: { address: string; linkedAt: string | null }[] } }>("DELETE", `/v1/me/wallets/${W2.address}`, undefined, 200, cookie);

      expect(answer.data.wallets).toEqual([{ address: lower(W1), linkedAt: null }]);
      expect(await db().walletGroup.count()).toBe(0);
      expect(await db().walletLink.count()).toBe(0);
      expect(await cost(W1)).toEqual({ cost: 60n * E18, unknown: 0n });
      expect(await cost(W2)).toEqual({ cost: 0n, unknown: 6n * E18 });
      expect(await transferCost(TX_SELF)).toEqual({ self: false, cost: null });
    });

    it("keeps the rest of a larger group together, also when the session takes its own wallet out", async () => {
      await group(W1, W2, W3);
      const cookie = await login(W1);

      const answer = await send<{ data: { wallets: { address: string; linkedAt: string | null }[] } }>("DELETE", `/v1/me/wallets/${lower(W1)}`, undefined, 200, cookie);

      expect(answer.data.wallets).toEqual([{ address: lower(W1), linkedAt: null }]);
      expect(await groupOf(W2)).not.toBeNull();
      expect(await groupOf(W2)).toBe(await groupOf(W3));
    });

    it("refuses a wallet outside the group, a missing session and a missing Origin; a wallet alone changes nothing", async () => {
      await group(W1, W2);
      const cookie = await login(W1);
      const alone = await login(W4);

      expect(await send<{ code: string }>("DELETE", `/v1/me/wallets/${W3.address}`, undefined, 403, cookie)).toMatchObject({ code: "NOT_IN_GROUP" });
      expect(await send<{ code: string }>("DELETE", `/v1/me/wallets/${W2.address}`, undefined, 401)).toMatchObject({ code: "SESSION_REQUIRED" });
      const noOrigin = await request(`/v1/me/wallets/${W2.address}`, { method: "DELETE", headers: { cookie } });
      expect(noOrigin.status).toBe(403);
      expect(await send("DELETE", `/v1/me/wallets/${W4.address}`, undefined, 200, alone)).toMatchObject({ data: { wallets: [{ address: lower(W4), linkedAt: null }] } });
      expect(await db().walletLink.count()).toBe(2);
    });
  });

  describe("POST /v1/{chainId}/me/transfer-costs", () => {
    const path = `/v1/${CHAIN}/me/transfer-costs`;
    const declaration = (price: bigint, extra: Record<string, unknown> = {}) => ({ index: INDEX, txHash: TX_BOB, recipient: W2.address, pricePerShareUsd: price.toString(), ...extra });

    it("saves the price, recomputes only the recipient's group, and replaces it with a new one", async () => {
      await seed();
      const cookie = await login(W2);
      const bobBefore = await cost(BOB);

      const first = await send<{ data: Record<string, unknown> }>("POST", path, declaration(3n * E18), 200, cookie);

      expect(first.data).toMatchObject({ index: INDEX, txHash: TX_BOB, recipient: lower(W2), pricePerShareUsd: (3n * E18).toString(), signed: false });
      expect(numberPaths(first)).toEqual(["meta.chainId"]);
      // W2: 4 shares from W1 still unknown (not linked), 2 from BOB at 3 USD = 6.
      expect(await cost(W2)).toEqual({ cost: 6n * E18, unknown: 4n * E18 });
      expect(await transferCost(TX_BOB)).toEqual({ self: false, cost: 6n * E18 });
      expect(await cost(BOB)).toEqual(bobBefore);

      const second = await send<{ data: Record<string, unknown> }>("POST", path, declaration(0n), 200, cookie);
      expect(second.data).toMatchObject({ pricePerShareUsd: "0", declaredAt: first.data["declaredAt"] });
      expect(await cost(W2)).toEqual({ cost: 0n, unknown: 4n * E18 });
      expect(await db().transferCostDeclaration.count()).toBe(1);
      const pending = await request(`/v1/${CHAIN}/me/transfer-costs/pending`, { headers: { cookie } });
      expect(((await pending.json()) as { data: { txHash: string }[] }).data.map((t) => t.txHash)).toEqual([TX_SELF]);
    });

    it("keeps a valid signature of the recipient, drops it with an unsigned replacement, refuses a wrong one", async () => {
      await seed();
      const cookie = await login(W2);
      const typed = (price: bigint, chainId = CHAIN) => buildDeclareTransferCostTypedData({ chainId, index: INDEX as `0x${string}`, txHash: TX_BOB, recipient: W2.address, pricePerShareUsd: price });

      const signed = await send<{ data: { signed: boolean } }>("POST", path, declaration(2n * E18, { signature: await W2.signTypedData(typed(2n * E18)) }), 200, cookie);
      expect(signed.data.signed).toBe(true);
      expect((await db().transferCostDeclaration.findFirstOrThrow()).signature).toMatch(/^0x[0-9a-f]{130}$/);

      for (const signature of [await BOB.signTypedData(typed(2n * E18)), await W2.signTypedData(typed(3n * E18)), await W2.signTypedData(typed(2n * E18, 31338))]) {
        expect(await send<{ code: string }>("POST", path, declaration(2n * E18, { signature }), 400, cookie)).toMatchObject({ code: "INVALID_SIGNATURE" });
      }

      const unsigned = await send<{ data: { signed: boolean } }>("POST", path, declaration(5n * E18), 200, cookie);
      expect(unsigned.data.signed).toBe(false);
      expect((await db().transferCostDeclaration.findFirstOrThrow()).signature).toBeNull();
    });

    it("accepts a declaration from another wallet of the recipient's group", async () => {
      await seed();
      await send("POST", "/v1/wallet-links", await linkBody(W1, W2), 200);
      const cookie = await login(W1);

      await send("POST", path, declaration(3n * E18), 200, cookie);

      // Linked: 40 from W1 plus 2 × 3 from BOB.
      expect(await cost(W2)).toEqual({ cost: 46n * E18, unknown: 0n });
    });

    it("refuses a self-transfer, a missing transfer, a recipient outside the group and a request without Origin", async () => {
      await seed();
      await send("POST", "/v1/wallet-links", await linkBody(W1, W2), 200);
      const cookie = await login(W2);
      const stranger = await login(W4);

      expect(await send<{ code: string }>("POST", path, declaration(E18, { txHash: TX_SELF }), 404, cookie)).toMatchObject({ code: "TRANSFER_NOT_FOUND" });
      expect(await send<{ code: string }>("POST", path, declaration(E18, { txHash: `0x${"99".repeat(32)}` }), 404, cookie)).toMatchObject({ code: "TRANSFER_NOT_FOUND" });
      expect(await send<{ code: string }>("POST", path, declaration(E18, { index: address(0xbad) }), 404, cookie)).toMatchObject({ code: "TRANSFER_NOT_FOUND" });
      expect(await send<{ code: string }>("POST", path, declaration(E18), 403, stranger)).toMatchObject({ code: "NOT_IN_GROUP" });
      expect(await send<{ code: string }>("POST", path, declaration(-1n), 400, cookie)).toMatchObject({ code: "VALIDATION_FAILED" });
      expect(await send<{ code: string }>("POST", path, declaration(2n ** 256n), 400, cookie)).toMatchObject({ code: "VALIDATION_FAILED" });
      const noOrigin = await request(path, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(declaration(E18)) });
      expect(noOrigin.status).toBe(403);
      expect(await db().transferCostDeclaration.count()).toBe(0);
    });

    it("waits for the chain's cost lock held by another transaction (the indexer's block)", async () => {
      await seed();
      const cookie = await login(W2);
      let released = 0;
      let answered = 0;

      const holder = db().$transaction(async (tx) => {
        await lockPersonalCosts(tx, [CHAIN]);
        await new Promise((resolve) => setTimeout(resolve, 400));
        released = Date.now();
      });
      // Give the holder time to take the lock.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const write = send("POST", path, declaration(3n * E18), 200, cookie).then(() => {
        answered = Date.now();
      });
      await Promise.all([holder, write]);

      expect(answered).toBeGreaterThanOrEqual(released);
      expect(await cost(W2)).toEqual({ cost: 6n * E18, unknown: 4n * E18 });
    });
  });
});
