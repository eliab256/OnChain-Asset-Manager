import { describe, expect, it } from "vitest";
import { INDEXER_ERROR_KINDS, logContext, recordIndexerError } from "../../src/repositories/errors.js";
import { useTestDatabase } from "../helpers/db.js";

describe("errors repository", () => {
  const db = useTestDatabase();

  it("writes an error with block, kind and context", async () => {
    await recordIndexerError(db(), { chainId: 31337, blockNumber: 7n, kind: "unknownLog", context: "0xcd at 0xab:3", message: "boom" });
    const [row] = await db().indexerError.findMany();
    expect(row).toMatchObject({ chainId: 31337, blockNumber: 7n, kind: "unknownLog", context: "0xcd at 0xab:3", message: "boom" });
  });

  it("writes null for a missing context", async () => {
    await recordIndexerError(db(), { chainId: 31337, blockNumber: 2n, kind: "parentHashMismatch", message: "no context" });
    const [row] = await db().indexerError.findMany();
    expect(row).toMatchObject({ blockNumber: 2n, kind: "parentHashMismatch", context: null });
  });

  it("is rolled back with the transaction it was written in", async () => {
    await expect(
      db().$transaction(async (tx) => {
        await recordIndexerError(tx, { chainId: 31337, blockNumber: 1n, kind: "priceRead", message: "inside" });
        throw new Error("block failed");
      }),
    ).rejects.toThrow("block failed");
    expect(await db().indexerError.count()).toBe(0);
  });
});

describe("error context", () => {
  it("puts the subjects first and the log's position last", () => {
    expect(logContext({ txHash: "0xab", logIndex: 3 }, "0xindex", "txId", 7n)).toBe("0xindex txId 7 at 0xab:3");
    expect(logContext({ txHash: "0xab", logIndex: 0 })).toBe("at 0xab:0");
  });

  it("lists every kind once", () => {
    expect(new Set(INDEXER_ERROR_KINDS).size).toBe(INDEXER_ERROR_KINDS.length);
  });
});
