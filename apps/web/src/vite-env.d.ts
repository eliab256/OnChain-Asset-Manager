/// <reference types="vite/client" />

// Variables read by src/wallet/ and src/api/. Values in .env.development and .env.production, overrides in .env.local.
interface ImportMetaEnv {
  /** "true" adds the anvil test accounts to the wallet list (dev only, never in a production build). */
  readonly VITE_DEV_WALLETS?: string;
  /** JSON-RPC of the local anvil chain (31337). Default http://127.0.0.1:8545. */
  readonly VITE_RPC_URL_31337?: string;
  /** JSON-RPC of the mainnet fork (31338). Default http://127.0.0.1:8545. */
  readonly VITE_RPC_URL_31338?: string;
  /** Base URL of @oam/api, without /v1. Default http://localhost:3001 (npm run dev --workspace @oam/api). */
  readonly VITE_API_URL?: string;
  /** WalletConnect Cloud project id: without it only browser wallets (MetaMask, Rabby, ...) are listed. */
  readonly VITE_WALLETCONNECT_PROJECT_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
