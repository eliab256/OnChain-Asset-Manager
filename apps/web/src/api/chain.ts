import { CHAINS } from "../session/context";
import { useSession } from "../session/context";
import type { paths } from "./schema.generated";

/** The `chainId` path parameter the API accepts: one per deployments/<chainId>.json. */
export type ApiChainId = paths["/v1/{chainId}/indexes"]["get"]["parameters"]["path"]["chainId"];

/** Chain id of the session (the wallet's chain, or the one picked in the header) as the API's path parameter. */
export function useApiChainId(): ApiChainId {
  const { chain } = useSession();
  return String(CHAINS[chain].id) as ApiChainId;
}
