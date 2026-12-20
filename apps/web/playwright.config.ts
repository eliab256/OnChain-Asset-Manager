import { defineConfig } from "@playwright/test";

// End-to-end tests against the local stack started by `make start` (anvil with the snapshot, indexer, API and the
// front-end in development mode, with the anvil test wallets). Nothing is started here: run `make start` first.
// Files are *.e2e.ts so vitest (which picks *.test.ts and *.spec.ts) never runs them.
export default defineConfig({
  testDir: "e2e",
  testMatch: "**/*.e2e.ts",
  // One chain, one indexer: tests change shared state (balances, notifications) and run one after the other.
  workers: 1,
  fullyParallel: false,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  reporter: "list",
  use: {
    // The system Chrome: no browser download for the project.
    channel: "chrome",
    viewport: { width: 1280, height: 800 },
    trace: "retain-on-failure",
  },
  projects: [
    // The app in development mode with the anvil test wallets (make start).
    { name: "dev", testIgnore: "**/csp.e2e.ts", use: { baseURL: process.env.E2E_BASE_URL ?? "http://localhost:5173" } },
    // The production build behind its security headers (vite preview, started below).
    { name: "production", testMatch: "**/csp.e2e.ts", use: { baseURL: "http://localhost:4173" } },
  ],
  webServer: {
    command: "npm run build && npx vite preview --port 4173 --strictPort",
    url: "http://localhost:4173",
    reuseExistingServer: true,
    timeout: 180_000,
  },
});
