// The anvil node of the indexer's integration tests (indexer.md §3): probeAnvil and testRpcUrl of @oam/test-utils
// bound to apps/indexer/.env.
import { probeAnvil as sharedProbeAnvil, testRpcUrl as sharedTestRpcUrl, type AnvilProbe } from "@oam/test-utils";
import { INDEXER_ENV_FILE } from "./env.js";

export { ANVIL_CHAIN_ID, type AnvilProbe } from "@oam/test-utils";

/** TEST_RPC_URL from apps/indexer/.env, or anvil's default port. */
export function testRpcUrl(): string {
  return sharedTestRpcUrl(INDEXER_ENV_FILE);
}

/** Checks that TEST_RPC_URL is anvil with the deployment of deployments/31337.json. */
export function probeAnvil(): Promise<AnvilProbe> {
  return sharedProbeAnvil(testRpcUrl());
}
