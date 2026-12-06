import { describe, expect, it } from "vitest";
import { createChainClients } from "./chain.js";

describe("createChainClients", () => {
  it("creates one client per configured chain, with the SDK's chain definition", () => {
    const clients = createChainClients(new Map([[31337, "http://127.0.0.1:8545"]]));

    expect([...clients.keys()]).toEqual([31337]);
    expect(clients.get(31337)?.chain.id).toBe(31337);
    expect(clients.has(31338)).toBe(false);
  });
});
