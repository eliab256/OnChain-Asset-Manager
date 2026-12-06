// End-to-end on anvil: a real mint through the Router, the real indexer as a child process writing oam_test, and the
// API answering from what the indexer wrote. The balance must equal balanceOf on the chain, and meta.indexedBlock must
// tell the front-end when the indexer has not seen its transaction yet. Anvil is started from outside (make dev, or
// anvil --load-state .anvil/31337.json --preserve-historical-states); without it the suite is skipped.
import { fileURLToPath } from "node:url";
import type { PrismaClient } from "@oam/db";
import { startServiceProcess } from "@oam/node-utils";
import { ANVIL_CHAIN_ID, prepareMint, probeAnvil } from "@oam/test-utils";
import { createTestClient, erc20Abi, http, type Address, type Hex } from "viem";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { useTestDatabase } from "./helpers/db.js";
import { testDatabaseUrl, testRpcUrl } from "./helpers/env.js";
import { serve, type TestServer } from "./helpers/http.js";

const INDEXER_DIR = fileURLToPath(new URL("../../indexer/", import.meta.url));
const rpcUrl = testRpcUrl();
const probe = await probeAnvil(rpcUrl);
/** 100 USDC, 6 decimals. */
const USDC_AMOUNT = 100_000_000n;

type Answer = {
  data: { positions: { index: string; balance: string; usdcIn: string; price: { valueUsd: string } | null }[] };
  meta: { indexedBlock: string | null; access: string };
};

/** Waits until the indexer's Checkpoint reaches `block`, polling the database. */
async function waitForCheckpoint(prisma: PrismaClient, block: bigint, timeoutMs = 60_000): Promise<bigint> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const checkpoint = await prisma.checkpoint.findUnique({ where: { chainId: ANVIL_CHAIN_ID } });
    if (checkpoint !== null && checkpoint.lastBlockNumber >= block) return checkpoint.lastBlockNumber;
    if (Date.now() > deadline) throw new Error(`the indexer did not reach block ${block} within ${timeoutMs} ms (checkpoint ${checkpoint?.lastBlockNumber ?? "none"})`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

describe.skipIf(probe.client === undefined)(`mint → indexer → API on anvil${probe.reason === undefined ? "" : ` (skipped: ${probe.reason})`}`, () => {
  const db = useTestDatabase();
  const testClient = createTestClient({ mode: "anvil", transport: http(rpcUrl, { retryCount: 0 }) });
  let server: TestServer;
  let snapshot: Hex;

  beforeAll(async () => {
    server = await serve(createApp({ prisma: new Proxy({} as PrismaClient, { get: (_t, key) => Reflect.get(db(), key) as unknown }), chains: new Map(), frontendOrigin: "http://localhost:5173" }));
  });
  afterAll(async () => {
    await server.close();
  });
  // The mint and its setup are test state: the chain goes back to the snapshot after the test.
  beforeEach(async () => {
    snapshot = await testClient.snapshot();
  });
  afterEach(async () => {
    await testClient.revert({ id: snapshot });
  });

  async function positionsOf(address: Address): Promise<Answer> {
    const res = await server.request(`/v1/${ANVIL_CHAIN_ID}/users/${address}/positions`);
    expect(res.status).toBe(200);
    return (await res.json()) as Answer;
  }

  it("the balance the API answers is balanceOf on the chain, and indexedBlock says when the indexer has caught up", async () => {
    const minter = await prepareMint(rpcUrl);
    const buyer = minter.addressOf("buyer");
    const receipt = await minter.mint(USDC_AMOUNT);

    // Before the indexer runs, the API has nothing and says so: no block indexed yet.
    const before = await positionsOf(buyer);
    expect(before.meta.indexedBlock).toBeNull();
    expect(before.data.positions).toEqual([]);

    const indexer = startServiceProcess({
      name: "indexer",
      cwd: INDEXER_DIR,
      entry: "src/index.ts",
      env: {
        DATABASE_URL: testDatabaseUrl(),
        RPC_URL: rpcUrl,
        RPC_FALLBACK_URLS: "",
        RPC_WS_URL: "",
        CHAIN_ID: String(ANVIL_CHAIN_ID),
        POLL_INTERVAL_MS: "500",
        METRICS_INTERVAL_MS: "600000",
      },
    });
    let indexed: bigint;
    try {
      indexed = await waitForCheckpoint(db(), receipt.blockNumber);
    } finally {
      expect(await indexer.stop("SIGTERM")).toBe(0);
    }

    const after = await positionsOf(buyer);
    const onChain = await minter.publicClient.readContract({
      address: minter.index,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [buyer],
      blockNumber: indexed,
    });

    expect(BigInt(after.meta.indexedBlock ?? "0")).toBeGreaterThanOrEqual(receipt.blockNumber);
    expect(after.meta.access).toBe("public");
    const position = after.data.positions.find((p) => p.index === minter.index.toLowerCase());
    expect(position?.balance).toBe(onChain.toString());
    expect(onChain).toBeGreaterThan(0n);
    expect(position?.usdcIn).toBe(USDC_AMOUNT.toString());
    expect(position?.price).not.toBeNull();
    expect(BigInt(position?.price?.valueUsd ?? "0")).toBeGreaterThan(0n);
  });
});
