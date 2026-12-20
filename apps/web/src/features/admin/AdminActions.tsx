import { MultiSigCalls, parseTransactionSubmitted, type MethodParameters } from "@oam/sdk";
import type { Address } from "viem";
import { useSwitchChain } from "wagmi";
import { Button } from "../../components/ui/Button";
import { cx } from "../../components/ui/cx";
import { useI18n } from "../../i18n/context";
import { txFailureText } from "../../lib/txFailure";
import { useSession } from "../../session/context";
import { servedChain } from "../../wallet/chains";
import type { Simulation } from "./proposals";
import { useAdminSender, useAdminTx, useSimulation, type AdminTxProgress } from "./useAdminTx";

/** Progress or outcome of the last admin transaction, as one line under the buttons. */
export function AdminTxStatus({ progress, doneText }: { progress: AdminTxProgress; doneText?: string }) {
  const { t } = useI18n();
  if (progress.phase === "idle") return null;
  const text =
    progress.phase === "running"
      ? t.admin.progress[progress.status]
      : progress.phase === "failed"
        ? txFailureText(t, progress.failure)
        : (doneText ?? t.admin.progress.done);
  const bad = progress.phase === "failed" && progress.failure.kind !== "rejected";
  return (
    <p role="status" className={cx("rounded-lg p-3 text-xs", bad ? "bg-loss-50 text-loss-700" : "bg-ink-50 text-ink-700")}>
      {text}
    </p>
  );
}

/** Line under an action simulated as another account (the MultiSig): passes, reverts with the reason, or running. */
export function SimulationNote({ simulation, okText, failText }: { simulation: Simulation; okText: string; failText: (reason: string) => string }) {
  const { t } = useI18n();
  if (simulation.state === "pending") return <p className="text-xs text-ink-500">{t.admin.simulating}</p>;
  if (simulation.state === "ok") return <p className="text-xs text-brand-700">{okText}</p>;
  return <p className="text-xs text-amber-700">{failText(txFailureText(t, simulation.failure))}</p>;
}

/** Button that switches the wallet to the session's chain. */
export function SwitchChainButton() {
  const { t } = useI18n();
  const { chainId } = useSession();
  const { switchChain, isPending } = useSwitchChain();
  return (
    <Button size="sm" variant="secondary" disabled={isPending} onClick={() => switchChain({ chainId })}>
      {t.trade.switchNetwork(servedChain(chainId)?.name ?? String(chainId))}
    </Button>
  );
}

/**
 * "Propose …" button for an action the MultiSig must take (it holds the roles and is the timelock's executor): the
 * inner call is simulated as the MultiSig at every block, and the button submits it as a MultiSig proposal from the
 * connected owner. A call that reverts now can't be proposed from here (use "New proposal" for that).
 */
export function ProposeButton({ label, call, multiSig, onProposed }: { label: string; call: MethodParameters | null; multiSig: Address; onProposed?: (txId: bigint) => void }) {
  const { t } = useI18n();
  const { account, wrongChain } = useAdminSender();
  const inner = useSimulation(call, multiSig);
  const { progress, run } = useAdminTx();
  if (!call) return null;
  if (wrongChain) return <SwitchChainButton />;
  const busy = progress.phase === "running";
  const proposedId = progress.phase === "done" ? parseTransactionSubmitted(progress.receipt.logs, multiSig).txId : null;

  return (
    <div className="flex flex-col items-end gap-1.5">
      <Button
        size="sm"
        variant="secondary"
        disabled={!account || busy || inner.state !== "ok"}
        onClick={() =>
          void (async () => {
            if (!account) return;
            const receipt = await run(label, account, MultiSigCalls.submitCallParameters({ multiSig, call }));
            if (receipt) onProposed?.(parseTransactionSubmitted(receipt.logs, multiSig).txId);
          })()
        }
      >
        {label}
      </Button>
      {progress.phase === "idle" ? (
        inner.state !== "ok" && <SimulationNote simulation={inner} okText={t.admin.asMultisigOk} failText={t.admin.asMultisigFails} />
      ) : (
        <AdminTxStatus progress={progress} doneText={proposedId !== null ? t.admin.proposalCreated(proposedId.toString()) : undefined} />
      )}
    </div>
  );
}
