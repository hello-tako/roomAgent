/* global window, document, performance */
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const LANDING_DIST = join(ROOT, "apps/landing/dist");
const CHROME =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".woff2": "font/woff2",
};

export function startStaticServer(inputRootDir) {
  const rootDir = resolve(inputRootDir);
  return new Promise((resolveServer) => {
    const server = createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      let decodedPathname;
      try {
        decodedPathname = decodeURIComponent(reqUrl.pathname);
      } catch {
        res.writeHead(400).end("Bad Request");
        return;
      }
      const rel = decodedPathname.replace(/^\/+/, "");
      let filePath = resolve(rootDir, rel);
      if (filePath !== rootDir && !filePath.startsWith(rootDir + sep)) {
        res.writeHead(403).end();
        return;
      }
      if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
        const subIndex = join(filePath, "index.html");
        filePath = existsSync(subIndex) ? subIndex : join(rootDir, "index.html");
      }
      const ext = extname(filePath);
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      res.end(readFileSync(filePath));
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolveServer({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function main() {
  if (!existsSync(join(LANDING_DIST, "index.html"))) {
    console.error("Missing apps/landing/dist/index.html — run landing build first.");
    process.exit(1);
  }
  const pwMod = await import(
    resolve(ROOT, "apps/web/node_modules/@playwright/test/index.mjs")
  ).catch(async () => await import("@playwright/test"));
  const chromium = pwMod.chromium;
  const { server, url } = await startStaticServer(LANDING_DIST);
  const browser = await chromium.launch({
    ...(existsSync(CHROME) ? { executablePath: CHROME } : {}),
    headless: true,
    args: ["--no-sandbox"],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 375, height: 812 },
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();
    // The static audit runs on localhost while the production build's optional
    // pricing probe targets the production API origin. Fulfill that read here
    // so a deliberate cross-origin fixture does not create a browser CORS
    // console error and fail an otherwise local visual audit.
    await page.route("**/billing/plans", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ pricing_public: true, plans: [] }),
      });
    });
    const sitemapRes = await fetch(`${url}/sitemap.xml`);
    const sitemapXml = await sitemapRes.text();
    const hasForDev = sitemapXml.includes("/for/dev");
    const routes = hasForDev ? ["/", "/for/dev"] : ["/"];
    const results = [];

    for (const route of routes) {
      const consoleErrors = [];
      const pageErrors = [];
      const onConsole = (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      };
      const onPageError = (err) => pageErrors.push(err.message);
      page.on("console", onConsole);
      page.on("pageerror", onPageError);

      await page.goto(`${url}${route}`, { waitUntil: "networkidle" });
      await page.waitForTimeout(250);

      const metrics = await page.evaluate(() => {
        const nav = performance.getEntriesByType("navigation")[0];
        const paints = performance.getEntriesByType("paint");
        const fcp = paints.find((p) => p.name === "first-contentful-paint")?.startTime ?? 0;
        const h1 = document.querySelector("h1")?.textContent?.trim() || "";
        const title = document.title;
        const desc =
          document.querySelector('meta[name="description"]')?.getAttribute("content") || "";
        const canonical =
          document.querySelector('link[rel="canonical"]')?.getAttribute("href") || "";
        const themeColor =
          document.querySelector('meta[name="theme-color"]')?.getAttribute("content") || "";
        const colorScheme =
          document.querySelector('meta[name="color-scheme"]')?.getAttribute("content") || "";
        const overflow = document.documentElement.scrollWidth > window.innerWidth;
        const imgsWithoutAlt = Array.from(document.querySelectorAll("img")).filter(
          (img) => !img.hasAttribute("alt"),
        ).length;
        return {
          domNodes: document.querySelectorAll("*").length,
          fcpMs: Math.round(fcp),
          loadMs: nav ? Math.round(nav.loadEventEnd) : 0,
          h1,
          title,
          descLen: desc.length,
          canonical,
          themeColor,
          colorScheme,
          overflow,
          imgsWithoutAlt,
        };
      });

      page.off("console", onConsole);
      page.off("pageerror", onPageError);

      const pass =
        !metrics.overflow &&
        metrics.imgsWithoutAlt === 0 &&
        metrics.h1.length > 0 &&
        metrics.title.length > 0 &&
        metrics.descLen > 10 &&
        metrics.canonical.length > 0 &&
        metrics.colorScheme.toLowerCase() === "light" &&
        /^#[fF][0-9a-fA-F]{5}$/.test(metrics.themeColor) &&
        metrics.fcpMs < 2500 &&
        consoleErrors.length === 0 &&
        pageErrors.length === 0;

      results.push({ route, pass, metrics, consoleErrors, pageErrors });
      if (!pass) {
        console.error("Mobile landing audit failed for", route, JSON.stringify(results.at(-1)));
        process.exitCode = 1;
      }
    }

    const robotsRes = await fetch(`${url}/robots.txt`);
    if (!robotsRes.ok || !sitemapRes.ok) {
      console.error("SEO discovery files check failed", {
        robots: robotsRes.status,
        sitemap: sitemapRes.status,
      });
      process.exitCode = 1;
    }

    console.log(
      JSON.stringify({
        audit: "mobile-landing-playwright",
        auditProfile: "mobile-375",
        sitemapHasPersonaRoutes: hasForDev,
        results,
      }),
    );
  } finally {
    await browser.close();
    server.close();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
