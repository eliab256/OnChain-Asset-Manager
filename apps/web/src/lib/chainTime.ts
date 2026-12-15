import { useBlock } from "wagmi";
import { useSession } from "../session/context";

const REFRESH_MS = 30_000;

/**
 * Time of the latest block of the session's chain, in ms. "Now" for periods, deadlines and proposals: on a local
 * chain the block time can be days away from the browser clock, and the contracts compare with block.timestamp.
 * Undefined until the first block is read.
 */
export function useChainNow(): number | undefined {
  const { chainId } = useSession();
  const block = useBlock({ chainId, query: { refetchInterval: REFRESH_MS } });
  return block.data ? Number(block.data.timestamp) * 1000 : undefined;
}
