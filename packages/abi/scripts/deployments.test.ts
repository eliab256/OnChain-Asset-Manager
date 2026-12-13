import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chainIdOf, DeploymentFileError, readDeploymentEntries, renderDeploymentsModule } from "./deployments.js";

function deployment(chainId: number): Record<string, unknown> {
  const address = "0x0000000000000000000000000000000000000001";
  return {
    chainId,
    startBlock: 0,
    indexManager: address,
    indexFactory: address,
    timelock: address,
    router: { proxy: address },
    priceFeedManager: { proxy: address },
    swapManager: { proxy: address },
    multiSigWallet: { address },
    config: { usdc: address },
  };
}

describe("chainIdOf", () => {
  it("returns the chain id of a valid file", () => {
    expect(chainIdOf({ name: "11155111", content: deployment(11155111) })).toBe(11155111);
  });

  it.each(["sepolia", "0", "031337", "1.5", "-1"])("rejects the file name %s", (name) => {
    expect(() => chainIdOf({ name, content: deployment(1) })).toThrow("name is not a chain id");
  });

  it("rejects a missing nested field", () => {
    const content = { ...deployment(1), router: {} };
    expect(() => chainIdOf({ name: "1", content })).toThrow(new DeploymentFileError("1.json", "router.proxy is missing or not a string"));
  });

  it("rejects a field of the wrong type", () => {
    const content = { ...deployment(1), startBlock: "0" };
    expect(() => chainIdOf({ name: "1", content })).toThrow("startBlock is missing or not a number");
  });

  it("rejects a chainId field that disagrees with the file name", () => {
    expect(() => chainIdOf({ name: "1", content: deployment(31337) })).toThrow("chainId is 31337, not 1");
  });
});

describe("renderDeploymentsModule", () => {
  it("lists the chain ids in ascending order, imports included", () => {
    const source = renderDeploymentsModule(
      [
        { name: "31338", content: deployment(31338) },
        { name: "1", content: deployment(1) },
        { name: "31337", content: deployment(31337) },
      ],
      "../../../deployments",
    );
    expect(source).toContain("export const deploymentChainIds = [1, 31337, 31338] as const;");
    expect(source).toContain('import deployment1 from "../../../deployments/1.json" with { type: "json" };');
    expect(source).toContain("  31338: deployment31338,");
  });

  it("fails with no deployment at all", () => {
    expect(() => renderDeploymentsModule([], "../d")).toThrow("deployments/ has no <chainId>.json");
  });

  it("fails on the first invalid file", () => {
    expect(() => renderDeploymentsModule([{ name: "x", content: {} }], "../d")).toThrow(DeploymentFileError);
  });
});

describe("readDeploymentEntries", () => {
  let directory: string | undefined;
  afterEach(() => {
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it("reads only the .json files", () => {
    directory = mkdtempSync(join(tmpdir(), "oam-deployments-"));
    writeFileSync(join(directory, "1.json"), JSON.stringify(deployment(1)));
    writeFileSync(join(directory, "README.md"), "not a deployment");
    expect(readDeploymentEntries(directory)).toEqual([{ name: "1", content: deployment(1) }]);
  });
});
