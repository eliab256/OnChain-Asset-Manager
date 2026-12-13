// The anvil node of the integration tests: started from outside (make dev, or anvil --load-state .anvil/31337.json),
// never by a test. The suites that need it skip with a title that says why when no node with the deployment of
// deployments/31337.json answers.
import { protocolAddresses } from "@oam/abi";
import { config as loadDotenv } from "dotenv";
import { createPublicClient, http, type PublicClient } from "viem";

export const ANVIL_CHAIN_ID = 31337;
const DEFAULT_TEST_RPC_URL = "http://127.0.0.1:8545";

/**
 * TEST_RPC_URL from the service's .env, or anvil's default port. Not RPC_URL: that one may point at a fork.
 * @param envFile Absolute path of the service's .env (variables already set win over it).
 */
export function testRpcUrl(envFile: string): string {
  loadDotenv({ path: envFile, quiet: true });
  const url = process.env["TEST_RPC_URL"];
  return url === undefined || url.trim() === "" ? DEFAULT_TEST_RPC_URL : url.trim();
}

export type AnvilProbe = { client: PublicClient; reason: undefined } | { client: undefined; reason: string };

/**
 * Connects to the test node and checks that it is anvil (31337) with the IndexManager of deployments/31337.json.
 * @param url The test node, from testRpcUrl.
 * @returns The client, or the reason the anvil suites are skipped.
 */
export async function probeAnvil(url: string): Promise<AnvilProbe> {
  const client = createPublicClient({ transport: http(url, { retryCount: 0, timeout: 5_000 }) });
  let chainId: number;
  try {
    chainId = await client.getChainId();
  } catch {
    return { client: undefined, reason: `no node at ${url}` };
  }
  if (chainId !== ANVIL_CHAIN_ID) return { client: undefined, reason: `node at ${url} has chain id ${chainId}, not ${ANVIL_CHAIN_ID}` };
  const code = await client.getCode({ address: protocolAddresses[ANVIL_CHAIN_ID].indexManager });
  if (code === undefined || code === "0x") return { client: undefined, reason: `no deployment of deployments/31337.json at ${url}` };
  return { client, reason: undefined };
}
