import { describe, expect, it } from "vitest";
import { ApiError } from "../api/errors";
import { authenticationStatus, isBusy, retryWhileBusy } from "./siweStatus";

const busy = new ApiError({ status: 429, code: "RATE_LIMITED", title: "Too many requests", retryAfter: 15 });
const down = new ApiError({ status: 0, code: "API_UNREACHABLE", title: "API unreachable" });
const A = "0xaaaa";
const B = "0xbbbb";

const status = (over: { session?: Partial<Parameters<typeof authenticationStatus>[0]["session"]>; linked?: Partial<Parameters<typeof authenticationStatus>[0]["linked"]>; connected?: string }) =>
  authenticationStatus({
    session: { isPending: false, error: null, data: { address: A }, ...over.session },
    linked: { isPending: false, error: null, loaded: true, group: [A, B], ...over.linked },
    connected: "connected" in over ? over.connected : A,
  });

describe("authenticationStatus", () => {
  it("is authenticated for any wallet of the session's group, unauthenticated for others", () => {
    expect(status({})).toBe("authenticated");
    expect(status({ connected: B })).toBe("authenticated");
    expect(status({ connected: "0xcccc" })).toBe("unauthenticated");
    expect(status({ connected: undefined })).toBe("unauthenticated");
  });

  it("is unauthenticated without a session", () => {
    expect(status({ session: { data: null } })).toBe("unauthenticated");
  });

  it("is loading while the session or the group load", () => {
    expect(status({ session: { isPending: true, data: undefined } })).toBe("loading");
    expect(status({ linked: { isPending: true } })).toBe("loading");
  });

  it("is loading, not signed out, while the API is busy (429) on the session", () => {
    expect(status({ session: { data: undefined, error: busy } })).toBe("loading");
  });

  it("keeps a session already known when a refetch is rate limited", () => {
    expect(status({ session: { error: busy } })).toBe("authenticated");
  });

  it("waits for the group of a busy API only for a wallet other than the session's", () => {
    const linked = { loaded: false, error: busy, group: [A] };
    expect(status({ linked, connected: A })).toBe("authenticated");
    expect(status({ linked, connected: B })).toBe("loading");
  });

  it("treats an unreachable API as no session (authentication is turned off elsewhere)", () => {
    expect(status({ session: { data: undefined, error: down } })).toBe("unauthenticated");
  });
});

describe("retryWhileBusy", () => {
  it("retries a busy API a few times, never an unreachable one or a real error", () => {
    expect(isBusy(busy)).toBe(true);
    expect(retryWhileBusy(0, busy)).toBe(true);
    expect(retryWhileBusy(9, busy)).toBe(true);
    expect(retryWhileBusy(10, busy)).toBe(false);
    expect(retryWhileBusy(0, down)).toBe(false);
    expect(retryWhileBusy(0, new ApiError({ status: 400, code: "BAD_RESPONSE", title: "x" }))).toBe(false);
  });
});
