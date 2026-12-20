import { expect, test, type Page } from "@playwright/test";

// Every page at phone and desktop width, in the three languages: nothing may overflow the viewport horizontally
// (the usual sign of a long translation or a table that doesn't wrap). Signed in as a MultiSig owner, so the personal
// pages and the admin page render with data. Screenshots go to test-results/ for a look by eye.
const API = process.env.E2E_API_URL ?? "http://localhost:3001";
const LOCALES = ["en", "it", "es"] as const;
// common.loading in the three dictionaries: a page still loading isn't measured.
const LOADING = /^(Loading…|Caricamento…|Cargando…)$/;
// NotFoundPage's title in the three dictionaries.
const NOT_FOUND = /^(Page not found|Pagina non trovata|Página no encontrada)$/;
const WIDTHS = [390, 1280] as const;

async function signInAsOwner(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  await page.getByRole("button", { name: /Owner 1/ }).click();
  await page.getByRole("button", { name: "Sign message" }).click();
  await expect(page.getByRole("link", { name: "Admin" }).first()).toBeAttached();
}

/** Width the page scrolls to beyond the viewport; 0 when nothing overflows. */
async function overflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
}

test.setTimeout(15 * 60_000);

test("no page overflows at 390 and 1280 px in English, Italian and Spanish", async ({ page, request }) => {
  const res = await request.get(`${API}/v1/31337/indexes`);
  const index = ((await res.json()) as { data: { address: string }[] }).data[0]?.address;
  expect(index, "an index on the local chain: run `make start`").toBeDefined();
  const pages = ["/", `/index/${index}`, "/compare", "/portfolio", "/portfolio/allowances", "/wallets", "/notifications", "/admin?tab=multisig", "/admin?tab=weights", "/admin?tab=feeds"];

  await signInAsOwner(page);
  const problems: string[] = [];
  for (const locale of LOCALES) {
    await page.evaluate((l) => localStorage.setItem("oam.locale", l), locale);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      for (const path of pages) {
        await page.goto(path);
        await page.waitForLoadState("networkidle");
        // Sixty pages in a row pass the API's 300 requests per minute: the app then shows "loading" and retries after
        // Retry-After, never a signed-out state. Wait for it, so every page is measured with its data.
        await expect(page.getByText(LOADING)).toHaveCount(0, { timeout: 90_000 });
        if (await page.getByText(NOT_FOUND).count()) problems.push(`${locale} ${width}px ${path}: page not found`);
        const extra = await overflow(page);
        if (extra > 0) problems.push(`${locale} ${width}px ${path}: ${extra}px wider than the viewport`);
        await page.screenshot({ path: `test-results/layout/${locale}-${width}-${path.replace(/[/?=]/g, "_") || "home"}.png`, fullPage: true });
      }
    }
  }
  expect(problems).toEqual([]);
});
