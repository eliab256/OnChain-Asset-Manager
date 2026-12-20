import { IndexManagerCalls, MultiSigCalls, parseTransactionSubmitted, PriceFeedManagerCalls, type IndexManagerRole, type MethodParameters } from "@oam/sdk";
import { useState } from "react";
import { isAddress, type Address } from "viem";
import { useApiChainId } from "../../api/chain";
import { api } from "../../api/client";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { useI18n } from "../../i18n/context";
import { useProtocolAddresses } from "../../lib/contracts";
import { shortAddress } from "../../lib/format";
import { useIndexList } from "../indexes/queries";
import { AdminTxStatus, SimulationNote, SwitchChainButton } from "./AdminActions";
import { parseWeightPercent } from "./proposals";
import { useAdminSender, useAdminTx, useSimulation } from "./useAdminTx";

const ACTIONS = [
  "proposeNewWeights",
  "cancelWeightUpdate",
  "executeWeightUpdate",
  "rebalance",
  "collectFees",
  "proposePriceFeedUpdate",
  "executePriceFeedUpdate",
  "cancelPriceFeedUpdate",
  "grantRole",
  "revokeRole",
] as const;
type Action = (typeof ACTIONS)[number];

const ROLES: IndexManagerRole[] = ["DEFAULT_ADMIN", "ASSET_MANAGER", "REBALANCER", "FEE_COLLECTOR"];
const INDEX_ACTIONS: readonly Action[] = ["proposeNewWeights", "cancelWeightUpdate", "executeWeightUpdate", "rebalance", "collectFees"];
const FEED_ACTIONS: readonly Action[] = ["proposePriceFeedUpdate", "executePriceFeedUpdate", "cancelPriceFeedUpdate"];

interface Fields {
  index: string;
  weight: string;
  asset: string;
  feed: string;
  maxDelay: string;
  role: IndexManagerRole;
  account: string;
}

/** The call a proposal will make, built by the SDK; null while a field is missing or invalid (the SDK validates too). */
function buildCall(action: Action, f: Fields, protocol: ReturnType<typeof useProtocolAddresses>): MethodParameters | null {
  const indexManager = protocol.indexManager;
  const priceFeedManager = protocol.priceFeedManager;
  const index = f.index as Address;
  const asset = f.asset as Address;
  try {
    if (INDEX_ACTIONS.includes(action) && !isAddress(f.index)) return null;
    if (FEED_ACTIONS.includes(action) && !isAddress(f.asset)) return null;
    switch (action) {
      case "proposeNewWeights": {
        const newWeight0 = parseWeightPercent(f.weight);
        return newWeight0 === null ? null : IndexManagerCalls.proposeNewWeightsCallParameters({ indexManager, index, newWeight0 });
      }
      case "cancelWeightUpdate":
        return IndexManagerCalls.cancelWeightUpdateCallParameters({ indexManager, index });
      case "executeWeightUpdate":
        return IndexManagerCalls.executeWeightUpdateCallParameters({ indexManager, index });
      case "rebalance":
        return IndexManagerCalls.rebalanceCallParameters({ indexManager, index });
      case "collectFees":
        return IndexManagerCalls.collectFeesCallParameters({ indexManager, index });
      case "proposePriceFeedUpdate": {
        if (!isAddress(f.feed) || !/^\d+$/.test(f.maxDelay.trim())) return null;
        return PriceFeedManagerCalls.proposePriceFeedUpdateCallParameters({ priceFeedManager, asset, feed: f.feed, maxDelay: Number(f.maxDelay) });
      }
      case "executePriceFeedUpdate":
        return PriceFeedManagerCalls.executePriceFeedUpdateCallParameters({ priceFeedManager, asset });
      case "cancelPriceFeedUpdate":
        return PriceFeedManagerCalls.cancelPriceFeedUpdateCallParameters({ priceFeedManager, asset });
      case "grantRole":
      case "revokeRole": {
        if (!isAddress(f.account)) return null;
        const params = { indexManager, role: f.role, account: f.account };
        return action === "grantRole" ? IndexManagerCalls.grantRoleCallParameters(params) : IndexManagerCalls.revokeRoleCallParameters(params);
      }
    }
  } catch {
    // out of range for the SDK (weight, max delay, zero address)
    return null;
  }
}

/**
 * New MultiSig proposal from a list of protocol actions, encoded with the SDK (no free-form calldata). The inner call
 * is simulated as the MultiSig to show whether it would pass now; it can be proposed anyway, because many actions
 * become possible only later (a weight update after its delay).
 */
export function NewProposalDialog({ multiSig, onClose, onProposed }: { multiSig: Address; onClose: () => void; onProposed: (txId: bigint) => void }) {
  const { t } = useI18n();
  const protocol = useProtocolAddresses();
  const apiChainId = useApiChainId();
  const indexes = useIndexList().data?.data ?? [];
  const feeds = api.useQuery("get", "/v1/{chainId}/price-feeds", { params: { path: { chainId: apiChainId } } }).data?.data ?? [];
  const { account, wrongChain } = useAdminSender();
  const { progress, run } = useAdminTx();
  const [action, setAction] = useState<Action>("proposeNewWeights");
  const [fields, setFields] = useState<Fields>({ index: "", weight: "", asset: "", feed: "", maxDelay: "", role: "REBALANCER", account: "" });
  const set = (patch: Partial<Fields>) => setFields((f) => ({ ...f, ...patch }));

  const index = indexes.find((i) => i.address === fields.index.toLowerCase());
  const call = buildCall(action, fields, protocol);
  const inner = useSimulation(call, multiSig);
  const busy = progress.phase === "running";

  const create = async () => {
    if (!account || !call) return;
    const receipt = await run("submit", account, MultiSigCalls.submitCallParameters({ multiSig, call }));
    if (receipt) onProposed(parseTransactionSubmitted(receipt.logs, multiSig).txId);
  };

  const label = "mb-1.5 block text-xs font-medium text-ink-500";
  return (
    <Modal
      open
      onClose={onClose}
      title={t.admin.newProposal}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t.common.cancel}
          </Button>
          {wrongChain ? (
            <SwitchChainButton />
          ) : (
            <Button disabled={!call || !account || busy} onClick={() => void create()}>
              {t.admin.form.create}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <label className="block">
          <span className={label}>{t.admin.form.action}</span>
          <select className="w-full" value={action} onChange={(e) => setAction(ACTIONS.find((a) => a === e.target.value) ?? "proposeNewWeights")}>
            {ACTIONS.map((a) => (
              <option key={a} value={a}>
                {t.admin.form.actions[a]}
              </option>
            ))}
          </select>
        </label>

        {INDEX_ACTIONS.includes(action) && (
          <label className="block">
            <span className={label}>{t.admin.form.index}</span>
            <select className="w-full" value={fields.index} onChange={(e) => set({ index: e.target.value })}>
              <option value="">—</option>
              {indexes.map((i) => (
                <option key={i.address} value={i.address}>
                  {i.symbol} ({shortAddress(i.address)})
                </option>
              ))}
            </select>
          </label>
        )}
        {action === "proposeNewWeights" && (
          <label className="block">
            <span className={label}>{t.admin.form.weight0(index?.asset0.symbol ?? "asset0")}</span>
            <input className="w-full" inputMode="decimal" value={fields.weight} onChange={(e) => set({ weight: e.target.value })} />
          </label>
        )}

        {FEED_ACTIONS.includes(action) && (
          <label className="block">
            <span className={label}>{t.admin.form.asset}</span>
            <select className="w-full" value={fields.asset} onChange={(e) => set({ asset: e.target.value })}>
              <option value="">—</option>
              {feeds.map((feed) => (
                <option key={feed.asset} value={feed.asset}>
                  {feed.symbol ?? shortAddress(feed.asset)}
                </option>
              ))}
            </select>
          </label>
        )}
        {action === "proposePriceFeedUpdate" && (
          <>
            <label className="block">
              <span className={label}>{t.admin.form.feed}</span>
              <input className="w-full font-mono" value={fields.feed} onChange={(e) => set({ feed: e.target.value.trim() })} />
            </label>
            <label className="block">
              <span className={label}>{t.admin.form.maxDelay}</span>
              <input className="w-full" inputMode="numeric" value={fields.maxDelay} onChange={(e) => set({ maxDelay: e.target.value })} />
            </label>
          </>
        )}

        {(action === "grantRole" || action === "revokeRole") && (
          <>
            <label className="block">
              <span className={label}>{t.admin.form.role}</span>
              <select className="w-full" value={fields.role} onChange={(e) => set({ role: ROLES.find((r) => r === e.target.value) ?? "REBALANCER" })}>
                {ROLES.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className={label}>{t.admin.form.account}</span>
              <input className="w-full font-mono" value={fields.account} onChange={(e) => set({ account: e.target.value.trim() })} />
            </label>
          </>
        )}

        {call ? (
          <div className="flex flex-col gap-1.5">
            <div className={label}>{t.admin.form.preview}</div>
            <pre className="overflow-x-auto rounded-lg bg-ink-900 p-3 text-xs break-all whitespace-pre-wrap text-ink-100">{`to: ${call.to}\ndata: ${call.calldata}`}</pre>
            <SimulationNote simulation={inner} okText={t.admin.asMultisigOk} failText={t.admin.asMultisigFails} />
            {inner.state === "reverts" && <p className="text-xs text-ink-500">{t.admin.form.laterHint}</p>}
          </div>
        ) : (
          <p className="text-xs text-ink-500">{t.admin.form.invalid}</p>
        )}
        <AdminTxStatus progress={progress} />
      </div>
    </Modal>
  );
}
