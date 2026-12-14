import { afterEach, describe, expect, it, vi } from "vitest";

// chains.ts reads the environment when it loads: every case stubs it, then imports a fresh copy.
async function load(env: Record<string, string>) {
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.stubEnv("VITE_RPC_URL_31337", "");
  vi.stubEnv("VITE_RPC_URL_31338", "");
  vi.stubEnv("VITE_DEFAULT_CHAIN_ID", "");
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  return import("./chains");
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("served chains", () => {
  it("serves only the chains with a deployment and an RPC", async () => {
    const chains = await load({ VITE_RPC_URL_31338: "http://127.0.0.1:8546" });
    expect(chains.SERVED_CHAINS.map((c) => c.id)).toEqual([31338]);
    expect(chains.SERVED_CHAINS[0].rpcUrls.default.http).toEqual(["http://127.0.0.1:8546"]);
    expect(chains.isServedChain(31337)).toBe(false);
  });

  it("refuses to start with no chain to serve", async () => {
    await expect(load({})).rejects.toThrow(/No chain to serve/);
  });

  it("takes the default chain from the environment only when it is served", async () => {
    const both = { VITE_RPC_URL_31337: "http://127.0.0.1:8545", VITE_RPC_URL_31338: "http://127.0.0.1:8546" };
    expect((await load({ ...both, VITE_DEFAULT_CHAIN_ID: "31338" })).DEFAULT_CHAIN_ID).toBe(31338);
    expect((await load({ ...both, VITE_DEFAULT_CHAIN_ID: "1" })).DEFAULT_CHAIN_ID).toBe(31337);
  });

  it("ignores a public chain without a deployment even when its RPC is set", async () => {
    const chains = await load({ VITE_RPC_URL_31337: "http://127.0.0.1:8545", VITE_RPC_URL_1: "https://rpc.example" });
    expect(chains.SERVED_CHAINS.map((c) => c.id)).toEqual([31337]);
  });
});
