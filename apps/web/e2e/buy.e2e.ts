import { expect, test, type APIRequestContext } from "@playwright/test";

// Buy through the real stack: RainbowKit with an anvil test wallet, SIWE sign-in, the trade panel (permit by default,
// simulation, wallet, receipt, wait for the indexer), then the position as the API reports it.
const API = process.env.E2E_API_URL ?? "http://localhost:3001";
const CHAIN = "31337";
// anvil account 4, "Investor A" in src/wallet/devWallets.ts; `make dev` / `make start` fund it with USDC.
const INVESTOR = "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65";

async function firstOpenIndex(request: APIRequestContext): Promise<string> {
  const res = await request.get(`${API}/v1/${CHAIN}/indexes`);
  expect(res.ok(), "API reachable: run `make start` first").toBe(true);
  const body = (await res.json()) as { data: { address: string; initialized: boolean }[] };
  const index = body.data.find((i) => i.initialized);
  if (!index) throw new Error("No initialized index on the local chain: run `make start` (it deploys and seeds one).");
  return index.address;
}

async function sharesOf(request: APIRequestContext, index: string): Promise<bigint> {
  const res = await request.get(`${API}/v1/${CHAIN}/users/${INVESTOR}/balances`);
  const body = (await res.json()) as { data: { index: string; balance: string }[] };
  return BigInt(body.data.find((b) => b.index === index)?.balance ?? "0");
}

test("an investor connects, signs in and buys shares with a permit", async ({ page, request }) => {
  const index = await firstOpenIndex(request);
  const before = await sharesOf(request, index);

  await page.goto("/");
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  await page.getByRole("button", { name: /Investor A/ }).click();
  // RainbowKit asks the signature right after connecting (SIWE through the API session).
  await page.getByRole("button", { name: "Sign message" }).click();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);

  await page.goto(`/index/${index}`);
  await page.getByRole("textbox", { name: "You pay" }).fill("25");
  const buy = page.getByRole("button", { name: "Buy", exact: true }).last();
  await expect(buy).toBeEnabled();
  await buy.click();

  // Simulation, permit signature, transaction, receipt, then the indexer's checkpoint.
  await expect(page.getByText("Shares bought.")).toBeVisible({ timeout: 90_000 });
  await expect.poll(() => sharesOf(request, index), { timeout: 30_000 }).toBeGreaterThan(before);
});
