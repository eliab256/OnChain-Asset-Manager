// Security headers of the production front-end, built from the same VITE_* variables the bundle uses, so the
// Content-Security-Policy allows exactly the API and the RPCs the app talks to (docs/front-end.md, "Security headers").
// Development (`npm run dev`) sends none: Vite's dev server injects an inline script and its own websocket.

/**
 * WalletConnect, only with a project id: the relay between the page and the wallet on the phone (wss and https), its
 * RPC, its telemetry and the Verify API iframe, which lets the wallet check the dApp's domain. From Reown's CSP page,
 * without the hosts of their AppKit modal (wallet explorer, notify, push, social login, Coinbase), which we don't use.
 */
const WALLETCONNECT_CONNECT = [
  "https://rpc.walletconnect.com",
  "https://rpc.walletconnect.org",
  "https://relay.walletconnect.com",
  "https://relay.walletconnect.org",
  "wss://relay.walletconnect.com",
  "wss://relay.walletconnect.org",
  "https://pulse.walletconnect.com",
  "https://pulse.walletconnect.org",
];
const WALLETCONNECT_FRAMES = ["https://verify.walletconnect.com", "https://verify.walletconnect.org"];

/** Same default as src/api/client.ts. */
const DEFAULT_API_URL = "http://localhost:3001";

/** anvil and the mainnet fork: the chains of src/wallet/chains.ts LOCAL_CHAIN_IDS (a test keeps the two equal). */
export const LOCAL_CHAIN_IDS: readonly number[] = [31337, 31338];

/** Chain ids with an RPC configured (VITE_RPC_URL_<chainId>). */
function rpcChains(env: Record<string, string | undefined>): number[] {
  return Object.entries(env)
    .filter(([key, value]) => /^VITE_RPC_URL_\d+$/.test(key) && value)
    .map(([key]) => Number(key.slice("VITE_RPC_URL_".length)));
}

/**
 * A build that serves a public chain (any RPC outside anvil and the fork) is for a public HTTPS site: the API and
 * every RPC must be https:// (wss:// for a socket), the anvil test wallets must be off and the default chain must be
 * one the build serves. An http:// origin would be blocked as mixed content, a local RPC left in the configuration
 * would end up in the policy. Fails the build with the variable to fix (apps/web/.env.example lists them all).
 */
export function assertPublicReady(env: Record<string, string | undefined>): void {
  if (!rpcChains(env).some((id) => !LOCAL_CHAIN_IDS.includes(id))) return;
  const urls: [string, string][] = [
    ["VITE_API_URL", env.VITE_API_URL || DEFAULT_API_URL],
    ...Object.entries(env).filter((e): e is [string, string] => /^VITE_RPC_URL_\d+$/.test(e[0]) && !!e[1]),
  ];
  const insecure = urls.filter(([, url]) => !/^(https|wss):\/\//.test(url)).map(([name]) => name);
  if (insecure.length > 0) {
    throw new Error(
      `This build serves a public chain, so every endpoint must be https:// (or wss://): fix ${insecure.join(", ")}. ` +
        "Leave the local chains (VITE_RPC_URL_31337, VITE_RPC_URL_31338) out of a public build.",
    );
  }
  // The anvil test wallets sign through the node: in a public bundle they would only be dead code and a leak.
  if (env.VITE_DEV_WALLETS === "true") {
    throw new Error("This build serves a public chain: set VITE_DEV_WALLETS=false (the anvil test wallets are for local chains only).");
  }
  const defaultChain = Number(env.VITE_DEFAULT_CHAIN_ID);
  if (env.VITE_DEFAULT_CHAIN_ID && !rpcChains(env).includes(defaultChain)) {
    throw new Error(`VITE_DEFAULT_CHAIN_ID=${env.VITE_DEFAULT_CHAIN_ID} has no VITE_RPC_URL_${env.VITE_DEFAULT_CHAIN_ID}: set it to a chain this build serves.`);
  }
}

/** Origin (scheme, host, port) of a URL; the CSP matches origins, and a path or a key in the URL must not leak in. */
function origin(url: string, name: string): string {
  try {
    return new URL(url).origin;
  } catch {
    throw new Error(`${name} is not a URL: the Content-Security-Policy can't allow it`);
  }
}

/** Origins the page may connect to: the API and every configured RPC (VITE_RPC_URL_<chainId>). */
export function appOrigins(env: Record<string, string | undefined>): string[] {
  const out = new Set<string>([origin(env.VITE_API_URL || DEFAULT_API_URL, "VITE_API_URL")]);
  for (const [key, value] of Object.entries(env)) {
    if (/^VITE_RPC_URL_\d+$/.test(key) && value) out.add(origin(value, key));
  }
  return [...out].sort();
}

export interface SecurityHeadersOptions {
  /** Report violations without blocking: the first deploy, to see that nothing legitimate is blocked. */
  reportOnly?: boolean;
}

/** Header name -> value, for any host (Netlify and Cloudflare `_headers`, nginx `add_header`). */
export function securityHeaders(env: Record<string, string | undefined>, options: SecurityHeadersOptions = {}): Record<string, string> {
  const walletConnect = Boolean(env.VITE_WALLETCONNECT_PROJECT_ID);
  const directives: [string, string[]][] = [
    ["default-src", ["'self'"]],
    // No inline script and no eval in the bundle (checked on 2026-12-20): the strictest setting.
    ["script-src", ["'self'"]],
    // React 19 and RainbowKit's modal create <style> elements at runtime; a nonce would need a server per request.
    ["style-src", ["'self'", "'unsafe-inline'"]],
    // RainbowKit's wallet and chain icons are data: URIs.
    ["img-src", ["'self'", "data:"]],
    ["font-src", ["'self'"]],
    ["connect-src", ["'self'", ...appOrigins(env), ...(walletConnect ? WALLETCONNECT_CONNECT : [])]],
    ["frame-src", walletConnect ? WALLETCONNECT_FRAMES : ["'none'"]],
    // No other site may frame the page (clickjacking on "sign" buttons).
    ["frame-ancestors", ["'none'"]],
    ["object-src", ["'none'"]],
    ["base-uri", ["'self'"]],
    ["form-action", ["'self'"]],
  ];
  const csp = directives.map(([name, sources]) => `${name} ${sources.join(" ")}`).join("; ");
  return {
    [options.reportOnly ? "Content-Security-Policy-Report-Only" : "Content-Security-Policy"]: csp,
    "X-Content-Type-Options": "nosniff",
    // The full URL stays on this site; other sites get only the origin, on HTTPS only.
    "Referrer-Policy": "strict-origin-when-cross-origin",
    // frame-ancestors for browsers that predate it.
    "X-Frame-Options": "DENY",
    // A public site stays on HTTPS once visited (a year); browsers ignore it over http://, so local builds are
    // unaffected. No includeSubDomains or preload: they bind every subdomain and are hard to undo.
    "Strict-Transport-Security": "max-age=31536000",
  };
}
