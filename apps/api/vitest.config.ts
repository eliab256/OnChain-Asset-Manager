import { defineConfig } from "vitest/config";

// Two projects, as in the indexer (api.md §5): unit tests next to the sources, with no DB and no RPC, and
// integration tests against a real Postgres (database oam_test) and, from step 3 of the roadmap, anvil.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["src/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "integration",
          include: ["test/**/*.integration.test.ts"],
          globalSetup: ["./test/setup/globalSetup.ts"],
          testTimeout: 30_000,
          hookTimeout: 60_000,
          // One process, one file at a time: the files share the same database (oam_test, also the indexer's) and anvil.
          pool: "forks",
          poolOptions: { forks: { singleFork: true } },
        },
      },
    ],
  },
});
