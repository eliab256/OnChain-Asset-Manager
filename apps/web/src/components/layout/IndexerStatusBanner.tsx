import { useApiChainId } from "../../api/chain";
import { api } from "../../api/client";
import { ApiError } from "../../api/errors";
import { indexerHealth } from "../../api/indexerHealth";
import { useI18n } from "../../i18n/context";
import { useFormat } from "../../lib/format";
import { Banner } from "../ui/Banner";

const POLL_MS = 30_000;

/**
 * "Data behind" warning from getIndexerStatus, and a notice when the API doesn't serve the session's chain (on-chain
 * actions still work there). Silent when the API doesn't answer: the pages say that themselves.
 */
export function IndexerStatusBanner() {
  const { t } = useI18n();
  const fmt = useFormat();
  const chainId = useApiChainId();
  const status = api.useQuery("get", "/v1/{chainId}/indexer/status", { params: { path: { chainId } } }, { refetchInterval: POLL_MS });

  if (status.error instanceof ApiError && status.error.code === "CHAIN_NOT_SUPPORTED") {
    return (
      <Banner tone="ink" icon="globe" title={t.status.noApiTitle} className="mb-6">
        {t.status.noApiBody}
      </Banner>
    );
  }
  if (!status.data) return null;
  const health = indexerHealth(status.data.data, status.dataUpdatedAt);
  if (health.state === "ok") return null;

  return (
    <Banner icon="warning" title={health.state === "stopped" ? t.status.stoppedTitle : t.status.behindTitle} className="mb-6">
      {health.state === "stopped" ? t.status.stoppedBody(fmt.dateTime(health.since)) : t.status.behindBody(Number(health.lagBlocks))}
    </Banner>
  );
}
