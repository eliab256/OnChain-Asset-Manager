import { useSession } from "../session/context";
import type { paths } from "./schema.generated";

/** The `chainId` path parameter the API accepts: one per deployments/<chainId>.json. */
export type ApiChainId = paths["/v1/{chainId}/indexes"]["get"]["parameters"]["path"]["chainId"];

/** Chain id of the session (the wallet's chain, or the one picked in the header) as the API's path parameter. */
export function useApiChainId(): ApiChainId {
  // A chain the API doesn't know answers 404 CHAIN_NOT_SUPPORTED: the pages show it, on-chain actions still work.
  const { chainId } = useSession();
  return String(chainId) as ApiChainId;
}
