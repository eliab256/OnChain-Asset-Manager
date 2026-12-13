import { describe, expect, it } from "vitest";
import { ConfigError, isSet, readBoolean, readPositiveInt, readUrl, readUrlList } from "./env.js";

describe("env readers", () => {
  it("treats unset, empty and blank as not set", () => {
    expect([undefined, "", "  "].map((v) => isSet(v))).toEqual([false, false, false]);
    expect(isSet("x")).toBe(true);
  });

  it("collects the problems of every reader in one list", () => {
    const problems: string[] = [];
    readUrl({}, "A_URL", ["http:"], problems);
    readUrl({ B_URL: "ws://x" }, "B_URL", ["http:", "https:"], problems);
    readPositiveInt({ N: "0" }, "N", 1, problems);
    readBoolean({ F: "yes" }, "F", false, problems);
    readUrlList({ L: "http://a,http://a" }, "L", ["http:"], problems);

    expect(problems).toEqual([
      "A_URL is missing",
      "B_URL must start with http:// or https://",
      "N=0 must be a positive integer",
      "F=yes must be true or false",
      "L[1] repeats an earlier URL of the list",
    ]);
  });

  it("applies the fallbacks", () => {
    const problems: string[] = [];
    expect(readPositiveInt({}, "N", 7, problems)).toBe(7);
    expect(readBoolean({ F: " TRUE " }, "F", false, problems)).toBe(true);
    expect(readUrlList({}, "L", ["http:"], problems)).toEqual([]);
    expect(problems).toEqual([]);
  });

  it("names the service in the ConfigError message", () => {
    const error = new ConfigError("API", ["PORT is missing"]);
    expect(error.message).toBe("Invalid API configuration:\n  - PORT is missing");
    expect(error.problems).toEqual(["PORT is missing"]);
  });
});
