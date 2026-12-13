import { describe, expect, it } from "vitest";
import { ConfigError, configSecrets, DEFAULT_FRONTEND_ORIGIN, DEFAULT_PORT, describeConfig, loadConfig } from "./config.js";

const valid = {
  DATABASE_URL: "postgresql://oam:secret@localhost:5434/oam",
};

function problemsOf(env: NodeJS.ProcessEnv): readonly string[] {
  return problemsWithChains(env, undefined);
}

function problemsWithChains(env: NodeJS.ProcessEnv, chainIds: readonly number[] | undefined): readonly string[] {
  try {
    loadConfig(env, chainIds);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  throw new Error("expected a ConfigError");
}

describe("loadConfig", () => {
  it("applies the defaults: port 3001, Vite origin, no RPC", () => {
    const config = loadConfig(valid);

    expect(config.port).toBe(DEFAULT_PORT);
    expect(config.frontendOrigin).toBe(DEFAULT_FRONTEND_ORIGIN);
    expect(config.rpcUrls.size).toBe(0);
    expect(config.trustProxy).toBe(0);
    expect(config.host).toBe("127.0.0.1");
  });

  it("reads HOST as an IP address or localhost", () => {
    expect(loadConfig({ ...valid, HOST: "0.0.0.0" }).host).toBe("0.0.0.0");
    expect(loadConfig({ ...valid, HOST: "::1" }).host).toBe("::1");
    expect(problemsOf({ ...valid, HOST: "example.com" })).toEqual(["HOST=example.com must be an IP address (127.0.0.1, 0.0.0.0, ::1…) or localhost"]);
  });

  it("reads TRUST_PROXY as an integer >= 0", () => {
    expect(loadConfig({ ...valid, TRUST_PROXY: "1" }).trustProxy).toBe(1);
    expect(problemsOf({ ...valid, TRUST_PROXY: "-1" })).toEqual(["TRUST_PROXY=-1 must be an integer >= 0"]);
  });

  it("reads one RPC per chain from RPC_URL_<chainId>, in chain id order, skipping blank ones", () => {
    const config = loadConfig({
      ...valid,
      RPC_URL_31338: "http://127.0.0.1:8546",
      RPC_URL_31337: " http://127.0.0.1:8545 ",
      RPC_URL_1: " ",
    });

    expect([...config.rpcUrls]).toEqual([
      [31337, "http://127.0.0.1:8545"],
      [31338, "http://127.0.0.1:8546"],
    ]);
  });

  it("lists every problem at once", () => {
    expect(
      problemsOf({
        PORT: "70000",
        FRONTEND_ORIGIN: "http://localhost:5173/app",
        RPC_URL_1: "https://eth.example",
        RPC_URL_ANVIL: "http://127.0.0.1:8545",
        RPC_URL_31337: "ws://127.0.0.1:8545",
      }),
    ).toEqual([
      "PORT=70000 must be at most 65535",
      "DATABASE_URL is missing",
      "FRONTEND_ORIGIN=http://localhost:5173/app must be an origin only (scheme, host and port, no path, query or credentials)",
      "RPC_URL_1 names chain 1, which has no deployments/1.json (supported: 31337, 31338)",
      "RPC_URL_31337 must start with http:// or https://",
      "RPC_URL_ANVIL: the part after RPC_URL_ must be a chain id",
    ]);
  });

  it("has a default FRONTEND_ORIGIN only while every chain is a dev chain", () => {
    expect(loadConfig(valid, [31337, 31338]).frontendOrigin).toBe(DEFAULT_FRONTEND_ORIGIN);
    expect(problemsWithChains(valid, [1, 31337])).toEqual(["FRONTEND_ORIGIN is missing (required when a supported chain is not a dev chain)"]);
    expect(loadConfig({ ...valid, FRONTEND_ORIGIN: "https://app.example.com" }, [1]).frontendOrigin).toBe("https://app.example.com");
  });

  it("accepts an origin with a trailing slash and drops it", () => {
    expect(loadConfig({ ...valid, FRONTEND_ORIGIN: "https://app.example.com/" }).frontendOrigin).toBe("https://app.example.com");
  });

  it.each([["ftp://app.example.com"], ["https://user:pw@app.example.com"], ["https://app.example.com?x=1"], ["app.example.com"]])(
    "rejects %s as FRONTEND_ORIGIN",
    (origin) => {
      expect(problemsOf({ ...valid, FRONTEND_ORIGIN: origin })).toHaveLength(1);
    },
  );

  it("rejects a port that is not a positive integer", () => {
    expect(problemsOf({ ...valid, PORT: "0" })).toEqual(["PORT=0 must be a positive integer"]);
  });

  it("names the API in the error message", () => {
    expect(() => loadConfig({})).toThrow("Invalid API configuration");
  });
});

describe("describeConfig and configSecrets", () => {
  const config = loadConfig({ ...valid, RPC_URL_31337: "https://eth-mainnet.g.alchemy.com/v2/AbCdEf0123456789xyz" });

  it("masks the database password and the RPC key", () => {
    const described = describeConfig(config);

    expect(described.databaseUrl).toBe("postgresql://oam:***@localhost:5434/oam");
    expect(described.rpcUrls).toBe("31337=https://eth-mainnet.g.alchemy.com/***");
    expect(JSON.stringify(described)).not.toContain("AbCdEf0123456789xyz");
  });

  it("says when no RPC is configured", () => {
    expect(describeConfig(loadConfig(valid)).rpcUrls).toBe("none");
  });

  it("registers the RPC key and the database password as secrets", () => {
    expect(configSecrets(config)).toEqual(expect.arrayContaining(["AbCdEf0123456789xyz", "secret"]));
  });
});
