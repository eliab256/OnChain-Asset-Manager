import { keepPreviousData } from "@tanstack/react-query";
import { useApiChainId } from "../../api/chain";
import { api } from "../../api/client";
import { useChainNow } from "../../lib/chainTime";
import type { Period } from "../../lib/periods";
import { mergeActivity } from "./activity";
import { navRange, sharePriceSeries } from "./navSeries";

const ACTIVITY_ROWS = 15;
const TOP_HOLDERS = 10;

export function useIndexList() {
  const chainId = useApiChainId();
  return api.useQuery("get", "/v1/{chainId}/indexes", { params: { path: { chainId } } });
}

export function useIndexDetail(index: string) {
  const chainId = useApiChainId();
  return api.useQuery("get", "/v1/{chainId}/indexes/{index}", { params: { path: { chainId, index } } });
}

export function useIndexComposition(index: string) {
  const chainId = useApiChainId();
  return api.useQuery("get", "/v1/{chainId}/indexes/{index}/composition", { params: { path: { chainId, index } } });
}

/** Stats over the API's default period: the 30 days before the last indexed block. */
export function useIndexStats(index: string) {
  const chainId = useApiChainId();
  return api.useQuery("get", "/v1/{chainId}/indexes/{index}/stats", { params: { path: { chainId, index } } });
}

export function useIndexHolders(index: string) {
  const chainId = useApiChainId();
  return api.useQuery("get", "/v1/{chainId}/indexes/{index}/holders", { params: { path: { chainId, index }, query: { limit: TOP_HOLDERS } } });
}

/**
 * Share price over `period`, ending at chain time. Keeps the previous series while a new block moves the range, so
 * the chart doesn't blink at every refresh.
 */
export function useSharePriceHistory(index: string, period: Period) {
  const chainId = useApiChainId();
  const now = useChainNow();
  const range = now === undefined ? undefined : navRange(period, now);
  const query = api.useQuery(
    "get",
    "/v1/{chainId}/indexes/{index}/nav",
    { params: { path: { chainId, index }, query: range ?? { from: "", to: "" } } },
    { enabled: range !== undefined, placeholderData: keepPreviousData },
  );
  return { ...query, points: query.data ? sharePriceSeries(query.data.data) : undefined };
}

/** Newest trades, rebalances and fee collections, merged in chain order. */
export function useIndexActivity(index: string) {
  const chainId = useApiChainId();
  const page = { params: { path: { chainId, index }, query: { limit: ACTIVITY_ROWS } } };
  const trades = api.useQuery("get", "/v1/{chainId}/indexes/{index}/trades", page);
  const rebalances = api.useQuery("get", "/v1/{chainId}/indexes/{index}/rebalances", page);
  const fees = api.useQuery("get", "/v1/{chainId}/indexes/{index}/fees", page);
  const ready = trades.data && rebalances.data && fees.data;
  return {
    rows: ready ? mergeActivity(trades.data.data, rebalances.data.data, fees.data.data, ACTIVITY_ROWS) : undefined,
    error: trades.error ?? rebalances.error ?? fees.error,
    isPending: trades.isPending || rebalances.isPending || fees.isPending,
  };
}
