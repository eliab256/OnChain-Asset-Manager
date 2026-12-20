import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingLink } from "./walletLink";

// The hook is called as a plain function: React's hooks are replaced by pass-throughs, so the test reads the shared
// store directly, and wagmi, the SDK and the API are mocks.
const mocks = vi.hoisted(() => ({
  signTypedData: vi.fn(),
  buildLinkWalletsTypedData: vi.fn(),
  post: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("react", () => ({
  useCallback: <T>(fn: T) => fn,
  useSyncExternalStore: <T>(_subscribe: unknown, snapshot: () => T) => snapshot(),
}));
vi.mock("wagmi", () => ({ useConfig: () => ({}) }));
vi.mock("wagmi/actions", () => ({ signTypedData: mocks.signTypedData }));
vi.mock("@oam/sdk", () => ({ buildLinkWalletsTypedData: mocks.buildLinkWalletsTypedData }));
vi.mock("../../api/client", () => ({ apiClient: { POST: mocks.post } }));
vi.mock("./queries", () => ({ useRefreshPersonal: () => mocks.refresh }));

const KEY = "oam.pending-link";
const NOW = Date.parse("2026-12-14T12:00:00Z");
const NOW_S = NOW / 1000;
const A = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const B = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}

const pending = (deadline: number): PendingLink => ({ walletA: A.toLowerCase(), walletB: B.toLowerCase(), deadline: String(deadline), signatureA: "0xaa" });

/** Fresh module over a sessionStorage holding `stored` under the link's key (the store reads it when it loads). */
async function load(storage: ReturnType<typeof memoryStorage> | object) {
  vi.resetModules();
  vi.stubGlobal("window", { sessionStorage: storage });
  return import("./walletLink");
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  mocks.signTypedData.mockReset();
  mocks.buildLinkWalletsTypedData.mockReset().mockReturnValue({ primaryType: "LinkWallets" });
  mocks.post.mockReset().mockResolvedValue({});
  mocks.refresh.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("pending link read at load", () => {
  it("restores a link that has not expired", async () => {
    const link = pending(NOW_S + 60);
    const { useWalletLink } = await load(memoryStorage({ [KEY]: JSON.stringify(link) }));
    expect(useWalletLink()).toMatchObject({ pending: link, justLinked: false });
  });

  it("drops a link whose deadline has passed, the deadline second included", async () => {
    for (const deadline of [NOW_S - 1, NOW_S]) {
      const { useWalletLink } = await load(memoryStorage({ [KEY]: JSON.stringify(pending(deadline)) }));
      expect(useWalletLink().pending, String(deadline)).toBeNull();
    }
  });

  it("ignores corrupted or incomplete content", async () => {
    const { signatureA: _, ...noSignature } = pending(NOW_S + 60);
    for (const raw of ["{not json", "null", "42", JSON.stringify(noSignature), JSON.stringify({ ...pending(NOW_S + 60), deadline: NOW_S + 60 }), JSON.stringify({ ...pending(0), deadline: "soon" })]) {
      const { useWalletLink } = await load(memoryStorage({ [KEY]: raw }));
      expect(useWalletLink().pending, raw).toBeNull();
    }
  });

  it("starts empty when sessionStorage throws", async () => {
    const { useWalletLink } = await load({
      getItem: () => {
        throw new Error("SecurityError");
      },
    });
    expect(useWalletLink().pending).toBeNull();
  });
});

describe("useWalletLink", () => {
  it("start: saves the first signature, lowercase addresses and a deadline 30 minutes ahead of the browser clock", async () => {
    const storage = memoryStorage();
    const { useWalletLink } = await load(storage);
    mocks.signTypedData.mockResolvedValue("0xaa");
    await useWalletLink().start(A, B);

    expect(mocks.buildLinkWalletsTypedData).toHaveBeenCalledWith({ walletA: A, walletB: B, deadline: BigInt(NOW_S + 1800), nowSeconds: BigInt(NOW_S) });
    expect(mocks.signTypedData).toHaveBeenCalledWith({}, { account: A, primaryType: "LinkWallets" });
    const expected = pending(NOW_S + 1800);
    expect(useWalletLink().pending).toEqual(expected);
    expect(JSON.parse(storage.data.get(KEY) ?? "null")).toEqual(expected);
  });

  it("shares one state between every caller", async () => {
    const { useWalletLink } = await load(memoryStorage());
    mocks.signTypedData.mockResolvedValue("0xaa");
    await useWalletLink().start(A, B);
    expect(useWalletLink().pending).toBe(useWalletLink().pending);
  });

  it("start: keeps nothing when the wallet refuses to sign", async () => {
    const storage = memoryStorage();
    const { useWalletLink } = await load(storage);
    mocks.signTypedData.mockRejectedValue(new Error("User rejected"));
    await expect(useWalletLink().start(A, B)).rejects.toThrow("User rejected");
    expect(useWalletLink().pending).toBeNull();
    expect(storage.data.size).toBe(0);
  });

  it("complete: refuses any wallet but the second one", async () => {
    const link = pending(NOW_S + 600);
    const { useWalletLink } = await load(memoryStorage({ [KEY]: JSON.stringify(link) }));
    await expect(useWalletLink().complete(A)).rejects.toThrow("Connect the second wallet first");
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("complete: refuses when no link is pending", async () => {
    const { useWalletLink } = await load(memoryStorage());
    await expect(useWalletLink().complete(B)).rejects.toThrow("Connect the second wallet first");
  });

  it("complete: signs the same message with the second wallet, posts both signatures, clears the link and refreshes", async () => {
    const link = pending(NOW_S + 600);
    const storage = memoryStorage({ [KEY]: JSON.stringify(link) });
    const { useWalletLink } = await load(storage);
    mocks.signTypedData.mockResolvedValue("0xbb");
    // the second wallet connects with a checksummed address
    await useWalletLink().complete(B);

    expect(mocks.buildLinkWalletsTypedData).toHaveBeenCalledWith({ walletA: link.walletA, walletB: link.walletB, deadline: BigInt(link.deadline), nowSeconds: BigInt(NOW_S) });
    expect(mocks.post).toHaveBeenCalledWith("/v1/wallet-links", {
      body: {
        wallets: [
          { address: link.walletA, signature: "0xaa" },
          { address: link.walletB, signature: "0xbb" },
        ],
        deadline: link.deadline,
      },
    });
    expect(useWalletLink()).toMatchObject({ pending: null, justLinked: true });
    expect(storage.data.has(KEY)).toBe(false);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("complete: keeps the link when the API refuses it, so the user can retry", async () => {
    const link = pending(NOW_S + 600);
    const { useWalletLink } = await load(memoryStorage({ [KEY]: JSON.stringify(link) }));
    mocks.signTypedData.mockResolvedValue("0xbb");
    mocks.post.mockRejectedValue(new Error("SIGNATURE_INVALID"));
    await expect(useWalletLink().complete(B)).rejects.toThrow("SIGNATURE_INVALID");
    expect(useWalletLink()).toMatchObject({ pending: link, justLinked: false });
  });

  it("drops the link at its deadline while the page stays open", async () => {
    const storage = memoryStorage({ [KEY]: JSON.stringify(pending(NOW_S + 600)) });
    const { useWalletLink } = await load(storage);
    await vi.advanceTimersByTimeAsync(599_000);
    expect(useWalletLink().pending).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(useWalletLink().pending).toBeNull();
    expect(storage.data.has(KEY)).toBe(false);
  });

  it("complete: refuses an expired link before asking the second wallet to sign", async () => {
    const storage = memoryStorage({ [KEY]: JSON.stringify(pending(NOW_S + 600)) });
    const { useWalletLink, LinkExpiredError } = await load(storage);
    // The clock moved past the deadline but the timer hasn't fired (a tab asleep in the background).
    vi.setSystemTime(NOW + 601_000);
    await expect(useWalletLink().complete(B)).rejects.toBeInstanceOf(LinkExpiredError);
    expect(mocks.signTypedData).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
    expect(useWalletLink().pending).toBeNull();
    expect(storage.data.has(KEY)).toBe(false);
  });

  it("cancel and dismiss clear the link and the confirmation", async () => {
    const storage = memoryStorage({ [KEY]: JSON.stringify(pending(NOW_S + 600)) });
    const { useWalletLink } = await load(storage);
    useWalletLink().cancel();
    expect(useWalletLink().pending).toBeNull();
    expect(storage.data.has(KEY)).toBe(false);

    mocks.signTypedData.mockResolvedValue("0xaa");
    await useWalletLink().start(A, B);
    mocks.signTypedData.mockResolvedValue("0xbb");
    await useWalletLink().complete(B);
    expect(useWalletLink().justLinked).toBe(true);
    useWalletLink().dismiss();
    expect(useWalletLink()).toMatchObject({ pending: null, justLinked: false });
  });

  it("keeps the link in memory when sessionStorage refuses the write", async () => {
    const fail = () => {
      throw new Error("QuotaExceededError");
    };
    const { useWalletLink } = await load({ getItem: () => null, setItem: fail, removeItem: fail });
    mocks.signTypedData.mockResolvedValue("0xaa");
    await useWalletLink().start(A, B);
    expect(useWalletLink().pending).toEqual(pending(NOW_S + 1800));
  });
});
