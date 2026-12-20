import { useState } from "react";
import type { Schemas } from "../../api/schema.generated";
import { sharesToNumber, toBigInt, usdToNumber } from "../../api/units";
import { Address } from "../../components/ui/Address";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { Segmented } from "../../components/ui/Tabs";
import { useI18n } from "../../i18n/context";
import { shortAddress, useFormat } from "../../lib/format";
import { useIndexList } from "../indexes/queries";
import { parseUsd, pricePerShare } from "../personal/prices";
import { useDeclareTransferCost, useMarkNotificationsRead } from "../personal/queries";

/**
 * Shares received from another person: the user declares what they paid (per share or in total), so the P&L of their
 * group counts them. Only they see the price; the Index metrics don't change.
 */
export function SharesReceivedDialog({ transfer, onClose }: { transfer: Schemas["PendingTransferCost"]; onClose: () => void }) {
  const { t } = useI18n();
  const f = useFormat();
  const declare = useDeclareTransferCost();
  const markRead = useMarkNotificationsRead();
  const indexes = useIndexList();
  const [mode, setMode] = useState<"perShare" | "total">("perShare");
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  const shares = toBigInt(transfer.value);
  const amount = parseUsd(value);
  const price = amount === null ? null : pricePerShare(amount, mode, shares);
  const symbol = indexes.data?.data.find((i) => i.address === transfer.index)?.symbol ?? shortAddress(transfer.index);

  const save = async () => {
    if (price === null) return;
    setSaving(true);
    setFailed(false);
    try {
      await declare(transfer, price);
      // The SHARES_RECEIVED notification of this transfer has done its job.
      await markRead([{ type: "SHARES_RECEIVED", dedupKey: `${transfer.txHash}:${transfer.logIndex}` }]);
      onClose();
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={t.priceModal.title}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t.priceModal.later}
          </Button>
          <Button onClick={() => void save()} disabled={price === null || saving}>
            {t.priceModal.save}
          </Button>
        </>
      }
    >
      <p className="text-sm text-ink-700">{t.priceModal.body}</p>
      <dl className="mt-4 grid grid-cols-1 gap-3 rounded-xl bg-ink-50 p-4 text-sm sm:grid-cols-3">
        <div>
          <dt className="text-xs text-ink-500">{t.priceModal.sender}</dt>
          <dd className="mt-0.5">
            <Address address={transfer.from} />
          </dd>
        </div>
        <div>
          <dt className="text-xs text-ink-500">{t.priceModal.index}</dt>
          <dd className="mt-0.5 font-semibold">{symbol}</dd>
        </div>
        <div>
          <dt className="text-xs text-ink-500">{t.priceModal.shares}</dt>
          <dd className="mt-0.5 font-semibold tabular-nums">{f.number(sharesToNumber(transfer.value), 4)}</dd>
        </div>
      </dl>

      <div className="mt-5 flex flex-col gap-3">
        <Segmented
          label={t.priceModal.mode}
          block
          value={mode}
          onChange={setMode}
          items={[
            { id: "perShare", label: t.priceModal.perShare },
            { id: "total", label: t.priceModal.totalPaid },
          ]}
        />
        <label className="relative block">
          <span className="sr-only">{mode === "perShare" ? t.priceModal.perShare : t.priceModal.totalPaid}</span>
          <input
            inputMode="decimal"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="0.00"
            className="w-full py-3 pr-16 text-lg tabular-nums"
          />
          <span className="absolute top-1/2 right-4 -translate-y-1/2 text-sm font-semibold text-ink-500">USD</span>
        </label>
        <p className="text-xs text-ink-500">{t.priceModal.giftHint}</p>
        {price !== null && mode === "total" && <p className="text-sm text-ink-500">{t.priceModal.resulting(f.usd(usdToNumber(price.toString())))}</p>}
        {failed && <p className="text-sm text-loss-700">{t.priceModal.failed}</p>}
      </div>
    </Modal>
  );
}
