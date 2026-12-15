/** Two overlapping coin badges with the tickers of an index's assets (any token: the symbol, cut to 5 characters). */
export function AssetPair({ symbols, size = "md" }: { symbols: readonly [string, string]; size?: "sm" | "md" | "lg" }) {
  const box = size === "lg" ? "size-12 text-[11px]" : size === "sm" ? "size-8 text-[8px]" : "size-10 text-[9px]";
  const label = (s: string) => s.slice(0, 5);
  return (
    <span className="flex shrink-0 -space-x-1.5" aria-hidden="true">
      <span className={`flex items-center justify-center rounded-full bg-brand-600 font-bold tracking-tighter text-white ring-2 ring-white ${box}`}>{label(symbols[0])}</span>
      <span className={`flex items-center justify-center rounded-full bg-amber-500 font-bold tracking-tighter text-ink-900 ring-2 ring-white ${box}`}>{label(symbols[1])}</span>
    </span>
  );
}
