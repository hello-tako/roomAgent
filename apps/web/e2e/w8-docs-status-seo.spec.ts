import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { auditPageA11y } from "./a11y-audit";

const VIEWPORTS = [375, 390, 430, 768, 1280] as const;
const W8_ROUTES = ["/docs", "/changelog", "/status"] as const;

const ARTIFACTS_W8_DIR = fileURLToPath(new URL("../../../artifacts/w8", import.meta.url));
const MANIFEST_PATH = resolve(ARTIFACTS_W8_DIR, "manifest.json");

type ScreenshotRecord = {
  filename: string;
  viewport: number;
  route: string;
  size_bytes: number;
  sha256: string;
};

type W8Manifest = {
  wave: "w8";
  viewports: number[];
  a11y: { serious_or_critical: number };
  screenshots: ScreenshotRecord[];
};

const recordedScreenshots: ScreenshotRecord[] = [];
let maxA11ySeriousOrCritical = 0;

function mergeAndWriteManifest() {
  if (recordedScreenshots.length === 0) return;
  const lockDir = resolve(ARTIFACTS_W8_DIR, ".manifest.lock");
  let locked = false;
  for (let i = 0; i < 100; i += 1) {
    try {
      mkdirSync(lockDir);
      locked = true;
      break;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    let existing: W8Manifest | null = null;
    if (existsSync(MANIFEST_PATH)) {
      try {
        existing = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as W8Manifest;
      } catch {
        existing = null;
      }
    }
    const byFilename = new Map<string, ScreenshotRecord>();
    for (const item of existing?.screenshots ?? []) {
      byFilename.set(item.filename, item);
    }
    for (const item of recordedScreenshots) {
      byFilename.set(item.filename, item);
    }
    const viewportOrder = new Map<number, number>(VIEWPORTS.map((v, idx) => [v, idx]));
    const sorted = Array.from(byFilename.values()).sort(
      (a, b) =>
        (viewportOrder.get(a.viewport) ?? 999) - (viewportOrder.get(b.viewport) ?? 999) ||
        a.filename.localeCompare(b.filename),
    );
    const previousViolations = existing?.a11y?.serious_or_critical ?? 0;
    const manifest: W8Manifest = {
      wave: "w8",
      viewports: [...VIEWPORTS],
      a11y: { serious_or_critical: Math.max(previousViolations, maxA11ySeriousOrCritical) },
      screenshots: sorted,
    };
    const json = JSON.stringify(manifest, null, 2).replace(
      /"viewports": \[\s*([\s\S]*?)\s*\]/,
      `"viewports": [${VIEWPORTS.join(", ")}]`,
    );
    mkdirSync(dirname(MANIFEST_PATH), { recursive: true });
    writeFileSync(MANIFEST_PATH, json + "\n", "utf8");
  } finally {
    if (locked) rmSync(lockDir, { recursive: true, force: true });
  }
}

async function captureViewport(
  page: Page,
  info: TestInfo,
  width: number,
  filename: string,
  route: string,
): Promise<void> {
  const pngBuffer = await page.screenshot({
    path: resolve(ARTIFACTS_W8_DIR, filename),
    fullPage: false,
  });
  const testOutPath = info.outputPath(filename);
  mkdirSync(dirname(testOutPath), { recursive: true });
  writeFileSync(testOutPath, pngBuffer);
  recordedScreenshots.push({
    filename,
    viewport: width,
    route,
    size_bytes: pngBuffer.byteLength,
    sha256: createHash("sha256").update(pngBuffer).digest("hex"),
  });
}

test.describe.serial("W8 Docs Hub, Changelog, Status, and SEO across 5 viewports", () => {
  test.beforeAll(() => {
    mkdirSync(ARTIFACTS_W8_DIR, { recursive: true });
  });

  test.afterAll(() => {
    mergeAndWriteManifest();
  });

  for (const width of VIEWPORTS) {
    test(`W8 docs, changelog, status overflow, SEO, and a11y at ${width}px`, async ({
      page,
    }, info) => {
      await page.addInitScript(() => {
        (
          globalThis as { __KUMIRO_ULTRA_FLAGS__?: Record<string, boolean> }
        ).__KUMIRO_ULTRA_FLAGS__ = {
          W8_DOCS_V2_ENABLED: true,
          W8_PUBLIC_STATUS_ENABLED: true,
        };
      });
      await page.route("**/v1/status/public", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            overall_status: "operational",
            components: [
              {
                slug: "api-gateway",
                name_en: "API Gateway",
                name_vi: "Cổng API",
                name_ja: "API ゲートウェイ",
                status: "operational",
              },
              {
                slug: "mcp-ws-mesh",
                name_en: "MCP & WebSocket Mesh",
                name_vi: "Lưới MCP & WebSocket",
                name_ja: "MCP・WebSocket メッシュ",
                status: "operational",
              },
              {
                slug: "durable-rooms",
                name_en: "Room & Task Durable Objects",
                name_vi: "Durable Objects Phòng & Tác vụ",
                name_ja: "ルーム・タスク Durable Objects",
                status: "operational",
              },
              {
                slug: "push-bridges",
                name_en: "Push Queue & Bridges",
                name_vi: "Hàng đợi Push & Cầu nối",
                name_ja: "プッシュキュー・ブリッジ",
                status: "operational",
              },
            ],
            active_incidents: [],
            recent_incidents: [],
            last_health_check_at: "2026-12-16T00:00:00.000Z",
          }),
        });
      });
      await page.route("**/v1/changelog/public**", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ entries: [] }),
        });
      });
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: "reduce" });

      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (error) => pageErrors.push(error.message));

      for (const route of W8_ROUTES) {
        await page.goto(route);
        await expect(page.locator("h1")).toBeVisible();
        await expect(page.locator("html")).toHaveAttribute("translate", "no");

        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
          `horizontal overflow on ${route} at ${width}px`,
        ).toBe(width);

        const canonical = await page.locator('link[rel="canonical"]').getAttribute("href");
        expect(canonical).toContain(route);

        const ogImg = await page.locator('meta[property="og:image"]').getAttribute("content");
        expect(ogImg).toMatch(/\/og\/og-[a-z]+\.svg$/);

        const report = await auditPageA11y(page, `${route} @ ${width}px`);
        maxA11ySeriousOrCritical = Math.max(
          maxA11ySeriousOrCritical,
          report.seriousOrCritical.length,
        );

        const slug = route.replace("/", "");
        await captureViewport(page, info, width, `w8-${slug}-${width}.png`, route);
      }

      // Interactive check on /docs: filter and JSON-LD
      await page.goto("/docs");
      const ldJson = await page.locator('script[type="application/ld+json"]').textContent();
      expect(ldJson).toContain("SoftwareApplication");
      expect(ldJson).toContain("TechArticle");
      expect(ldJson).toContain("FAQPage");
      expect(ldJson).not.toContain("aggregateRating");

      const searchInput = page.getByTestId("w8-docs-search");
      await expect(searchInput).toBeVisible();
      await searchInput.fill("webhook");
      await expect(page.locator("text=HMAC-SHA256").first()).toBeVisible();
      await searchInput.fill("");

      // Interactive check on /changelog: category filter
      await page.goto("/changelog");
      await page.getByTestId("changelog-filter-feature").click();
      await expect(page.locator("h1")).toBeVisible();

      // Offline fallback check on /status: 4 core components and no fake SLA
      await page.goto("/status");
      await expect(page.getByTestId("status-component-api-gateway")).toBeVisible();
      const bodyText = await page.locator("main").textContent();
      expect(bodyText).not.toMatch(/99\.99/);

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    });
  }
});
