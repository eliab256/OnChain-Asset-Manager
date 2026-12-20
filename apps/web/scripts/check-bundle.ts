// Fails when a production bundle contains the anvil test wallets (src/wallet/devWallets.ts), which only a
// development build may carry (VITE_DEV_WALLETS=true). Run by `npm run check-bundle` after `vite build`.
//
// The markers are the wallets' labels and the RainbowKit group name: minification keeps strings. The accounts'
// addresses are not markers: the local deployments (deployments/31337.json, owners included) are in every bundle
// through @oam/abi, as deploy data and not as wallets.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DEV_WALLET_MARKERS = ["Anvil test accounts", "Investor A", "Investor B", "Owner 1", "Owner 2", "Owner 3"] as const;

/** Markers found in each file: [file, marker] pairs, empty when the bundle is clean. */
export function findMarkers(files: readonly { name: string; content: string }[], markers: readonly string[] = DEV_WALLET_MARKERS): [string, string][] {
  const found: [string, string][] = [];
  for (const file of files) {
    for (const marker of markers) if (file.content.includes(marker)) found.push([file.name, marker]);
  }
  return found;
}

function readBundle(dir: string): { name: string; content: string }[] {
  const assets = join(dir, "assets");
  return readdirSync(assets)
    .filter((name) => name.endsWith(".js"))
    .map((name) => ({ name, content: readFileSync(join(assets, name), "utf8") }));
}

function main(): void {
  const [dir = "dist", flag] = process.argv.slice(2);
  const files = readBundle(dir);
  const found = findMarkers(files);
  // --expect-present: the check of the check, on a development build, so a renamed label can't make it pass silently.
  if (flag === "--expect-present") {
    if (found.length === 0) {
      console.error(`check-bundle: no dev wallet marker in ${dir}: the markers no longer match src/wallet/devWallets.ts.`);
      process.exit(1);
    }
    console.log(`check-bundle: ${dir} is a development build (${found.length} markers), as expected.`);
    return;
  }
  if (found.length > 0) {
    for (const [file, marker] of found) console.error(`check-bundle: "${marker}" in ${dir}/assets/${file}`);
    console.error("check-bundle: the production bundle contains the anvil test wallets.");
    process.exit(1);
  }
  console.log(`check-bundle: ${files.length} files in ${dir}, no dev wallet.`);
}

// Run only as a script, not when the test imports findMarkers.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
