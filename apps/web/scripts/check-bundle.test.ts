import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEV_WALLET_MARKERS, findMarkers } from "./check-bundle";

describe("findMarkers", () => {
  it("reports every marker in every file", () => {
    const found = findMarkers([
      { name: "a.js", content: 'x={label:"Investor A"};g="Anvil test accounts (dev)"' },
      { name: "b.js", content: "clean" },
    ]);
    expect(found).toEqual([
      ["a.js", "Anvil test accounts"],
      ["a.js", "Investor A"],
    ]);
  });

  it("is empty on a clean bundle", () => {
    expect(findMarkers([{ name: "a.js", content: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" }])).toEqual([]);
  });

  it("matches the labels and the group name the dev wallets really use", () => {
    const sources = readFileSync(new URL("../src/wallet/devWallets.ts", import.meta.url), "utf8") + readFileSync(new URL("../src/wallet/config.ts", import.meta.url), "utf8");
    for (const marker of DEV_WALLET_MARKERS) expect(sources, marker).toContain(marker);
  });
});
