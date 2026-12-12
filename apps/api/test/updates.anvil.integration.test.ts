// End-to-end of the live updates on anvil (roadmap step 15, api.md §12): a real mint, the real indexer as a child
// process, its pg_notify after every block, the API's LISTEN connection and an SSE client with the buyer's session.
// The client must see the block of the mint, the Index and the buyer's position; a client without a session must not
// see the position. Anvil is started from outside; without it the suite is skipped.
import { fileURLToPath } from "node:url";
import type { PrismaClient } from "@oam/db";
import { startServiceProcess } from "@oam/node-utils";
import { ANVIL_CHAIN_ID, prepareMint, probeAnvil } from "@oam/test-utils";
import { createTestClient, http, type Hex } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashToken, SESSION_COOKIE } from "../src/http/session.js";
import { UpdatesHub } from "../src/updates/hub.js";
import { startBlockListener, type BlockListener } from "../src/updates/listener.js";
import { useApp } from "./helpers/app.js";
import { useTestDatabase } from "./helpers/db.js";
import { testDatabaseUrl, testRpcUrl } from "./helpers/env.js";
import { openStream, type SseEvent } from "./helpers/sse.js";

const INDEXER_DIR = fileURLToPath(new URL("../../indexer/", import.meta.url));
const rpcUrl = testRpcUrl();
const probe = await probeAnvil(rpcUrl);
const path = `/v1/${ANVIL_CHAIN_ID}/updates`;

describe.skipIf(probe.client === undefined)(`live updates: mint → indexer → SSE on anvil${probe.reason === undefined ? "" : ` (skipped: ${probe.reason})`}`, () => {
  const db = useTestDatabase();
  const prisma = new Proxy({} as PrismaClient, { get: (_target, key) => Reflect.get(db(), key) as unknown });
  const hub = new UpdatesHub(prisma);
  const { request } = useApp(db, { updates: hub });
  const testClient = createTestClient({ mode: "anvil", transport: http(rpcUrl, { retryCount: 0 }) });
  let listener: BlockListener;
  let snapshot: Hex;
  beforeAll(async () => {
    snapshot = await testClient.snapshot();
    listener = startBlockListener(testDatabaseUrl(), (notice) => hub.notify(notice), (listening) => hub.setListening(listening));
    const deadline = Date.now() + 10_000;
    while (!hub.available) {
      if (Date.now() > deadline) throw new Error("LISTEN did not open");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
  afterAll(async () => {
    hub.closeAll();
    await listener.stop();
    await testClient.revert({ id: snapshot });
  });

  it("an SSE client with the buyer's session receives the mint's block, the Index and the buyer's position", async () => {
    const minter = await prepareMint(rpcUrl);
    const buyer = minter.addressOf("buyer").toLowerCase();
    const index = minter.index.toLowerCase();
    const receipt = await minter.mint(100_000_000n);

    const token = "e".repeat(43);
    await db().session.create({ data: { tokenHash: hashToken(token), address: buyer, chainId: ANVIL_CHAIN_ID, issuedAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000), lastSeenAt: new Date() } });
    const mine = await openStream(request, path, { cookie: `${SESSION_COOKIE}=${token}` });
    const anonymous = await openStream(request, path);
    expect([mine.status, anonymous.status]).toEqual([200, 200]);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const indexer = startServiceProcess({
      name: "indexer",
      cwd: INDEXER_DIR,
      entry: "src/index.ts",
      env: { DATABASE_URL: testDatabaseUrl(), RPC_URL: rpcUrl, RPC_FALLBACK_URLS: "", RPC_WS_URL: "", CHAIN_ID: String(ANVIL_CHAIN_ID), POLL_INTERVAL_MS: "500", METRICS_INTERVAL_MS: "600000" },
    });
    try {
      const reached = (e: SseEvent) => e.event === "block" && BigInt(e.data.blockNumber as string) >= receipt.blockNumber;
      await mine.next(reached, 90_000);
      await anonymous.next(reached, 10_000);
      const position = await mine.next((e) => e.event === "position" && e.data.address === buyer && e.data.index === index, 10_000);
      expect(BigInt(position.data.blockNumber as string)).toBe(receipt.blockNumber);
      await mine.next((e) => e.event === "index" && e.data.index === index, 10_000);
      await anonymous.next((e) => e.event === "index" && e.data.index === index, 10_000);
    } finally {
      expect(await indexer.stop("SIGTERM")).toBe(0);
    }
    await hub.whenIdle();
    expect(anonymous.events.filter((e) => e.event === "position" || e.event === "notification")).toEqual([]);
    mine.close();
    anonymous.close();
  });
});
