import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { auditPageA11y } from "./a11y-audit";

const VIEWPORTS = [375, 390, 430, 768, 1280] as const;
const ORG_ID = "org_" + "4".repeat(32);
const ROOM_ID = "room_" + "4".repeat(32);
const USER_ID = "usr_" + "4".repeat(32);

const ARTIFACTS_W4_DIR = fileURLToPath(new URL("../../../artifacts/w4", import.meta.url));
const MANIFEST_PATH = resolve(ARTIFACTS_W4_DIR, "manifest.json");

const WORKSPACE = {
  id: ORG_ID,
  name: "Placeholder W4 Org",
  slug: "placeholder-w4-org",
  role: "owner",
  status: "active",
};

const SESSION = {
  orgId: ORG_ID,
  token: "placeholder-w4-session",
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  user: {
    id: USER_ID,
    display_name: "Placeholder Lead",
    email: "placeholder-lead@kumiro.example",
    provider: "github",
  },
  workspaces: [WORKSPACE],
};

const PACKS_DIR = fileURLToPath(new URL("../../../packs", import.meta.url));
const BUILTIN_PACKS = readdirSync(PACKS_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(resolve(PACKS_DIR, entry.name, "pack.json")))
  .map(
    (entry) =>
      JSON.parse(readFileSync(resolve(PACKS_DIR, entry.name, "pack.json"), "utf8")) as {
        id: string;
      } & Record<string, unknown>,
  )
  .sort((a, b) => a.id.localeCompare(b.id));

const EIGHT_PACKS = BUILTIN_PACKS.map((p) => ({
  ...p,
  enabled: true,
  source: "builtin" as const,
}));

type ScreenshotRecord = {
  filename: string;
  viewport: number;
  route: string;
  size_bytes: number;
  sha256: string;
};

type W4Manifest = {
  wave: "w4";
  viewports: number[];
  a11y: { serious_or_critical: number };
  screenshots: ScreenshotRecord[];
};

const recordedScreenshots: ScreenshotRecord[] = [];
let maxA11ySeriousOrCritical = 0;

function mergeAndWriteManifest() {
  if (recordedScreenshots.length === 0) return;
  const lockDir = resolve(ARTIFACTS_W4_DIR, ".manifest.lock");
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
    let existing: W4Manifest | null = null;
    if (existsSync(MANIFEST_PATH)) {
      try {
        existing = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as W4Manifest;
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
    const manifest: W4Manifest = {
      wave: "w4",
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

async function verifyAndCaptureGallery(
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
    path: resolve(ARTIFACTS_W4_DIR, filename),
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

test.describe.serial("W4 Packs Gallery & Operations across 5 viewports", () => {
  test.beforeAll(() => {
    mkdirSync(ARTIFACTS_W4_DIR, { recursive: true });
  });

  test.afterAll(() => {
    mergeAndWriteManifest();
  });

  for (const width of VIEWPORTS) {
    test(`W4 packs gallery, filter, install, step run & Commerce approval at ${width}px`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: "reduce" });

      const installations: Array<Record<string, unknown>> = [];
      const stepRuns: Array<Record<string, unknown>> = [];
      const products = [
        {
          id: "prod_e2e_01",
          org_id: ORG_ID,
          room_id: ROOM_ID,
          sku: "SKU-404",
          title: "Matcha Ceremonial Tin",
          locale: "en",
          description: "First harvest Uji matcha",
          price_cents: 3800,
          currency: "USD",
          publish_channel: "shopify",
          publish_status: "pending_approval",
          created_at: "2026-12-16T00:00:00.000Z",
          updated_at: "2026-12-16T00:00:00.000Z",
        },
      ];

      await page.route("**/orgs/**", async (route) => {
        const url = new URL(route.request().url());
        const path = url.pathname;
        const method = route.request().method();

        if (path.endsWith("/me")) {
          return route.fulfill({
            json: {
              user_id: USER_ID,
              display_name: "Placeholder Lead",
              session_id: "hs_placeholder_w4",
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
                  name: "w4-gallery-room",
                  department_id: null,
                  status: "active",
                  created_at: "2026-12-16T00:00:00.000Z",
                },
              ],
              next_cursor: null,
            },
          });
        }
        if (path.endsWith("/packs") && !path.includes("/rooms/")) {
          return route.fulfill({ json: { ok: true, packs: EIGHT_PACKS } });
        }
        if (path.endsWith("/packs/commerce/install") && method === "POST") {
          const commerce = EIGHT_PACKS.find((p) => p.id === "commerce")!;
          const inst = {
            id: "inst_e2e_commerce",
            org_id: ORG_ID,
            room_id: ROOM_ID,
            pack_id: "commerce",
            pack_version: "1.0.0",
            pack_source: "builtin",
            manifest: commerce,
            installed_by: USER_ID,
            status: "active",
            installed_at: "2026-12-16T00:00:00.000Z",
            updated_at: "2026-12-16T00:00:00.000Z",
          };
          installations.splice(0, installations.length, inst);
          return route.fulfill({
            json: {
              ok: true,
              installation: inst,
              room: { id: ROOM_ID, name: "w4-gallery-room" },
            },
          });
        }
        if (path.endsWith(`/rooms/${ROOM_ID}/packs`) && method === "GET") {
          return route.fulfill({
            json: { ok: true, installations, step_runs: stepRuns },
          });
        }
        if (
          path.includes(`/rooms/${ROOM_ID}/packs/inst_e2e_commerce/steps/publish_product/run`) &&
          method === "POST"
        ) {
          const run = {
            id: "run_e2e_01",
            org_id: ORG_ID,
            room_id: ROOM_ID,
            installation_id: "inst_e2e_commerce",
            step_id: "publish_product",
            agent_id: "agent_merchandiser",
            status: "pending_approval",
            created_at: "2026-12-16T00:00:00.000Z",
            completed_at: null,
          };
          stepRuns.unshift(run);
          return route.fulfill({ json: { ok: true, step_run: run } });
        }
        if (
          path.includes(`/rooms/${ROOM_ID}/packs/steps/run_e2e_01/approve`) &&
          method === "POST"
        ) {
          const run = stepRuns.find((r) => r.id === "run_e2e_01");
          if (run) {
            run.status = "completed";
            run.completed_at = "2026-12-16T00:01:00.000Z";
          }
          return route.fulfill({ json: { ok: true, step_run: run } });
        }
        if (path.includes("/pack-ops/commerce/products") && method === "GET") {
          return route.fulfill({ json: { ok: true, products } });
        }
        if (path.includes("/pack-ops/commerce/products/prod_e2e_01/approve") && method === "POST") {
          products[0]!.publish_status = "approved";
          return route.fulfill({ json: { ok: true, product: products[0] } });
        }
        return route.fulfill({ json: { ok: true, items: [], next_cursor: null } });
      });

      await page.goto("/app/login");
      await page.evaluate((session) => {
        sessionStorage.setItem("kumiro.session.v1", JSON.stringify(session));
        localStorage.setItem("kumiro_locale", "en");
      }, SESSION);

      await page.goto("/app/packs");
      await expect(page.getByTestId("pack-card-dev")).toBeVisible();
      await expect(page.getByTestId("pack-card-localization")).toBeVisible();

      await verifyAndCaptureGallery(
        page,
        info,
        width,
        `w4-packs-gallery-${width}.png`,
        "/app/packs",
      );

      // Category filter check
      await page.getByRole("button", { name: "Commerce", exact: true }).click();
      await expect(page.getByTestId("pack-card-commerce")).toBeVisible();
      await expect(page.getByTestId("pack-card-dev")).toHaveCount(0);
      await page.getByRole("button", { name: "All Packs", exact: true }).click();
      await expect(page.getByTestId("pack-card-dev")).toBeVisible();

      // 1-click install into room
      await page.getByTestId("install-pack-commerce").click();
      await expect(page.getByTestId("installation-commerce")).toBeVisible();
      await expect(page.getByText(/Mandatory Human Approval Gate/i).first()).toBeVisible();

      // Run sample gated step & approve
      await page.getByTestId("run-step-commerce-publish_product").click();
      await expect(page.getByTestId("approve-run-run_e2e_01")).toBeVisible();
      await page.getByTestId("approve-run-run_e2e_01").click();
      await expect(page.getByText("completed", { exact: true })).toBeVisible();

      // Ensure zero overflow in workspace view as well
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
        `horizontal overflow in workspace view at ${width}px`,
      ).toBe(width);
    });
  }
});
