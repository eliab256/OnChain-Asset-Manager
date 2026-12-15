import { useFormat } from "../../lib/format";
import { cx } from "./cx";

/** Signed percentage: green for gains, red for losses (the only use of red). */
export function Change({ value, className }: { value: number; className?: string }) {
  const f = useFormat();
  // A change that rounds to 0.00% is shown as zero: a green "0.00%" would read as a gain.
  const shown = Math.abs(value) < 0.00005 ? 0 : value;
  const tone = shown > 0 ? "text-gain-600" : shown < 0 ? "text-loss-600" : "text-ink-500";
  return <span className={cx("font-semibold tabular-nums", tone, className)}>{f.pct(shown)}</span>;
}

/** Signed USD amount with the same colours. */
export function UsdChange({ value, className }: { value: number; className?: string }) {
  const f = useFormat();
  const shown = Math.abs(value) < 0.005 ? 0 : value;
  const tone = shown > 0 ? "text-gain-600" : shown < 0 ? "text-loss-600" : "text-ink-500";
  const sign = shown > 0 ? "+" : "";
  return <span className={cx("font-semibold tabular-nums", tone, className)}>{sign + f.usd(shown)}</span>;
}
