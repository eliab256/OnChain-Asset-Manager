import { useBlock } from "wagmi";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useChainNow } from "./chainTime";

// The hook is called as a plain function: wagmi's useBlock and the session are mocks.
vi.mock("wagmi", () => ({ useBlock: vi.fn() }));
vi.mock("../session/context", () => ({ useSession: () => ({ chainId: 31337 }) }));

const useBlockMock = vi.mocked(useBlock);
const blockAt = (timestamp: bigint | undefined) =>
  ({ data: timestamp === undefined ? undefined : { timestamp } }) as unknown as ReturnType<typeof useBlock>;

beforeEach(() => {
  useBlockMock.mockReset();
});

describe("useChainNow", () => {
  it("is the latest block's time in ms, not the browser clock", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T00:00:00Z"));
    // a local chain loaded from a snapshot, days behind the browser
    useBlockMock.mockReturnValue(blockAt(BigInt(Date.parse("2026-12-14T12:00:00Z") / 1000)));
    expect(useChainNow()).toBe(Date.parse("2026-12-14T12:00:00Z"));
    vi.useRealTimers();
  });

  it("reads the session's chain and refreshes every 30 seconds", () => {
    useBlockMock.mockReturnValue(blockAt(1n));
    useChainNow();
    expect(useBlockMock).toHaveBeenCalledWith({ chainId: 31337, query: { refetchInterval: 30_000 } });
  });

  it("is undefined until the first block is read", () => {
    useBlockMock.mockReturnValue(blockAt(undefined));
    expect(useChainNow()).toBeUndefined();
  });
});
