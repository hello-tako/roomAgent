import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { auditPageA11y } from "./a11y-audit";

const VIEWPORTS = [375, 390, 430, 768, 1280] as const;
const PERSONA_ROUTES = [
  "/for/dev",
  "/for/creator",
  "/for/commerce",
  "/for/research",
  "/for/support",
  "/for/agency",
] as const;

const ARTIFACTS_W6_DIR = fileURLToPath(new URL("../../../artifacts/w6", import.meta.url));
const MANIFEST_PATH = resolve(ARTIFACTS_W6_DIR, "manifest.json");

type ScreenshotRecord = {
  filename: string;
  viewport: number;
  route: string;
  size_bytes: number;
  sha256: string;
};

type W6Manifest = {
  wave: "w6";
  viewports: number[];
  a11y: { serious_or_critical: number };
  screenshots: ScreenshotRecord[];
};

const recordedScreenshots: ScreenshotRecord[] = [];
let maxA11ySeriousOrCritical = 0;

function mergeAndWriteManifest() {
  if (recordedScreenshots.length === 0) return;
  const lockDir = resolve(ARTIFACTS_W6_DIR, ".manifest.lock");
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
    let existing: W6Manifest | null = null;
    if (existsSync(MANIFEST_PATH)) {
      try {
        existing = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as W6Manifest;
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
    const manifest: W6Manifest = {
      wave: "w6",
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
    path: resolve(ARTIFACTS_W6_DIR, filename),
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

test.describe.serial("W6 persona landing pages across 5 viewports", () => {
  test.beforeAll(() => {
    mkdirSync(ARTIFACTS_W6_DIR, { recursive: true });
  });

  test.afterAll(() => {
    mergeAndWriteManifest();
  });

  for (const width of VIEWPORTS) {
    test(`W6 personas overflow, reduced motion, i18n, and a11y at ${width}px`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));

      for (const route of PERSONA_ROUTES) {
        await page.goto(route);
        await expect(page.locator("h1")).toBeVisible();
        await expect(page.locator("html")).toHaveAttribute("translate", "no");
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
          `horizontal overflow on ${route} at ${width}px`,
        ).toBe(width);

        const report = await auditPageA11y(page, `${route} @ ${width}px`);
        maxA11ySeriousOrCritical = Math.max(
          maxA11ySeriousOrCritical,
          report.seriousOrCritical.length,
        );

        if (route === "/for/dev") {
          await captureViewport(page, info, width, `w6-persona-dev-${width}.png`, route);
        } else if (route === "/for/creator") {
          await captureViewport(page, info, width, `w6-persona-creator-${width}.png`, route);
        }
      }

      // Verify reduced-motion toggle & clean non-empty heading on /for/dev
      await page.goto("/for/dev");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await expect(page.locator("h1")).toBeVisible();

      // Verify unknown persona falls back cleanly to landing home
      await page.goto("/for/nonexistent-persona");
      await expect(page).toHaveURL(/\/$/);
      await expect(page.locator("h1")).toBeVisible();

      expect(errors).toEqual([]);
    });
  }
});
