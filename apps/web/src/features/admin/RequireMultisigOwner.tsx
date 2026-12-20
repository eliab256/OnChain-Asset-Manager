import type { ReactNode } from "react";
import { useI18n } from "../../i18n/context";
import { NotFoundPage } from "../../pages/NotFoundPage";
import { useSession } from "../../session/context";

/**
 * Renders the admin area only for a signed-in MultiSig owner. Anyone else gets the
 * ordinary 404, so the page does not reveal that it exists.
 *
 * This hides UI only: the real protection is on-chain (only the MultiSig holds the roles,
 * and confirmations need an owner's EIP-712 signature) and in the API session checks.
 */
export function RequireMultisigOwner({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const { isAdmin, isAdminPending } = useSession();
  // While the session or the owners load, a 404 would flash for a real owner opening /admin directly.
  if (isAdminPending) return <p className="py-16 text-center text-sm text-ink-500">{t.common.loading}</p>;
  return isAdmin ? <>{children}</> : <NotFoundPage />;
}
