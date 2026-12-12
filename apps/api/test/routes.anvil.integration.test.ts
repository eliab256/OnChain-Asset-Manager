// Every /v1 read route on data written by the real indexer from a scenario on anvil (roadmap Part B): two buys, a transfer, an
// approve, a sale and a price move, then the indexer as a child process up to the last block. Every route must answer,
// with no amount as a JSON number, and the figures that the chain also has must match it. The session routes answer
// with a session of the receiver of the transfer (roadmap step 11): its pending transfer, its notification and its
// unknown-cost shares come from the indexer's rows. Then the writes of step 12 on those rows: a declared price, a link
// signed by the two buyers' keys and an unlink, each checked through the personal routes.
import { fileURLToPath } from "node:url";
import { protocolAddresses } from "@oam/abi";
import type { PrismaClient } from "@oam/db";
import { startServiceProcess } from "@oam/node-utils";
import { buildLinkWalletsTypedData, MultiSigCalls } from "@oam/sdk";
import { ANVIL_CHAIN_ID, prepareMint, probeAnvil, type Minter } from "@oam/test-utils";
import { createTestClient, erc20Abi, http, type Address, type Hex } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChainClients } from "../src/chain.js";
import { hashToken, SESSION_COOKIE } from "../src/http/session.js";
import { openApiPath } from "../src/openapi.js";
import { apiRoutes } from "../src/routes/index.js";
import { FRONTEND, useApp } from "./helpers/app.js";
import { useTestDatabase } from "./helpers/db.js";
import { testDatabaseUrl, testRpcUrl } from "./helpers/env.js";
import { numberPaths } from "./helpers/json.js";

const INDEXER_DIR = fileURLToPath(new URL("../../indexer/", import.meta.url));
const rpcUrl = testRpcUrl();
const probe = await probeAnvil(rpcUrl);
const v1 = `/v1/${ANVIL_CHAIN_ID}`;

/** Fields that may be JSON numbers (api.md §7): small integers, weights in 1e6, counts and rates. Never an amount. */
const NUMBER_FIELDS = new Set([
  "chainId", "logIndex", "sharesDecimals", "weight0", "weight1", "initialWeight0", "initialWeight1", "targetWeight0", "targetWeight1", "effectiveWeight0", "effectiveWeight1",
  "oldWeight0", "oldWeight1", "newWeight0", "newWeight1", "deviation", "feePercentage", "holderCount", "decimals", "count", "mintCount", "redeemCount",
  "maxDelay", "confirmations", "required", "executableAt", "lastUpdatedAt", "readyAt", "validSignatures", "requiredConfirmations", "transactionCount", "pendingCount", "nonce", "callIndex", "blocksPerSecond", "eventsPerSecond",
]);

async function waitForCheckpoint(prisma: PrismaClient, block: bigint, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const checkpoint = await prisma.checkpoint.findUnique({ where: { chainId: ANVIL_CHAIN_ID } });
    if (checkpoint !== null && checkpoint.lastBlockNumber >= block) return;
    if (Date.now() > deadline) throw new Error(`the indexer did not reach block ${block}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

describe.skipIf(probe.client === undefined)(`every route on the indexer's data from anvil${probe.reason === undefined ? "" : ` (skipped: ${probe.reason})`}`, () => {
  // One scenario for the whole file: the database is reset before each test by the harness, so everything runs in one
  // test after a beforeAll that would be emptied; the checks are grouped in that single test.
  const db = useTestDatabase();
  const { get, request } = useApp(db, { chains: () => createChainClients(new Map([[ANVIL_CHAIN_ID, rpcUrl]])) });
  const testClient = createTestClient({ mode: "anvil", transport: http(rpcUrl, { retryCount: 0 }) });
  let snapshot: Hex;
  beforeAll(async () => {
    snapshot = await testClient.snapshot();
  });
  afterAll(async () => {
    await testClient.revert({ id: snapshot });
  });

  async function runScenario(): Promise<{ minter: Minter; buyer: Address; other: Address; lastBlock: bigint }> {
    const minter = await prepareMint(rpcUrl);
    const buyer = minter.addressOf("buyer");
    const other = minter.addressOf("other");
    await minter.mint(100_000_000n);
    await minter.mint(50_000_000n, "other");
    const shares = await minter.publicClient.readContract({ address: minter.index, abi: erc20Abi, functionName: "balanceOf", args: [buyer] });
    await minter.transferShares("buyer", other, shares / 4n);
    await minter.approveShares("buyer", other, shares / 10n);
    await minter.redeem(shares / 4n);
    const last = await minter.movePrice(minter.assets.asset0, 11n, 10n);
    const head = await minter.publicClient.getBlockNumber();
    return { minter, buyer, other, lastBlock: head > last.blockNumber ? head : last.blockNumber };
  }

  it("answers every route, with amounts as strings and the chain's figures", async () => {
    const { minter, buyer, other, lastBlock } = await runScenario();
    const indexer = startServiceProcess({
      name: "indexer",
      cwd: INDEXER_DIR,
      entry: "src/index.ts",
      env: { DATABASE_URL: testDatabaseUrl(), RPC_URL: rpcUrl, RPC_FALLBACK_URLS: "", RPC_WS_URL: "", CHAIN_ID: String(ANVIL_CHAIN_ID), POLL_INTERVAL_MS: "500", METRICS_INTERVAL_MS: "600000" },
    });
    try {
      await waitForCheckpoint(db(), lastBlock);
    } finally {
      expect(await indexer.stop("SIGTERM")).toBe(0);
    }

    const index = minter.index.toLowerCase();
    const at = { address: minter.index, abi: erc20Abi, blockNumber: lastBlock } as const;
    const totalSupplyOf = () => minter.publicClient.readContract({ ...at, functionName: "totalSupply" });
    const balanceOf = (owner: Address) => minter.publicClient.readContract({ ...at, functionName: "balanceOf", args: [owner] });
    const allowanceOf = (owner: Address, spender: Address) => minter.publicClient.readContract({ ...at, functionName: "allowance", args: [owner, spender] });
    const now = new Date(Number((await minter.publicClient.getBlock({ blockNumber: lastBlock })).timestamp) * 1000);
    const range = `from=${new Date(now.getTime() - 300 * 86_400_000).toISOString()}&to=${new Date(now.getTime() + 86_400_000).toISOString()}`;
    // The snapshot of make snapshot has MultiSig proposals (6 on 2026-12-10): getMultisigTransaction must be tried on a
    // real one, so a snapshot without them fails here instead of skipping the route.
    const firstMultiSigTx = await db().multisigTransaction.findFirst({ orderBy: { txId: "asc" } });
    expect(firstMultiSigTx, "the anvil snapshot has no MultiSig proposal").not.toBeNull();
    const multiSigTxId = firstMultiSigTx?.txId.toFixed() ?? "0";
    // A session of `other`, who received shares from `buyer`: the row the SIWE flow would write (session.anvil covers it).
    const token = "t".repeat(43);
    await db().session.create({
      data: { tokenHash: hashToken(token), address: other.toLowerCase(), chainId: ANVIL_CHAIN_ID, issuedAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000), lastSeenAt: new Date() },
    });
    const session = { cookie: `${SESSION_COOKIE}=${token}` };

    // One path per route, with the parameters of this scenario.
    const sample: Record<string, string> = {
      index,
      address: buyer.toLowerCase(),
      asset: minter.assets.asset0.toLowerCase(),
      txId: multiSigTxId,
      owner: (await db().multisigWallet.findFirstOrThrow()).owners[0] ?? "",
    };
    const extraQuery: Record<string, string> = { getIndexNavHistory: range, getAssetPriceHistory: range };
    const answers = new Map<string, Record<string, unknown>>();
    // Every read route, the session ones with the session of `other`; the writes of SIWE and sessions have their own
    // file, session.anvil.integration.test.ts.
    for (const route of apiRoutes.filter((r) => r.method === "get")) {
      const path = openApiPath(route)
        .replace("{chainId}", String(ANVIL_CHAIN_ID))
        .replace(/\{(\w+)\}/g, (_m, name: string) => sample[name] ?? "");
      const query = extraQuery[route.operationId];
      const body = await get(query === undefined ? path : `${path}?${query}`, 200, route.access === "session" ? session : undefined);
      answers.set(route.operationId, body);
      const numbers = numberPaths(body).filter((p) => !NUMBER_FIELDS.has(p.split(".").at(-1) ?? ""));
      expect(numbers, `${route.operationId}: amounts must be strings`).toEqual([]);
    }

    const data = (operationId: string) => answers.get(operationId)?.["data"] as never;
    const totalSupply = await totalSupplyOf();

    // Index: supply and holders add up to the chain's totalSupply; the composition is valued.
    expect((data("getIndex") as { totalSupply: string }).totalSupply).toBe(totalSupply.toString());
    const holders = await get<{ data: { balance: string }[] }>(`${v1}/indexes/${index}/holders?limit=200`);
    expect(holders.data.reduce((sum, h) => sum + BigInt(h.balance), 0n)).toBe(totalSupply);
    const composition = data("getIndexComposition") as { valuation: { effectiveWeight0: number; effectiveWeight1: number } | null };
    expect(composition.valuation).not.toBeNull();
    expect(Math.abs((composition.valuation?.effectiveWeight0 ?? 0) + (composition.valuation?.effectiveWeight1 ?? 0) - 1_000_000)).toBeLessThanOrEqual(1);
    expect((data("getIndexNavHistory") as unknown[]).length).toBeGreaterThan(0);
    expect((data("getAssetPriceHistory") as unknown[]).length).toBeGreaterThan(0);

    // User: balances, trades, transfers and allowances equal the chain.
    const balance = (data("getUserBalances") as { index: string; balance: string }[]).find((b) => b.index === index);
    expect(balance?.balance).toBe((await balanceOf(buyer)).toString());
    expect((data("getUserTrades") as { kind: string }[]).map((t) => t.kind)).toEqual(["REDEEM", "MINT"]);
    const transfers = data("getUserTransfers") as { direction: string; to: string }[];
    expect(transfers).toContainEqual(expect.objectContaining({ direction: "out", to: other.toLowerCase() }));
    const allowance = (data("getUserAllowances") as { spender: string; value: string }[]).find((a) => a.spender === other.toLowerCase());
    expect(allowance?.value).toBe((await allowanceOf(buyer, other)).toString());

    // Personal data of `other`: the shares from `buyer` have no declared price, so they are pending, notified and of
    // unknown cost. The session sees its own group (itself alone) and not `buyer`'s positions.
    const received = transfers.find((t) => t.to === other.toLowerCase()) as { value: string; from: string } | undefined;
    expect(data("getPendingTransferCosts")).toEqual([expect.objectContaining({ from: buyer.toLowerCase(), to: other.toLowerCase(), value: received?.value })]);
    const notifications = data("getUserNotifications") as { type: string; payload: { from?: string }; recipients: string[] }[];
    const receivedPayload: unknown = expect.objectContaining({ from: buyer.toLowerCase(), shares: received?.value });
    expect(notifications).toContainEqual(expect.objectContaining({ type: "SHARES_RECEIVED", recipients: [other.toLowerCase()], payload: receivedPayload }));
    expect(notifications.map((n) => n.type)).toContain("TRADE_CONFIRMED");
    expect(data("getLinkedWallets")).toEqual({ wallets: [{ address: other.toLowerCase(), linkedAt: null }] });
    const buyerMeta = answers.get("getUserPositions")?.["meta"] as { access: string } | undefined;
    expect(buyerMeta?.access).toBe("public");
    const own = await get<{ data: { personal: { positions: { unknownCostShares: string; partial: boolean; balance: string }[] } | null }; meta: { access: string } }>(
      `${v1}/users/${other}/positions`,
      200,
      session,
    );
    expect(own.meta.access).toBe("owner");
    expect(own.data.personal?.positions).toEqual([expect.objectContaining({ unknownCostShares: received?.value, partial: true, balance: (await balanceOf(other)).toString() })]);

    // Writes of step 12 on the indexer's rows. `other` declares 2 USD per share for the shares from `buyer`: they leave
    // the pending list and enter its cost (50 USDC of its own mint plus 2 × the shares received).
    type Personal = { data: { personal: { wallets: string[]; positions: { wallet: string; costBasisUsd: string; unknownCostShares: string; partial: boolean }[] } | null } };
    const write = async (method: string, path: string, body?: unknown, cookie = true) => {
      const res = await request(path, {
        method,
        headers: { "content-type": "application/json", origin: FRONTEND, ...(cookie ? session : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const json = (await res.json()) as Record<string, unknown>;
      expect(res.status, `${method} ${path}: ${JSON.stringify(json)}`).toBe(200);
      return json;
    };
    const receivedTx = (transfers.find((t) => t.to === other.toLowerCase()) as { txHash?: string } | undefined)?.txHash ?? "";
    expect(receivedTx).toMatch(/^0x[0-9a-f]{64}$/);
    const receivedValue = BigInt(received?.value ?? "0");
    await write("POST", `${v1}/me/transfer-costs`, { index, txHash: receivedTx, recipient: other, pricePerShareUsd: (2n * 10n ** 18n).toString() });
    expect((await get<{ data: unknown[] }>(`${v1}/me/transfer-costs/pending`, 200, session)).data).toEqual([]);
    const declared = await get<Personal>(`${v1}/users/${other}/positions`, 200, session);
    const declaredCost = 50n * 10n ** 18n + 2n * receivedValue;
    expect(declared.data.personal?.positions).toEqual([expect.objectContaining({ costBasisUsd: declaredCost.toString(), unknownCostShares: "0", partial: false })]);

    // `buyer` and `other` link with their keys: the transfer between them becomes a self-transfer, and the session of
    // `other` now sees `buyer`'s positions too.
    const deadline = BigInt(Math.floor(Date.now() / 1000)) + 600n;
    const linkData = buildLinkWalletsTypedData({ walletA: buyer, walletB: other, deadline, nowSeconds: deadline - 600n });
    await write(
      "POST",
      "/v1/wallet-links",
      {
        wallets: [
          { address: buyer, signature: await minter.signTypedData("buyer", linkData) },
          { address: other, signature: await minter.signTypedData("other", linkData) },
        ],
        deadline: deadline.toString(),
      },
      false,
    );
    const pair = [buyer.toLowerCase(), other.toLowerCase()].sort();
    expect((await get<{ data: { wallets: { address: string }[] } }>("/v1/me/wallets", 200, session)).data.wallets.map((w) => w.address)).toEqual(pair);
    const linked = await get<Personal>(`${v1}/users/${buyer}/positions`, 200, session);
    expect(linked.data.personal?.wallets).toEqual(pair);
    expect(linked.data.personal?.positions.every((p) => p.unknownCostShares === "0")).toBe(true);
    const selfTransfer = await db().transferCost.findFirstOrThrow({ where: { transfer: { txHash: receivedTx, to: other.toLowerCase() } } });
    expect(selfTransfer.selfTransfer).toBe(true);

    // Unlinked again: the declaration is still there, so `other` goes back to the declared cost.
    await write("DELETE", `/v1/me/wallets/${buyer}`);
    const unlinked = await get<Personal>(`${v1}/users/${other}/positions`, 200, session);
    expect(unlinked.data.personal?.positions).toEqual([expect.objectContaining({ costBasisUsd: declaredCost.toString(), unknownCostShares: "0" })]);
    expect((await get<Personal>(`${v1}/users/${buyer}/positions`, 200, session)).data.personal).toBeNull();

    // Governance: the owners of getOwners() on chain, the balance over RPC, the feeds of the three tokens.
    const multisig = data("getMultisigInfo") as { owners: string[]; balanceWei: string; address: string };
    const owners = await minter.publicClient.readContract(MultiSigCalls.ownersRead(protocolAddresses[ANVIL_CHAIN_ID].multiSigWallet));
    expect(multisig.owners).toEqual(owners.map((owner) => owner.toLowerCase()));
    expect(multisig.balanceWei).toBe((await minter.publicClient.getBalance({ address: multisig.address as Address })).toString());
    expect((data("getPriceFeeds") as unknown[]).length).toBeGreaterThanOrEqual(3);
    expect((data("getRoles") as { roleName: string | null }[]).map((r) => r.roleName)).toContain("REBALANCER_ROLE");

    // Indexer: up to the last block of the scenario.
    expect(BigInt((data("getIndexerStatus") as { checkpoint: { blockNumber: string } }).checkpoint.blockNumber)).toBeGreaterThanOrEqual(lastBlock);
  });
});
