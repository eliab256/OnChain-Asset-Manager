import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "./client";
import { waitForIndexer } from "./waitForIndexer";

vi.mock("./client", () => ({ apiClient: { GET: vi.fn() } }));

const get = vi.mocked(apiClient.GET);

/** Answer of GET /v1/{chainId}/indexer/status with the checkpoint at `blockNumber` (null: nothing indexed yet). */
function status(blockNumber: string | null) {
  return { data: { data: { checkpoint: blockNumber === null ? null : { blockNumber } } } } as unknown as Awaited<ReturnType<typeof apiClient.GET>>;
}

/** A request that never answers until its signal aborts, as fetch does. */
const hangUntilAborted = ((_path: string, init: { signal: AbortSignal }) =>
  new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof apiClient.GET;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
  get.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("waitForIndexer", () => {
  it("resolves true at once when the checkpoint already reached the block", async () => {
    get.mockResolvedValue(status("120"));
    await expect(waitForIndexer("31337", 120n)).resolves.toBe(true);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith("/v1/{chainId}/indexer/status", { params: { path: { chainId: "31337" } }, signal: expect.any(AbortSignal) as AbortSignal });
  });

  it("polls until the checkpoint reaches the block", async () => {
    get.mockResolvedValueOnce(status(null)).mockResolvedValueOnce(status("99")).mockResolvedValue(status("100"));
    const result = waitForIndexer("31337", 100n);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(result).resolves.toBe(true);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("keeps trying while the API is down", async () => {
    get.mockRejectedValueOnce(new Error("API unreachable")).mockResolvedValue(status("100"));
    const result = waitForIndexer("31337", 100n);
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(result).resolves.toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("resolves false at the deadline, not after it", async () => {
    get.mockResolvedValue(status("1"));
    let settled: boolean | undefined;
    void waitForIndexer("31337", 100n, 5_000).then((r) => (settled = r));
    // Calls at 0, 1.5, 3 and 4.5 s; the last pause is cut to 0.5 s and the wait ends at 5 s.
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(false);
    expect(get).toHaveBeenCalledTimes(4);
  });

  it("gives each request only the time left, so a hanging request ends at the deadline", async () => {
    // AbortSignal.timeout runs on real timers: replaced by a controller the test aborts at the deadline itself.
    const controllers: { ms: number; controller: AbortController }[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      controllers.push({ ms, controller });
      return controller.signal;
    });
    get
      .mockResolvedValueOnce(status("1"))
      .mockImplementation(hangUntilAborted);
    let settled: boolean | undefined;
    void waitForIndexer("31337", 100n, 5_000).then((r) => (settled = r));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(controllers.map((c) => c.ms)).toEqual([5_000, 3_500]);
    // The second request hangs; at the deadline its signal fires and the wait resolves false.
    await vi.advanceTimersByTimeAsync(3_500);
    expect(settled).toBeUndefined();
    controllers[1]?.controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(get).toHaveBeenCalledTimes(2);
    timeout.mockRestore();
  });

  it("compares block numbers as bigints, not as strings", async () => {
    get.mockResolvedValue(status("1000"));
    await expect(waitForIndexer("31337", 999n)).resolves.toBe(true);
  });
});
