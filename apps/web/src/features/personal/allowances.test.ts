import type { ProtocolAddresses } from "@oam/abi";
import { maxUint256 } from "viem";
import { describe, expect, it, vi } from "vitest";
import { allowanceKey, openAllowances, spenderName } from "./allowances";

// The hook's imports reach wagmi and the API client; only the pure functions are tested here.
vi.mock("wagmi", () => ({ useReadContracts: vi.fn() }));
vi.mock("../../api/client", () => ({ api: {} }));
vi.mock("../../session/context", () => ({ useSession: vi.fn() }));
vi.mock("../../api/chain", () => ({ useApiChainId: vi.fn() }));

const INDEX_A = "0x00000000000000000000000000000000000000aa";
const INDEX_B = "0x00000000000000000000000000000000000000bb";
const SPENDER = "0x00000000000000000000000000000000000000cc";

const row = (index: string, value: string, updatedBlock: string, unlimited = false) => ({
  index,
  spender: SPENDER,
  value,
  unlimited,
  updatedBlock,
  updatedTx: `0x${updatedBlock.padStart(64, "0")}`,
});

describe("openAllowances", () => {
  it("prefers the on-chain value and hides rows already at zero", () => {
    const rows = [row(INDEX_A, "100", "10"), row(INDEX_B, "50", "11")];
    const out = openAllowances(rows, [
      { status: "success", result: 0n },
      { status: "success", result: 70n },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.index.toLowerCase()).toBe(INDEX_B);
    expect(out[0]?.value).toBe(70n);
  });

  it("keeps the API value when the read failed or is missing", () => {
    const out = openAllowances([row(INDEX_A, "100", "10"), row(INDEX_B, "5", "9")], [{ status: "failure" }]);
    expect(out.map((a) => a.value)).toEqual([100n, 5n]);
  });

  it("marks unlimited from the value and sorts unlimited first, then newest", () => {
    const rows = [row(INDEX_A, "1", "30"), row(INDEX_B, maxUint256.toString(), "5", true), row(INDEX_A, "2", "40")];
    const out = openAllowances(rows, []);
    expect(out.map((a) => [a.unlimited, a.updatedBlock])).toEqual([
      [true, 5n],
      [false, 40n],
      [false, 30n],
    ]);
  });

  it("an allowance the chain lowered from unlimited is no longer unlimited", () => {
    const out = openAllowances([row(INDEX_A, maxUint256.toString(), "1", true)], [{ status: "success", result: 3n }]);
    expect(out[0]?.unlimited).toBe(false);
  });

  it("returns checksummed addresses and a lowercase key", () => {
    const [a] = openAllowances([row(INDEX_A, "1", "1")], []);
    expect(a?.index).toBe("0x00000000000000000000000000000000000000AA");
    expect(a && allowanceKey(a)).toBe(`${INDEX_A}:${SPENDER}`);
  });
});

describe("spenderName", () => {
  const protocol = {
    router: "0x1000000000000000000000000000000000000001",
    indexManager: "0x1000000000000000000000000000000000000002",
    indexFactory: "0x1000000000000000000000000000000000000003",
    priceFeedManager: "0x1000000000000000000000000000000000000004",
    swapManager: "0x1000000000000000000000000000000000000005",
    usdc: "0x1000000000000000000000000000000000000006",
    multiSigWallet: "0x1000000000000000000000000000000000000007",
    timelock: "0x1000000000000000000000000000000000000008",
    startBlock: 0n,
  } as ProtocolAddresses;

  it("names the protocol's contracts and the Indexes, nothing else", () => {
    expect(spenderName("0x1000000000000000000000000000000000000001", protocol, [])).toBe("Router");
    expect(spenderName("0x1000000000000000000000000000000000000007", protocol, [])).toBe("MultiSig");
    expect(spenderName(INDEX_B.toUpperCase().replace("0X", "0x"), protocol, [{ address: INDEX_B, symbol: "oBTCETH" }])).toBe("oBTCETH");
    expect(spenderName(SPENDER, protocol, [{ address: INDEX_B, symbol: "oBTCETH" }])).toBeNull();
    // USDC is a token, not a spender the app vouches for.
    expect(spenderName("0x1000000000000000000000000000000000000006", protocol, [])).toBeNull();
  });
});
