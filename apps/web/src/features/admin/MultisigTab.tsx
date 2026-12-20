import { buildConfirmTypedData, decodeProposal, MultiSigCalls, permitDomainFromEip712Domain, type DecodedProposal } from "@oam/sdk";
import { useState } from "react";
import { useSearchParams } from "react-router";
import { formatEther, hashTypedData, type Address, type Hex } from "viem";
import { useBalance, useConfig, useReadContracts } from "wagmi";
import { signTypedData } from "wagmi/actions";
import { useApiChainId } from "../../api/chain";
import { api, apiClient } from "../../api/client";
import type { Schemas } from "../../api/schema.generated";
import { Address as AddressText } from "../../components/ui/Address";
import { Badge, type BadgeTone } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Card, CardHeader } from "../../components/ui/Card";
import { Icon } from "../../components/ui/Icon";
import { cx } from "../../components/ui/cx";
import { useI18n } from "../../i18n/context";
import { useProtocolAddresses } from "../../lib/contracts";
import { shortHex, useFormat } from "../../lib/format";
import { txFailureText } from "../../lib/txFailure";
import { useSession } from "../../session/context";
import { classifyTradeError } from "../trade/tradeErrors";
import { AdminTxStatus, SwitchChainButton } from "./AdminActions";
import { NewProposalDialog } from "./NewProposalDialog";
import { sameAddress, useMultisigOwners } from "./owners";
import { executeBlocker, formatArg, signaturesToSubmit, type ExecuteBlocker } from "./proposals";
import { useAdminSender, useAdminTx, useSimulation } from "./useAdminTx";

type ApiTx = Schemas["MultisigTransaction"];

const STATUS_TONE: Record<ApiTx["status"], BadgeTone> = { pending: "amber", ready: "brand", executed: "ink" };
const PAGE = 50;

export function MultisigTab() {
  const { t } = useI18n();
  const f = useFormat();
  const { address, chainId } = useSession();
  const apiChainId = useApiChainId();
  const { multiSig, owners, required } = useMultisigOwners(chainId);
  const balance = useBalance({ address: multiSig, chainId });
  const [params, setParams] = useSearchParams();
  const [formOpen, setFormOpen] = useState(false);
  const list = api.useQuery("get", "/v1/{chainId}/multisig/transactions", { params: { path: { chainId: apiChainId }, query: { limit: PAGE } } });
  const txs = list.data?.data ?? [];
  const selectedId = params.get("tx") ?? txs[0]?.txId ?? null;
  const select = (txId: string) => setParams({ tab: "multisig", tx: txId }, { replace: true });

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader
          title={t.admin.owners}
          subtitle={
            <>
              {owners && required !== undefined ? t.admin.threshold(Number(required), owners.length) : t.common.loading}
              {balance.data && ` · ${t.admin.balance(f.number(Number(formatEther(balance.data.value)), 4))}`}
            </>
          }
          actions={
            <Button size="sm" onClick={() => setFormOpen(true)}>
              <Icon name="plus" className="size-4" /> {t.admin.newProposal}
            </Button>
          }
        />
        <ul className="grid gap-3 sm:grid-cols-3">
          {(owners ?? []).map((o) => (
            <li key={o} className={cx("rounded-xl border p-3", sameAddress(o, address) ? "border-brand-600 bg-brand-50" : "border-ink-100")}>
              <div className="flex items-center justify-between gap-2">
                <AddressText address={o} />
                {sameAddress(o, address) && <Badge tone="brand">{t.common.you}</Badge>}
              </div>
            </li>
          ))}
        </ul>
      </Card>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <Card padded={false} className="h-fit overflow-hidden">
          <div className="border-b border-ink-100 px-4 py-3 font-semibold sm:px-6">{t.admin.proposals}</div>
          {txs.length === 0 && <p className="px-4 py-6 text-sm text-ink-500 sm:px-6">{list.isPending ? t.common.loading : t.admin.noProposals}</p>}
          <ul className="divide-y divide-ink-100">
            {txs.map((p) => (
              <li key={p.txId}>
                <button
                  type="button"
                  onClick={() => select(p.txId)}
                  className={cx("flex w-full flex-col gap-1.5 px-4 py-3 text-left sm:px-6", p.txId === selectedId ? "bg-brand-50" : "hover:bg-ink-50")}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs text-ink-500">#{p.txId}</span>
                    <Badge tone={STATUS_TONE[p.status]}>{t.admin.proposalStatus[p.status]}</Badge>
                  </span>
                  <span className="font-semibold break-all text-ink-900">{p.decoded ? `${p.decoded.contract}.${p.decoded.functionName}` : shortHex(p.data, 10)}</span>
                  <span className="flex items-center justify-between text-xs text-ink-500">
                    <span>{f.dateTime(new Date(p.timestamp))}</span>
                    <span>
                      {t.admin.confirmations}: {p.confirmations}/{required?.toString() ?? "…"}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </Card>

        {selectedId !== null && owners && required !== undefined ? (
          <ProposalDetail
            key={selectedId}
            txId={BigInt(selectedId)}
            apiTx={txs.find((p) => p.txId === selectedId)}
            multiSig={multiSig}
            owners={owners}
            required={required}
            balance={balance.data?.value}
          />
        ) : (
          <Card>
            <p className="text-sm text-ink-500">{t.admin.selectProposal}</p>
          </Card>
        )}
      </div>

      {formOpen && (
        <NewProposalDialog
          multiSig={multiSig}
          onClose={() => setFormOpen(false)}
          onProposed={(txId) => {
            setFormOpen(false);
            select(txId.toString());
          }}
        />
      )}
    </div>
  );
}

/** What the proposal calls, or null when the target isn't a protocol contract and the calldata isn't an ERC20 call. */
function decodeOrNull(proposal: Parameters<typeof decodeProposal>[0], protocol: Parameters<typeof decodeProposal>[1]): DecodedProposal | null {
  try {
    return decodeProposal(proposal, protocol);
  } catch {
    return null;
  }
}

function blockerText(t: ReturnType<typeof useI18n>["t"], blocker: ExecuteBlocker | null): string {
  if (!blocker) return t.admin.simulationOk;
  switch (blocker.kind) {
    case "executed":
      return t.admin.alreadyExecuted;
    case "signatures":
      return t.admin.needMoreSignatures(blocker.missing);
    case "funds":
      return t.admin.needFunds;
    case "simulating":
      return t.admin.simulating;
    case "reverts":
      return t.admin.simulationFailed(txFailureText(t, blocker.failure));
  }
}

interface DetailProps {
  txId: bigint;
  apiTx: ApiTx | undefined;
  multiSig: Address;
  owners: readonly Address[];
  required: bigint;
  balance: bigint | undefined;
}

/**
 * One proposal, read from the chain (never only from the API): what it calls is decoded here with the SDK, and the
 * EIP-712 digest built locally must match the contract's getConfirmDigest before the owner is offered to sign.
 */
function ProposalDetail({ txId, apiTx, multiSig, owners, required, balance }: DetailProps) {
  const { t } = useI18n();
  const config = useConfig();
  const { chainId } = useSession();
  const apiChainId = useApiChainId();
  const protocol = useProtocolAddresses();
  const { account, wrongChain } = useAdminSender();
  const me = account ?? owners[0] ?? multiSig;
  const { progress, run, setProgress } = useAdminTx();

  const reads = useReadContracts({
    allowFailure: false,
    contracts: [
      { ...MultiSigCalls.transactionRead({ multiSig, txId }), chainId },
      { ...MultiSigCalls.eip712DomainRead(multiSig), chainId },
      { ...MultiSigCalls.confirmNonceRead({ multiSig, txId, owner: me }), chainId },
      { ...MultiSigCalls.confirmDigestRead({ multiSig, txId, signer: me }), chainId },
    ],
  });
  const confirmedReads = useReadContracts({
    allowFailure: false,
    contracts: owners.map((owner) => ({ ...MultiSigCalls.isConfirmedRead({ multiSig, txId, owner }), chainId })),
  });
  const signatures = api.useQuery("get", "/v1/{chainId}/multisig/transactions/{txId}/signatures", {
    params: { path: { chainId: apiChainId, txId: txId.toString() } },
  });

  const executeTx = MultiSigCalls.executeCallParameters({ multiSig, txId });
  const onChain = reads.data;
  const [target, value, data, executed, confirmations] = onChain?.[0] ?? [];
  const ready = onChain !== undefined && executed === false && (confirmations ?? 0n) >= required;
  const simulation = useSimulation(ready ? executeTx : null, account);

  if (!onChain || !confirmedReads.data || target === undefined || value === undefined || data === undefined || executed === undefined || confirmations === undefined) {
    return (
      <Card>
        <p className="text-sm text-ink-500">{reads.error ? t.trade.errors.network : t.common.loading}</p>
      </Card>
    );
  }

  const domain = permitDomainFromEip712Domain(onChain[1]);
  const nonce = onChain[2];
  const contractDigest = onChain[3];
  const confirmed = confirmedReads.data;
  const confirmedBy = new Map(owners.map((o, i) => [o.toLowerCase(), confirmed[i] === true]));
  const isConfirmed = (owner: string) => confirmedBy.get(owner.toLowerCase()) === true;

  const decoded = decodeOrNull({ target, value, data }, protocol);
  const apiMismatch =
    apiTx !== undefined && (!sameAddress(apiTx.target, target) || apiTx.data.toLowerCase() !== data.toLowerCase() || BigInt(apiTx.value) !== value);

  const typedData = buildConfirmTypedData({ domain, txId, target, value, data, nonce });
  const digestOk = hashTypedData(typedData) === contractDigest;
  const sigs = signatures.data?.data ?? [];
  const signedOffChain = (owner: string) => sigs.some((s) => sameAddress(s.signer, owner));
  const toSubmit = signaturesToSubmit(sigs, isConfirmed);
  const meIsOwner = account !== undefined && owners.some((o) => sameAddress(o, account));
  const busy = progress.phase === "running";
  const blocker = executeBlocker({
    executed,
    confirmations,
    required,
    value,
    balance,
    simulation: account ? simulation : { state: "pending" },
  });

  const sign = async () => {
    if (!account) return;
    setProgress({ phase: "running", label: "sign", status: "wallet" });
    try {
      const signature = await signTypedData(config, { account, ...typedData });
      setProgress({ phase: "running", label: "sign", status: "pending" });
      await apiClient.POST("/v1/{chainId}/multisig/transactions/{txId}/signatures", {
        params: { path: { chainId: apiChainId, txId: txId.toString() } },
        body: { signer: account.toLowerCase(), signature },
      });
      await signatures.refetch();
      setProgress({ phase: "idle" });
    } catch (err) {
      setProgress({ phase: "failed", label: "sign", failure: classifyTradeError(err, "sign") });
    }
  };

  const submitSignatures = async () => {
    if (!account) return;
    for (const s of toSubmit) {
      const tx = MultiSigCalls.confirmWithSigCallParameters({ multiSig, txId, signer: s.signer as Address, signature: s.signature as Hex });
      if (!(await run("confirmWithSig", account, tx))) return;
    }
    await Promise.all([reads.refetch(), confirmedReads.refetch()]);
  };

  const status: ApiTx["status"] = executed ? "executed" : confirmations >= required ? "ready" : "pending";

  return (
    <Card className="min-w-0">
      <CardHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            #{txId.toString()} {decoded ? `${decoded.contract}.${decoded.functionName}` : t.admin.rawCalldata}
            <Badge tone={STATUS_TONE[status]}>{t.admin.proposalStatus[status]}</Badge>
          </span>
        }
        subtitle={<AddressText address={target} />}
      />

      {apiMismatch && <p className="mb-3 rounded-lg bg-amber-50 p-3 text-xs text-amber-700">{t.admin.apiMismatch}</p>}

      <h3 className="mb-2 text-xs font-medium tracking-wide text-ink-500 uppercase">{t.admin.decodedCall}</h3>
      {decoded ? (
        <div className="overflow-x-auto rounded-xl border border-ink-100">
          <table className="w-full text-sm">
            <tbody>
              {decoded.args.map((a, i) => (
                <tr key={i} className="border-b border-ink-100 last:border-0">
                  <td className="px-3 py-2 whitespace-nowrap text-ink-500">#{i}</td>
                  <td className="px-3 py-2 font-mono text-xs break-all text-ink-900">{formatArg(a)}</td>
                </tr>
              ))}
              <tr>
                <td className="px-3 py-2 whitespace-nowrap text-ink-500">{t.admin.value}</td>
                <td className="px-3 py-2 font-mono text-xs text-ink-900">{formatEther(value)} ETH</td>
              </tr>
            </tbody>
          </table>
        </div>
      ) : (
        <p className="rounded-lg bg-amber-50 p-3 text-xs text-amber-700">{t.admin.undecodable}</p>
      )}

      <dl className="mt-4 grid gap-3 text-sm">
        <div>
          <dt className="text-xs font-medium tracking-wide text-ink-500 uppercase">{t.admin.rawCalldata}</dt>
          <dd className="mt-1 rounded-lg bg-ink-50 p-2 font-mono text-xs break-all text-ink-700">{shortHex(data, 24)}</dd>
        </div>
        {meIsOwner && (
          <div>
            <dt className="text-xs font-medium tracking-wide text-ink-500 uppercase">{t.admin.digest}</dt>
            <dd className="mt-1 flex flex-wrap items-center gap-2">
              <span className="font-mono text-xs break-all text-ink-700">{shortHex(contractDigest, 16)}</span>
              <Badge tone={digestOk ? "brand" : "loss"}>
                <Icon name={digestOk ? "check" : "warning"} className="size-3" /> {digestOk ? t.admin.digestMatches : t.admin.digestMismatch}
              </Badge>
            </dd>
          </div>
        )}
      </dl>

      <h3 className="mt-5 mb-2 text-xs font-medium tracking-wide text-ink-500 uppercase">
        {t.admin.signatures} ({confirmations.toString()}/{required.toString()})
      </h3>
      <ul className="flex flex-col gap-2">
        {owners.map((o) => (
          <li key={o} className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <AddressText address={o} copy={false} />
            {isConfirmed(o) ? (
              <Badge tone="brand">
                <Icon name="check" className="size-3" /> {t.admin.confirmedOnChain}
              </Badge>
            ) : signedOffChain(o) ? (
              <Badge tone="amber">
                <Icon name="signature" className="size-3" /> {t.admin.signedOffChain}
              </Badge>
            ) : (
              <Badge tone="outline">{t.admin.notSigned}</Badge>
            )}
          </li>
        ))}
      </ul>

      {!executed && meIsOwner && (
        <div className="mt-6 flex flex-col gap-3 border-t border-ink-100 pt-5">
          {wrongChain ? (
            <SwitchChainButton />
          ) : (
            <div className="flex flex-col flex-wrap gap-2 sm:flex-row">
              {!isConfirmed(me) && (
                <Button variant="secondary" disabled={busy || !digestOk || signedOffChain(me)} onClick={() => void sign()}>
                  <Icon name="signature" className="size-4" /> {signedOffChain(me) ? t.admin.alreadySigned : t.admin.signProposal}
                </Button>
              )}
              {!isConfirmed(me) && (
                <Button variant="secondary" disabled={busy} onClick={() => account && void run("confirm", account, MultiSigCalls.confirmCallParameters({ multiSig, txId }))}>
                  {t.admin.confirmOnChain}
                </Button>
              )}
              {isConfirmed(me) && (
                <Button variant="secondary" disabled={busy} onClick={() => account && void run("revoke", account, MultiSigCalls.revokeCallParameters({ multiSig, txId }))}>
                  {t.admin.revokeConfirmation}
                </Button>
              )}
              {toSubmit.length > 0 && (
                <Button variant="secondary" disabled={busy} onClick={() => void submitSignatures()}>
                  {t.admin.submitSignatures(toSubmit.length)}
                </Button>
              )}
              <Button disabled={!!blocker || busy} onClick={() => account && void run("execute", account, executeTx)} className="sm:ml-auto">
                {t.admin.execute}
              </Button>
            </div>
          )}
          <p className={cx("rounded-lg p-3 text-xs", blocker ? "bg-amber-50 text-amber-700" : "bg-brand-50 text-brand-700")}>{blockerText(t, blocker)}</p>
          <AdminTxStatus progress={progress} />
        </div>
      )}
    </Card>
  );
}
