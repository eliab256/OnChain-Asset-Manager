import { servedChain } from "../wallet/chains";

/** Link to a transaction on the chain's block explorer; undefined on chains without one (anvil, the fork). */
export function txUrl(chainId: number, hash: string): string | undefined {
  const base = servedChain(chainId)?.blockExplorers?.default.url;
  return base ? `${base}/tx/${hash}` : undefined;
}

export function addressUrl(chainId: number, address: string): string | undefined {
  const base = servedChain(chainId)?.blockExplorers?.default.url;
  return base ? `${base}/address/${address}` : undefined;
}
