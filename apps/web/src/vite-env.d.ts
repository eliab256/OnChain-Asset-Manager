/// <reference types="vite/client" />

// Build-time variables (every VITE_* value is written into the bundle: never a secret). Reference and examples in
// apps/web/.env.example; local values in .env.development and .env.production, overrides in .env.local.
interface ImportMetaEnv {
  /** "true" adds the anvil test accounts to the wallet list (local chains only; a public build refuses it). */
  readonly VITE_DEV_WALLETS?: string;
  /** JSON-RPC of each chain to serve, e.g. VITE_RPC_URL_31337 (anvil), VITE_RPC_URL_11155111 (Sepolia). No fallback. */
  readonly [key: `VITE_RPC_URL_${number}`]: string | undefined;
  /** Chain selected on the first visit, among the served ones (otherwise the first served chain). */
  readonly VITE_DEFAULT_CHAIN_ID?: string;
  /** Base URL of @oam/api, without /v1. Default http://localhost:3001 (npm run dev --workspace @oam/api). */
  readonly VITE_API_URL?: string;
  /** Reown (WalletConnect) project id: without it only browser-extension wallets are listed. */
  readonly VITE_WALLETCONNECT_PROJECT_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
