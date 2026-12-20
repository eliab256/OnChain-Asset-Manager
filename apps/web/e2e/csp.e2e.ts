import { expect, test } from "@playwright/test";

// The production build under its own Content-Security-Policy (vite preview sends the headers of
// deploy/securityHeaders.ts): using the app must cause no violation, and the policy must still block what it is for.
// A library update that needs a new host fails here, before a deploy. The API answers only its FRONTEND_ORIGIN
// (port 5173), so here its calls fail on CORS: that is not a CSP violation and doesn't matter to this test.

type Recorder = Window & { __csp: string[] };

const API = process.env.E2E_API_URL ?? "http://localhost:3001";

test("the production build runs under its CSP without violations, and the CSP blocks inline scripts and other hosts", async ({ page, request }) => {
  await page.addInitScript(() => {
    (window as unknown as Recorder).__csp = [];
    document.addEventListener("securitypolicyviolation", (e) => (window as unknown as Recorder).__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });

  const res = await page.goto("/");
  const headers = res?.headers() ?? {};
  expect(headers["content-security-policy"] ?? headers["content-security-policy-report-only"]).toContain("script-src 'self'");
  expect(headers["x-content-type-options"]).toBe("nosniff");

  // An Index by deep link (chain reads; the address comes from the API here, where CORS doesn't apply), RainbowKit's
  // modal, a page loaded on first visit through the menu, and another deep link.
  const indexes = (await (await request.get(`${API}/v1/31337/indexes`)).json()) as { data: { address: string }[] };
  await page.goto(`/index/${indexes.data[0]?.address ?? ""}`);
  await expect(page.getByRole("textbox", { name: "You pay" })).toBeVisible();
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "Compare" }).first().click();
  await expect(page).toHaveURL(/\/compare/);
  await page.goto("/portfolio");
  await page.waitForTimeout(1_000);
  expect(await page.evaluate(() => (window as unknown as Recorder).__csp)).toEqual([]);

  // The policy blocks what it is for: an injected inline script and a request to a host outside connect-src.
  const blocked = await page.evaluate(async () => {
    const before = (window as unknown as Recorder).__csp.length;
    const script = document.createElement("script");
    script.textContent = "window.__inlineRan = true";
    document.body.appendChild(script);
    await fetch("https://example.com/").catch(() => undefined);
    await new Promise((r) => setTimeout(r, 300));
    return {
      inlineRan: (window as unknown as { __inlineRan?: boolean }).__inlineRan === true,
      directives: (window as unknown as Recorder).__csp.slice(before).map((v) => v.split(" ")[0]),
    };
  });
  expect(blocked.inlineRan).toBe(false);
  expect(blocked.directives).toEqual(expect.arrayContaining(["script-src-elem", "connect-src"]));
});
