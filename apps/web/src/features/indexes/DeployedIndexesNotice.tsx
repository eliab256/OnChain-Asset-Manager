import { Link } from "react-router";
import { useApiChainId } from "../../api/chain";
import { api } from "../../api/client";
import { Banner } from "../../components/ui/Banner";
import { useI18n } from "../../i18n/context";

/**
 * Until the list and detail pages read the API (step 2 of the front-end roadmap), the demo indexes can't be traded:
 * this links the indexes really deployed on the session's chain. Nothing when the API doesn't answer or has none.
 */
export function DeployedIndexesNotice({ className }: { className?: string }) {
  const { t } = useI18n();
  const chainId = useApiChainId();
  const list = api.useQuery("get", "/v1/{chainId}/indexes", { params: { path: { chainId } } });
  const indexes = list.data?.data ?? [];
  if (indexes.length === 0) return null;

  return (
    <Banner tone="brand" icon="link" title={t.indexDetail.deployedTitle} className={className}>
      <p>{t.indexDetail.deployedBody}</p>
      <ul className="mt-2 flex flex-wrap gap-2">
        {indexes.map((i) => (
          <li key={i.address}>
            <Link to={`/index/${i.address}`} className="font-semibold text-brand-700 underline hover:text-brand-600">
              {i.name} ({i.symbol})
            </Link>
          </li>
        ))}
      </ul>
    </Banner>
  );
}
