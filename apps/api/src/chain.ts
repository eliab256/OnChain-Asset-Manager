// viem clients of the API, one per chain with RPC_URL_<chainId> (api.md §2, "RPC"). The API reads from the DB; the
// RPC serves only the answers that must be checked on chain (SIWE with ERC-1271, signatures of linked smart wallets,
// MultiSig signatures, ETH balance of the MultiSig).
import type { SupportedChainId } from "@oam/abi";
import { maskUrl } from "@oam/node-utils";
import { supportedChains } from "@oam/sdk";
import { createPublicClient, defineChain, http, type Chain, type HttpTransport, type PublicClient } from "viem";

/**
 * Time limit of one RPC request. Shorter than the indexer's 10 s: a user is waiting for the answer, and an RPC
 * that does not answer in 5 s is better reported as 503 than waited for.
 */
export const RPC_TIMEOUT_MS = 5_000;
/** One retry inside viem, to absorb a blip; the user retries the rest. */
export const RPC_RETRY_COUNT = 1;

export type ChainClient = PublicClient<HttpTransport, Chain>;
/** The clients by chain id. A supported chain missing here has no RPC: its on-chain endpoints answer 503. */
export type ChainClients = ReadonlyMap<SupportedChainId, ChainClient>;

/** Thrown at startup when an RPC_URL_<chainId> serves a different chain. */
export class ChainIdMismatchError extends Error {
  constructor(
    readonly expected: number,
    readonly actual: number,
    readonly url: string,
  ) {
    super(`RPC_URL_${expected} (${maskUrl(url)}) serves chain ${actual}`);
    this.name = "ChainIdMismatchError";
  }
}

export type ChainCheck =
  | { chainId: SupportedChainId; url: string; status: "ok" }
  | { chainId: SupportedChainId; url: string; status: "unreachable"; error: unknown };

/** Creates one HTTP client per configured chain. Nothing here touches the network. */
export function createChainClients(rpcUrls: ReadonlyMap<SupportedChainId, string>): ChainClients {
  const clients = new Map<SupportedChainId, ChainClient>();
  for (const [chainId, url] of rpcUrls) {
    clients.set(
      chainId,
      createPublicClient({
        chain: chainOf(chainId, url),
        transport: http(url, { timeout: RPC_TIMEOUT_MS, retryCount: RPC_RETRY_COUNT }),
      }),
    );
  }
  return clients;
}

/**
 * Checks at startup that every RPC serves the chain of its variable. A wrong chain id stops the startup
 * (ChainIdMismatchError): a signature checked on the wrong chain would be accepted or refused for the wrong reason.
 * An RPC that does not answer does not stop it: it is reported, and its endpoints answer 503 until it is back.
 */
export async function checkChainClients(clients: ChainClients, rpcUrls: ReadonlyMap<SupportedChainId, string>): Promise<ChainCheck[]> {
  return Promise.all(
    [...clients].map(async ([chainId, client]): Promise<ChainCheck> => {
      const url = rpcUrls.get(chainId) ?? "";
      let actual: number;
      try {
        actual = await client.getChainId();
      } catch (error) {
        return { chainId, url, status: "unreachable", error };
      }
      if (actual !== chainId) throw new ChainIdMismatchError(chainId, actual, url);
      return { chainId, url, status: "ok" };
    }),
  );
}

/**
 * The chain definition of the SDK (supportedChains has every deployed chain viem knows), or a minimal one for a
 * chain the SDK does not map yet.
 */
function chainOf(chainId: SupportedChainId, url: string): Chain {
  return (
    supportedChains.find((chain) => chain.id === chainId) ??
    defineChain({
      id: chainId,
      name: `chain ${chainId}`,
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [url] } },
    })
  );
}
