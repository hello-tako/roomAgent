import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { auditPageA11y } from "./a11y-audit";

const VIEWPORTS = [375, 390, 430, 768, 1280] as const;
const ORG_ID = "org_" + "6".repeat(32);
const ROOM_ID = "room_" + "6".repeat(32);
const USER_ID = "usr_" + "6".repeat(32);

const ARTIFACTS_W6_DIR = fileURLToPath(new URL("../../../artifacts/w6", import.meta.url));
const MANIFEST_PATH = resolve(ARTIFACTS_W6_DIR, "manifest.json");

const WORKSPACE = {
  id: ORG_ID,
  name: "Placeholder W6 Org",
  slug: "placeholder-w6-org",
  role: "owner",
  status: "active",
};

const SESSION = {
  orgId: ORG_ID,
  token: "placeholder-w6-session",
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  user: {
    id: USER_ID,
    display_name: "Placeholder Lead",
    email: "placeholder-lead@kumiro.example",
    provider: "github",
  },
  workspaces: [WORKSPACE],
};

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

async function verifyAndCaptureConsole(
  page: Page,
  info: TestInfo,
  width: number,
  filename: string,
  route: string,
): Promise<void> {
  await expect(page.locator("h1")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("translate", "no");
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
    `horizontal overflow on ${route} at ${width}px`,
  ).toBe(width);

  const report = await auditPageA11y(page, `${route} @ ${width}px`);
  maxA11ySeriousOrCritical = Math.max(maxA11ySeriousOrCritical, report.seriousOrCritical.length);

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

test.describe.serial("W6 console UX, command palette, and PWA across 5 viewports", () => {
  test.beforeAll(() => {
    mkdirSync(ARTIFACTS_W6_DIR, { recursive: true });
  });

  test.afterAll(() => {
    mergeAndWriteManifest();
  });

  for (const width of VIEWPORTS) {
    test(`W6 hub, onboarding-v2, design-system, Cmd+K, and PWA manifest at ${width}px`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: "reduce" });

      await page.route("**/orgs/**", async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith("/me")) {
          return route.fulfill({
            json: {
              user_id: USER_ID,
              display_name: "Placeholder Lead",
              session_id: "hs_placeholder_w6",
              expires_at: SESSION.expiresAt,
              organization: WORKSPACE,
              owner: true,
              permissions: ["organization.policy.manage"],
            },
          });
        }
        if (path.endsWith("/rooms")) {
          return route.fulfill({
            json: {
              items: [
                {
                  id: ROOM_ID,
                  name: "w6-control-room",
                  department_id: null,
                  status: "active",
                  created_at: "2026-12-16T00:00:00.000Z",
                },
              ],
              next_cursor: null,
            },
          });
        }
        return route.fulfill({ json: { items: [], next_cursor: null } });
      });

      // Verify PWA webmanifest is served and targets /app/hub
      const manifestResp = await page.request.get("/manifest.webmanifest");
      expect(manifestResp.status()).toBe(200);
      const webManifest = (await manifestResp.json()) as {
        name?: string;
        start_url?: string;
        icons?: unknown[];
      };
      expect(typeof webManifest.name).toBe("string");
      expect(webManifest.start_url).toBe("/app/hub");
      expect(Array.isArray(webManifest.icons) && webManifest.icons.length > 0).toBe(true);

      await page.goto("/app/login");
      await page.evaluate((session) => {
        sessionStorage.setItem("kumiro.session.v1", JSON.stringify(session));
        localStorage.setItem("kumiro_locale", "en");
      }, SESSION);

      // 1. Hub + Cmd+K command palette
      await page.goto("/app/hub");
      await verifyAndCaptureConsole(page, info, width, `w6-hub-${width}.png`, "/app/hub");

      const modifier = process.platform === "darwin" ? "Meta" : "Control";
      await page.keyboard.press(`${modifier}+k`);
      const palette = page.getByRole("dialog");
      await expect(palette).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(palette).toHaveCount(0);

      // 2. Onboarding v2 interactive step check
      await page.goto("/app/onboarding-v2");
      await verifyAndCaptureConsole(
        page,
        info,
        width,
        `w6-onboarding-v2-${width}.png`,
        "/app/onboarding-v2",
      );
      if (width === 1280) {
        await page.getByRole("button", { name: /Continue to Starter Pack/i }).click();
        await expect(page.getByRole("heading", { name: /2\./ })).toBeVisible();
      }

      // 3. Design System interactive reduced-motion check
      await page.goto("/app/design-system");
      await verifyAndCaptureConsole(
        page,
        info,
        width,
        `w6-design-system-${width}.png`,
        "/app/design-system",
      );
      if (width === 1280) {
        const motionBtn = page.getByRole("button", { name: /reduced motion/i });
        await motionBtn.click();
        await expect(page.getByText("reduced-motion", { exact: true })).toBeVisible();
      }
    });
  }
});

test.describe("W6 Service Worker registration and API exclusion", () => {
  test.use({ serviceWorkers: "allow" });

  test("registers /sw.js, caches static assets only, and excludes /orgs/ responses", async ({
    page,
  }) => {
    await page.route("**/orgs/**", async (route) =>
      route.fulfill({ json: { items: [], next_cursor: null } }),
    );
    await page.goto("/app/login");
    const result = await page.evaluate(async () => {
      if (!("serviceWorker" in navigator)) {
        return { supported: false, cachedUrls: [] as string[] };
      }
      const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      await navigator.serviceWorker.ready;
      await fetch("/orgs/org_placeholder_sw/rooms");
      await fetch("/manifest.webmanifest");
      const cacheNames = await caches.keys();
      const cachedUrls: string[] = [];
      for (const name of cacheNames) {
        const cache = await caches.open(name);
        const keys = await cache.keys();
        for (const req of keys) cachedUrls.push(new URL(req.url).pathname);
      }
      return {
        supported: true,
        active: Boolean(reg.active || reg.installing || reg.waiting),
        cachedUrls,
      };
    });
    expect(result.supported).toBe(true);
    expect(result.cachedUrls).toContain("/manifest.webmanifest");
    expect(result.cachedUrls.some((p) => p.startsWith("/orgs/"))).toBe(false);
  });
});
