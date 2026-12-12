// Verify a static/no-JS page and the live UI with synthetic, intercepted responses only.
/* global process, console, URL, document, window */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
const requireWeb = createRequire(new URL("../../web/package.json", import.meta.url));
const { chromium } = requireWeb("@playwright/test");
process.env.VITE_BRAND_ENV = "local";
process.env.PUBLIC_TURNSTILE_SITE_KEY = "local-smoke-public-placeholder"; // not a real key
const root = fileURLToPath(new URL("..", import.meta.url));
const server = await createServer({
  root,
  server: { host: "127.0.0.1", port: 0, strictPort: true },
  logLevel: "error",
});
let browser;
try {
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, "");
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const bare = await browser.newContext({
    javaScriptEnabled: false,
    viewport: { width: 375, height: 812 },
    colorScheme: "dark",
  });
  const page = await bare.newPage();
  await page.route("**/*", (route) =>
    route
      .request()
      .url()
      .startsWith(origin + "/")
      ? route.continue()
      : route.abort(),
  );
  for (const [p, lang] of [
    ["/", "en"],
    ["/vi", "vi"],
    ["/ja/docs", "ja"],
  ]) {
    assert.equal((await page.goto(origin + p)).status(), 200);
    assert.equal(await page.locator("html").getAttribute("lang"), lang);
    assert.ok(await page.locator("h1").isVisible());
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  }
  assert.equal((await page.goto(origin + "/vi/wrong-route")).status(), 404);
  assert.equal(await page.locator("html").getAttribute("lang"), "vi");
  await bare.close();
  const interactive = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const live = await interactive.newPage();
  let status = 429,
    challenges = 0;
  const sent = [],
    otherRequests = [];
  await live.route("**/*", async (route) => {
    const req = route.request(),
      url = req.url();
    if (url.startsWith(origin + "/")) return route.continue();
    if (url.startsWith("https://challenges.cloudflare.com/turnstile/v0/api.js?")) {
      challenges++;
      return route.fulfill({
        contentType: "application/javascript",
        body: 'window.turnstile={render:(_el,opts)=>{setTimeout(()=>opts.callback("local-token"),0);return "fake-widget"},remove:()=>{}};',
      });
    }
    if (url.endsWith("/public/waitlist") && req.method() === "POST") {
      sent.push(req.postDataJSON());
      return route.fulfill({
        status,
        headers: { "Access-Control-Allow-Origin": origin },
        body: "{}",
      });
    }
    if (url.endsWith("/public/waitlist") && req.method() === "OPTIONS")
      return route.fulfill({
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        },
      });
    otherRequests.push(url);
    return route.abort();
  });
  await live.goto(origin + "/");
  assert.equal(challenges, 0);
  assert.equal(
    await live
      .getByRole("heading", { level: 1 })
      .innerText()
      .then((t) => t.replace(/\s+/g, " ").trim()),
    "Every AI agent. One room.",
  );
  await live.locator("[data-demo]").click();
  assert.match(await live.locator("[data-event-status]").innerText(), /Codex/);
  await live.locator("[name=email]").fill("sample@example.invalid");
  await live.locator("[name=company]").fill("Sample");
  await live.locator("[name=note]").fill("Local fixture.");
  await live.locator("[data-challenge]").click();
  await live.locator("[type=submit]").click();
  await live.getByText("Too many requests. Please try again later.").waitFor();
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0]).sort(), [
    "company",
    "email",
    "note",
    "turnstile_token",
    "website",
  ]);
  assert.equal(sent[0].website, "");
  assert.equal(sent[0].turnstile_token, "local-token");
  status = 202;
  await live.locator("[data-challenge]").click();
  await live.locator("[type=submit]").click();
  await live.getByText("Request received. No account has been created.").waitFor();
  assert.equal(sent.length, 2);
  assert.equal(await live.locator("[name=email]").isDisabled(), true);
  assert.equal(challenges, 1);
  assert.deepEqual(otherRequests, []);
  console.log(
    "PASS: no-JS 3 locales at 375px; HTTP 404; demo; on-demand local Turnstile mock, 429 retry / 202 success; no external requests.",
  );
} finally {
  await browser?.close();
  await server.close();
}
