import { Button } from "../components/ui/Button";
import { Icon } from "../components/ui/Icon";
import { Modal } from "../components/ui/Modal";
import { useI18n } from "../i18n/context";

interface SignInProps {
  open: boolean;
  onClose: () => void;
  address: string | null;
  chainId: number;
  onSign: () => void;
}

// Stand-in for the SIWE (EIP-4361) message shown by RainbowKitAuthenticationProvider.
export function SignInDialog({ open, onClose, address, chainId, onSign }: SignInProps) {
  const { t } = useI18n();
  const rows: [string, string][] = [
    [t.account.siweDomain, window.location.host],
    [t.account.siweAddress, address ?? "-"],
    [t.account.siweChain, String(chainId)],
    [t.account.siweExpires, t.account.siweExpiresValue],
  ];
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t.account.siweTitle}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t.common.cancel}
          </Button>
          <Button onClick={onSign} disabled={!address}>
            <Icon name="signature" className="size-4" />
            {t.account.signMessage}
          </Button>
        </>
      }
    >
      <p className="mb-4 text-sm text-ink-700">{t.account.siweBody}</p>
      <dl className="divide-y divide-ink-100 rounded-xl border border-ink-100 bg-ink-50 text-sm">
        {rows.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-4 px-4 py-2.5">
            <dt className="text-ink-500">{k}</dt>
            <dd className="truncate font-mono text-xs text-ink-900">{v}</dd>
          </div>
        ))}
      </dl>
    </Modal>
  );
}
