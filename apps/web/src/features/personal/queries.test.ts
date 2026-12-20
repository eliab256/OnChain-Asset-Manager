import type { Query } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useMarkNotificationsRead, useRefreshPersonal } from "./queries";

// The hooks are called as plain functions: useCallback is a pass-through, the query client and the API are mocks.
const mocks = vi.hoisted(() => ({ invalidateQueries: vi.fn(), post: vi.fn() }));

vi.mock("react", () => ({ useCallback: <T>(fn: T) => fn }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }) }));
vi.mock("../../api/chain", () => ({ useApiChainId: () => "31337" }));
vi.mock("../../api/client", () => ({ api: {}, apiClient: { POST: mocks.post } }));
vi.mock("../../session/context", () => ({ useSession: () => ({ signedIn: true }) }));

beforeEach(() => {
  mocks.invalidateQueries.mockReset().mockResolvedValue(undefined);
  mocks.post.mockReset().mockResolvedValue({});
});

/** The predicate useRefreshPersonal hands to invalidateQueries (named as a hook: it calls one). */
function usePersonalPredicate(): (query: Query) => boolean {
  void useRefreshPersonal()();
  const [filters] = mocks.invalidateQueries.mock.lastCall as [{ predicate: (query: Query) => boolean }];
  return filters.predicate;
}

const query = (...queryKey: unknown[]) => ({ queryKey }) as unknown as Query;

describe("useRefreshPersonal", () => {
  it("invalidates the session, the /me routes and the positions", () => {
    const isPersonal = usePersonalPredicate();
    for (const path of ["/v1/session", "/v1/me/wallets", "/v1/{chainId}/me/notifications", "/v1/{chainId}/me/transfer-costs/pending", "/v1/{chainId}/users/{address}/positions"]) {
      expect(isPersonal(query("get", path, {})), path).toBe(true);
    }
  });

  it("leaves the public data alone", () => {
    const isPersonal = usePersonalPredicate();
    for (const path of ["/v1/{chainId}/indexes", "/v1/{chainId}/indexes/{address}", "/v1/{chainId}/indexer/status"]) {
      expect(isPersonal(query("get", path, {})), path).toBe(false);
    }
    // keys that are not openapi-react-query's [method, path, params]
    expect(isPersonal(query("chainNow"))).toBe(false);
    expect(isPersonal(query("get", 42))).toBe(false);
  });
});

describe("useMarkNotificationsRead", () => {
  const item = (i: number) => ({ type: "PRICE_FEED_STALE", dedupKey: `k${i}`, extra: "dropped" }) as unknown as Parameters<ReturnType<typeof useMarkNotificationsRead>>[0][number];

  it("does nothing for an empty list", async () => {
    await useMarkNotificationsRead()([]);
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.invalidateQueries).not.toHaveBeenCalled();
  });

  it("sends at most 100 pairs per call, only type and dedupKey, then refreshes once", async () => {
    const items = Array.from({ length: 250 }, (_, i) => item(i));
    await useMarkNotificationsRead()(items);

    expect(mocks.post).toHaveBeenCalledTimes(3);
    const calls = mocks.post.mock.calls as [string, { params: unknown; body: { items: unknown[] } }][];
    const bodies = calls.map(([path, init]) => {
      expect(path).toBe("/v1/{chainId}/me/notifications/read");
      expect(init.params).toEqual({ path: { chainId: "31337" } });
      return init.body.items;
    });
    expect(bodies.map((b) => b.length)).toEqual([100, 100, 50]);
    expect(bodies[0]?.[0]).toEqual({ type: "PRICE_FEED_STALE", dedupKey: "k0" });
    expect(bodies[2]?.at(-1)).toEqual({ type: "PRICE_FEED_STALE", dedupKey: "k249" });
    expect(mocks.invalidateQueries).toHaveBeenCalledTimes(1);
  });
});
