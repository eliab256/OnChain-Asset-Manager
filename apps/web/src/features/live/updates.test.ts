import { describe, expect, it } from "vitest";
import { apiQueryStale, notificationKey, parseLiveEvent, reconnectDelay, wagmiQueryStale, type LiveEvent } from "./updates";

const INDEX = "0x00000000000000000000000000000000000000aa";
const OTHER = "0x00000000000000000000000000000000000000bb";
const USER = "0x00000000000000000000000000000000000000cc";

const key = (path: string, params: Record<string, string> = {}) => ["get", path, { params: { path: { chainId: "31337", ...params } } }];

describe("parseLiveEvent", () => {
  it("parses the four events of the contract", () => {
    expect(parseLiveEvent("block", '{"chainId":31337,"blockNumber":"12"}')).toEqual({ type: "block", chainId: 31337, blockNumber: 12n });
    expect(parseLiveEvent("index", `{"chainId":31337,"index":"${INDEX.toUpperCase().replace("0X", "0x")}","blockNumber":"3"}`)).toEqual({
      type: "index",
      chainId: 31337,
      index: INDEX,
      blockNumber: 3n,
    });
    expect(parseLiveEvent("position", `{"chainId":1,"index":"${INDEX}","address":"${USER}","blockNumber":"7"}`)).toEqual({
      type: "position",
      chainId: 1,
      index: INDEX,
      address: USER,
      blockNumber: 7n,
    });
    expect(
      parseLiveEvent("notification", `{"chainId":1,"type":"SHARES_RECEIVED","dedupKey":"0xabc:4","recipient":"${USER}","blockNumber":"9"}`),
    ).toEqual({ type: "notification", chainId: 1, notificationType: "SHARES_RECEIVED", dedupKey: "0xabc:4", recipient: USER, blockNumber: 9n });
  });

  it("rejects unknown events and payloads outside the contract", () => {
    expect(parseLiveEvent("reorg", '{"chainId":1,"blockNumber":"1"}')).toBeNull();
    expect(parseLiveEvent("block", "not json")).toBeNull();
    expect(parseLiveEvent("block", "null")).toBeNull();
    expect(parseLiveEvent("block", '{"chainId":"1","blockNumber":"1"}')).toBeNull();
    expect(parseLiveEvent("block", '{"chainId":1,"blockNumber":12}')).toBeNull();
    expect(parseLiveEvent("block", '{"chainId":1,"blockNumber":"-1"}')).toBeNull();
    expect(parseLiveEvent("index", '{"chainId":1,"blockNumber":"1"}')).toBeNull();
    expect(parseLiveEvent("position", `{"chainId":1,"index":"${INDEX}","blockNumber":"1"}`)).toBeNull();
    expect(parseLiveEvent("notification", '{"chainId":1,"type":"X","dedupKey":"","recipient":"0x1","blockNumber":"1"}')).toBeNull();
  });
});

describe("apiQueryStale", () => {
  const block: LiveEvent = { type: "block", chainId: 31337, blockNumber: 1n };
  const index: LiveEvent = { type: "index", chainId: 31337, index: INDEX, blockNumber: 1n };
  const position: LiveEvent = { type: "position", chainId: 31337, index: INDEX, address: USER, blockNumber: 1n };
  const notification: LiveEvent = { type: "notification", chainId: 31337, notificationType: "TRADE_CONFIRMED", dedupKey: "k", recipient: USER, blockNumber: 1n };

  it("touches only queries of the event's chain", () => {
    expect(apiQueryStale(index, ["get", "/v1/{chainId}/indexes", { params: { path: { chainId: "1" } } }])).toBe(false);
    expect(apiQueryStale(index, key("/v1/{chainId}/indexes"))).toBe(true);
    expect(apiQueryStale(position, ["get", "/v1/me/wallets", {}])).toBe(false);
    expect(apiQueryStale(block, ["readContracts", { chainId: 31337 }])).toBe(false);
  });

  it("block: checkpoint and allowances", () => {
    expect(apiQueryStale(block, key("/v1/{chainId}/indexer/status"))).toBe(true);
    expect(apiQueryStale(block, key("/v1/{chainId}/users/{address}/allowances", { address: USER }))).toBe(true);
    expect(apiQueryStale(block, key("/v1/{chainId}/indexes"))).toBe(false);
  });

  it("index: the list, that Index's routes and the positions", () => {
    expect(apiQueryStale(index, key("/v1/{chainId}/indexes/{index}", { index: INDEX }))).toBe(true);
    expect(apiQueryStale(index, key("/v1/{chainId}/indexes/{index}/nav", { index: INDEX.toUpperCase().replace("0X", "0x") }))).toBe(true);
    expect(apiQueryStale(index, key("/v1/{chainId}/indexes/{index}/trades", { index: OTHER }))).toBe(false);
    expect(apiQueryStale(index, key("/v1/{chainId}/users/{address}/positions", { address: USER }))).toBe(true);
    expect(apiQueryStale(index, key("/v1/{chainId}/me/notifications"))).toBe(false);
  });

  it("position: personal routes and that Index's holders", () => {
    expect(apiQueryStale(position, key("/v1/{chainId}/users/{address}/positions", { address: OTHER }))).toBe(true);
    expect(apiQueryStale(position, key("/v1/{chainId}/me/transfer-costs/pending"))).toBe(true);
    expect(apiQueryStale(position, key("/v1/{chainId}/indexes/{index}/holders", { index: INDEX }))).toBe(true);
    expect(apiQueryStale(position, key("/v1/{chainId}/indexes/{index}/holders", { index: OTHER }))).toBe(false);
    expect(apiQueryStale(position, key("/v1/{chainId}/indexes/{index}", { index: INDEX }))).toBe(false);
  });

  it("notification: notifications and transfers waiting for a price", () => {
    expect(apiQueryStale(notification, key("/v1/{chainId}/me/notifications"))).toBe(true);
    expect(apiQueryStale(notification, key("/v1/{chainId}/me/transfer-costs/pending"))).toBe(true);
    expect(apiQueryStale(notification, key("/v1/{chainId}/users/{address}/positions", { address: USER }))).toBe(false);
  });
});

describe("wagmiQueryStale", () => {
  const block: LiveEvent = { type: "block", chainId: 31337, blockNumber: 1n };
  it("reads balances, allowances and the latest block again on the event's chain", () => {
    expect(wagmiQueryStale(block, ["readContracts", { chainId: 31337 }])).toBe(true);
    expect(wagmiQueryStale(block, ["readContract", { chainId: 1 }])).toBe(false);
    expect(wagmiQueryStale(block, ["block", {}])).toBe(true);
    expect(wagmiQueryStale(block, ["get", "/v1/{chainId}/indexes", {}])).toBe(false);
    expect(wagmiQueryStale({ type: "index", chainId: 31337, index: INDEX, blockNumber: 1n }, ["readContracts", { chainId: 31337 }])).toBe(false);
  });
});

describe("helpers", () => {
  it("one key per notification group", () => {
    expect(notificationKey("SHARES_RECEIVED", "0xabc:4")).toBe("SHARES_RECEIVED:0xabc:4");
  });
  it("reconnect delay doubles from 5 s up to 60 s", () => {
    expect([0, 1, 2, 3, 4, 10].map(reconnectDelay)).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
  });
});
