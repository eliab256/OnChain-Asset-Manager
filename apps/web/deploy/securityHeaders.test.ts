import { describe, expect, it, vi } from "vitest";
import { appOrigins, assertPublicReady, LOCAL_CHAIN_IDS, securityHeaders } from "./securityHeaders";

const env = {
  VITE_API_URL: "https://api.example.com/",
  VITE_RPC_URL_11155111: "https://sepolia.infura.io/v3/SECRETKEY",
  VITE_RPC_URL_1: "https://eth.example.org:8443/path",
  VITE_DEV_WALLETS: "false",
};

function directives(csp: string): Record<string, string[]> {
  return Object.fromEntries(csp.split("; ").map((d) => [d.split(" ")[0] ?? "", d.split(" ").slice(1)]));
}

describe("appOrigins", () => {
  it("keeps only the origins of the API and of every RPC, never paths or keys", () => {
    expect(appOrigins(env)).toEqual(["https://api.example.com", "https://eth.example.org:8443", "https://sepolia.infura.io"]);
  });

  it("uses the API's default and ignores unrelated variables", () => {
    expect(appOrigins({ VITE_RPC_URL_31337: "http://127.0.0.1:8545", VITE_RPC_URL_X: "https://nope.example" })).toEqual([
      "http://127.0.0.1:8545",
      "http://localhost:3001",
    ]);
  });

  it("refuses a variable that isn't a URL", () => {
    expect(() => appOrigins({ VITE_API_URL: "api.example.com" })).toThrow("VITE_API_URL");
  });
});

describe("securityHeaders", () => {
  it("allows scripts only from the site, styles inline, data: images, and connections only to the API and the RPCs", () => {
    const csp = directives(securityHeaders(env)["Content-Security-Policy"] ?? "");
    expect(csp["script-src"]).toEqual(["'self'"]);
    expect(csp["style-src"]).toEqual(["'self'", "'unsafe-inline'"]);
    expect(csp["img-src"]).toEqual(["'self'", "data:"]);
    expect(csp["connect-src"]).toEqual(["'self'", "https://api.example.com", "https://eth.example.org:8443", "https://sepolia.infura.io"]);
    expect(csp["frame-src"]).toEqual(["'none'"]);
    expect(csp["frame-ancestors"]).toEqual(["'none'"]);
    expect(csp["object-src"]).toEqual(["'none'"]);
    expect(JSON.stringify(csp)).not.toContain("SECRETKEY");
    expect(JSON.stringify(csp)).not.toMatch(/unsafe-eval/);
  });

  it("adds WalletConnect's relay, RPC, telemetry and Verify iframe only with a project id", () => {
    const csp = directives(securityHeaders({ ...env, VITE_WALLETCONNECT_PROJECT_ID: "abc" })["Content-Security-Policy"] ?? "");
    expect(csp["connect-src"]).toContain("wss://relay.walletconnect.org");
    expect(csp["connect-src"]).toContain("https://rpc.walletconnect.com");
    expect(csp["frame-src"]).toEqual(["https://verify.walletconnect.com", "https://verify.walletconnect.org"]);
  });

  it("switches to Report-Only on request and sends the other headers either way", () => {
    const headers = securityHeaders(env, { reportOnly: true });
    expect(Object.keys(headers)).toEqual([
      "Content-Security-Policy-Report-Only",
      "X-Content-Type-Options",
      "Referrer-Policy",
      "X-Frame-Options",
      "Strict-Transport-Security",
    ]);
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
  });
});

describe("assertPublicReady", () => {
  it("lets a local build use http:// endpoints", () => {
    expect(() => assertPublicReady({ VITE_API_URL: "http://localhost:3001", VITE_RPC_URL_31337: "http://127.0.0.1:8545" })).not.toThrow();
    expect(() => assertPublicReady({})).not.toThrow();
  });

  it("requires https:// (or wss://) for the API and every RPC once a public chain is served", () => {
    expect(() => assertPublicReady({ VITE_API_URL: "https://api.example.com", VITE_RPC_URL_11155111: "https://sepolia.example.org/k" })).not.toThrow();
    expect(() => assertPublicReady({ VITE_API_URL: "https://api.example.com", VITE_RPC_URL_1: "wss://eth.example.org" })).not.toThrow();
    expect(() => assertPublicReady({ VITE_RPC_URL_11155111: "https://sepolia.example.org" })).toThrow("VITE_API_URL");
    expect(() =>
      assertPublicReady({ VITE_API_URL: "https://api.example.com", VITE_RPC_URL_11155111: "https://s.example.org", VITE_RPC_URL_31337: "http://127.0.0.1:8545" }),
    ).toThrow("VITE_RPC_URL_31337");
  });

  it("refuses the anvil test wallets and a default chain the build doesn't serve", () => {
    const pub = { VITE_API_URL: "https://api.example.com", VITE_RPC_URL_11155111: "https://s.example.org" };
    expect(() => assertPublicReady({ ...pub, VITE_DEV_WALLETS: "true" })).toThrow("VITE_DEV_WALLETS=false");
    expect(() => assertPublicReady({ ...pub, VITE_DEFAULT_CHAIN_ID: "31337" })).toThrow("VITE_DEFAULT_CHAIN_ID=31337");
    expect(() => assertPublicReady({ ...pub, VITE_DEV_WALLETS: "false", VITE_DEFAULT_CHAIN_ID: "11155111" })).not.toThrow();
    // A local build keeps both.
    expect(() => assertPublicReady({ VITE_RPC_URL_31337: "http://127.0.0.1:8545", VITE_DEV_WALLETS: "true", VITE_DEFAULT_CHAIN_ID: "31337" })).not.toThrow();
  });

  it("knows the same local chains as the app", async () => {
    // chains.ts refuses to load without a served chain: give it one.
    vi.stubEnv("VITE_RPC_URL_31337", "http://127.0.0.1:8545");
    const app = await import("../src/wallet/chains");
    expect([...LOCAL_CHAIN_IDS].sort()).toEqual([...app.LOCAL_CHAIN_IDS].sort());
    vi.unstubAllEnvs();
  });
});
