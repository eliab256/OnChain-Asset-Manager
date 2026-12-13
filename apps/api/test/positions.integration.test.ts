// getUserPositions on oam_test with rows written through Prisma: ordering, closed positions, value at the latest
// price, isolation between users and chains, and the envelope (indexedBlock, access, personal).
import type { PrismaClient } from "@oam/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { useTestDatabase } from "./helpers/db.js";
import { serve, type TestServer } from "./helpers/http.js";
import { numberPaths } from "./helpers/json.js";

const CHAIN = 31337;
const USER = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
const USER_CHECKSUM = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const OTHER = "0x00000000000000000000000000000000000000aa";
const INDEX_A = "0x00000000000000000000000000000000000000a1";
const INDEX_B = "0x00000000000000000000000000000000000000b1";
const INDEX_C = "0x00000000000000000000000000000000000000c1";
const E18 = 10n ** 18n;

type Answer = {
  data: { address: string; positions: Record<string, unknown>[]; personal: unknown };
  meta: { chainId: number; indexedBlock: string | null; access: string };
};

describe("GET /v1/{chainId}/users/{address}/positions", () => {
  const db = useTestDatabase();
  let server: TestServer;
  beforeAll(async () => {
    // The client of useTestDatabase exists from its beforeAll, which runs first: the app reads it per request.
    server = await serve(createApp({ prisma: lazyPrisma(db), chains: new Map(), frontendOrigin: "http://localhost:5173" }));
  });
  afterAll(async () => {
    await server.close();
  });

  async function get(address: string, chainId = CHAIN): Promise<Answer> {
    const res = await server.request(`/v1/${chainId}/users/${address}/positions`);
    expect(res.status).toBe(200);
    return (await res.json()) as Answer;
  }

  it("lists every position by Index creation, the closed one included, valued at the latest price", async () => {
    // Index B is created first: it comes first although its address sorts after A.
    await createIndex(db(), INDEX_B, 10n);
    await createIndex(db(), INDEX_A, 20n);
    await createIndex(db(), INDEX_C, 30n);
    await createPosition(db(), INDEX_A, USER, { balance: (5n * E18) / 2n });
    await createPosition(db(), INDEX_B, USER, { balance: 0n });
    await createPosition(db(), INDEX_C, USER, { balance: E18 });
    // Two snapshots of A: the later one (1.2 USD) prices the position.
    await createSnapshot(db(), INDEX_A, 40n, E18);
    await createSnapshot(db(), INDEX_A, 41n, (12n * E18) / 10n);
    await createSnapshot(db(), INDEX_B, 42n, 3n * E18);
    await db().checkpoint.create({ data: { chainId: CHAIN, lastBlockNumber: 42n, lastBlockHash: `0x${"ab".repeat(32)}` } });

    const answer = await get(USER);

    expect(answer.data.positions.map((p) => p.index)).toEqual([INDEX_B, INDEX_A, INDEX_C]);
    const [b, a, c] = answer.data.positions;
    expect(a).toMatchObject({
      name: `Index ${INDEX_A}`,
      symbol: "IDX",
      balance: "2500000000000000000",
      usdcIn: "100000000",
      feesPaid: "1000000",
      updatedBlock: "41",
      price: { sharePriceUsd: "1200000000000000000", valueUsd: "3000000000000000000", block: "41", timestamp: "1970-01-01T00:00:41.000Z" },
    });
    expect(b).toMatchObject({ balance: "0", price: { valueUsd: "0", block: "42" } });
    // No NavSnapshot for C: no price, no value.
    expect(c?.price).toBeNull();
    expect(answer.data.personal).toBeNull();
    expect(answer.meta).toEqual({ chainId: CHAIN, indexedBlock: "42", access: "public" });
  });

  it("writes no amount and no block as a JSON number", async () => {
    await createIndex(db(), INDEX_A, 1n);
    await createPosition(db(), INDEX_A, USER, { balance: 2n ** 100n });
    await createSnapshot(db(), INDEX_A, 2n, 2n ** 80n);

    const answer = await get(USER);

    expect(answer.data.positions[0]?.balance).toBe((2n ** 100n).toString());
    expect(numberPaths(answer)).toEqual(["meta.chainId"]);
  });

  it("keeps out the positions of other addresses and of other chains", async () => {
    await createIndex(db(), INDEX_A, 1n);
    await createIndex(db(), INDEX_A, 1n, 31338);
    await createPosition(db(), INDEX_A, USER, { balance: E18 });
    await createPosition(db(), INDEX_A, OTHER, { balance: 7n });
    await createPosition(db(), INDEX_A, USER, { balance: 9n }, 31338);

    expect((await get(USER)).data.positions.map((p) => p.balance)).toEqual([E18.toString()]);
    expect((await get(USER, 31338)).data.positions.map((p) => p.balance)).toEqual(["9"]);
  });

  it("accepts a checksummed address and answers it lowercase", async () => {
    await createIndex(db(), INDEX_A, 1n);
    await createPosition(db(), INDEX_A, USER, { balance: E18 });

    const answer = await get(USER_CHECKSUM);

    expect(answer.data.address).toBe(USER);
    expect(answer.data.positions).toHaveLength(1);
  });

  it("answers an empty list for an address without positions, and null indexedBlock before the first block", async () => {
    const answer = await get(OTHER);

    expect(answer.data.positions).toEqual([]);
    expect(answer.meta.indexedBlock).toBeNull();
  });

  it("refuses an address with a wrong checksum", async () => {
    const res = await server.request("/v1/31337/users/0x5FBDB2315678afecb367f032d93F642f64180aa3/positions");

    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("VALIDATION_FAILED");
  });
});

/** A PrismaClient that forwards to the client of useTestDatabase, which exists only once its beforeAll has run. */
function lazyPrisma(get: () => PrismaClient): PrismaClient {
  return new Proxy({} as PrismaClient, { get: (_target, key) => Reflect.get(get(), key) as unknown });
}

async function createIndex(prisma: PrismaClient, address: string, createdBlock: bigint, chainId = CHAIN): Promise<void> {
  await prisma.index.create({
    data: {
      chainId,
      address,
      name: `Index ${address}`,
      symbol: "IDX",
      asset0: "0x0000000000000000000000000000000000000001",
      asset1: "0x0000000000000000000000000000000000000002",
      feePercentage: 10_000,
      assetManager: "0x0000000000000000000000000000000000000003",
      initialWeight0: 500_000,
      initialWeight1: 500_000,
      weight0: 500_000,
      weight1: 500_000,
      createdBlock,
      createdTxHash: `0x${"01".repeat(32)}`,
      createdAt: new Date(Number(createdBlock) * 1000),
      updatedBlock: createdBlock,
    },
  });
}

async function createPosition(prisma: PrismaClient, index: string, user: string, values: { balance: bigint }, chainId = CHAIN): Promise<void> {
  await prisma.position.create({
    data: {
      chainId,
      indexAddress: index,
      user,
      balance: values.balance.toString(),
      sharesMinted: values.balance.toString(),
      usdcIn: "100000000",
      feesPaid: "1000000",
      updatedBlock: 41n,
    },
  });
}

async function createSnapshot(prisma: PrismaClient, index: string, block: bigint, sharePriceUsd: bigint): Promise<void> {
  await prisma.navSnapshot.create({
    data: {
      chainId: CHAIN,
      indexAddress: index,
      blockNumber: block,
      timestamp: new Date(Number(block) * 1000),
      trigger: "EVENT",
      reserve0: "1",
      reserve1: "1",
      totalSupply: "1",
      price0Usd: "1",
      price1Usd: "1",
      navUsd: "1",
      sharePriceUsd: sharePriceUsd.toString(),
    },
  });
}
