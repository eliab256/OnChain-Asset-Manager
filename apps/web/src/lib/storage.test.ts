import { afterEach, describe, expect, it, vi } from "vitest";
import { readStorage, writeStorage } from "./storage";

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("storage helpers", () => {
  it("reads, writes and removes a value", () => {
    const storage = memoryStorage();
    vi.stubGlobal("window", { localStorage: storage });
    expect(readStorage("k")).toBeNull();
    writeStorage("k", "v");
    expect(readStorage("k")).toBe("v");
    writeStorage("k", null);
    expect(storage.data.has("k")).toBe(false);
  });

  it("never throws when localStorage throws", () => {
    const fail = () => {
      throw new Error("SecurityError");
    };
    vi.stubGlobal("window", { localStorage: { getItem: fail, setItem: fail, removeItem: fail } });
    expect(readStorage("k")).toBeNull();
    expect(() => writeStorage("k", "v")).not.toThrow();
    expect(() => writeStorage("k", null)).not.toThrow();
  });

  it("never throws when localStorage is missing", () => {
    vi.stubGlobal("window", {});
    expect(readStorage("k")).toBeNull();
    expect(() => writeStorage("k", "v")).not.toThrow();
  });
});
