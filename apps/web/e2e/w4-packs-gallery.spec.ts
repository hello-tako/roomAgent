import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const EIGHT_PACKS = [
  {
    id: "dev",
    version: "1.0.0",
    title: "Software Engineering Pack",
    category: "dev",
    description: "GitHub PR workflow, file lease board, CI gate and diff preview.",
    enabled: true,
    source: "builtin",
    suggested_roles: ["architect", "implementer", "reviewer"],
    tools: ["file_lease", "github_pr"],
    approval_gates: ["merge_pr"],
    workflow_steps: [
      { id: "plan-dag", title: "Decompose spec into DAG", role: "architect" },
      { id: "merge-gate", title: "Approve PR merge", role: "reviewer", requires_approval: true },
    ],
  },
  {
    id: "creator",
    version: "1.0.0",
    title: "Creator Studio Pack",
    category: "creator",
    description: "Storyboard scenes, license-tracked asset library, SRT export.",
    enabled: true,
    source: "builtin",
    suggested_roles: ["writer", "fact_checker"],
    tools: ["storyboard_editor", "srt_export"],
    approval_gates: ["publish_episode"],
    workflow_steps: [{ id: "draft-scenes", title: "Draft storyboard scenes", role: "writer" }],
  },
  {
    id: "commerce",
    version: "1.0.0",
    title: "Commerce Catalog Pack",
    category: "commerce",
    description: "CSV catalog import/export, multilingual copy, mandatory publish gate.",
    enabled: true,
    source: "builtin",
    suggested_roles: ["merchandiser", "compliance_reviewer"],
    tools: ["csv_import", "catalog_publish"],
    approval_gates: ["publish_catalog"],
    workflow_steps: [
      { id: "draft-copy", title: "Draft localized product copy", role: "merchandiser" },
      {
        id: "commerce-publish-gate",
        title: "Publish approved catalog",
        role: "compliance_reviewer",
        requires_approval: true,
        approval_gate: "publish_catalog",
      },
    ],
  },
  {
    id: "research",
    version: "1.0.0",
    title: "Research Lab Pack",
    category: "research",
    description: "URL-required citations, claim verification, TOC report builder.",
    enabled: true,
    source: "builtin",
    suggested_roles: ["researcher", "verifier"],
    tools: ["citation_check", "toc_report"],
    approval_gates: ["publish_report"],
    workflow_steps: [{ id: "collect-sources", title: "Verify source URLs", role: "verifier" }],
  },
  {
    id: "support",
    version: "1.0.0",
    title: "Support Omnichannel Pack",
    category: "support",
    description: "Omnichannel SLA inbox with agent draft replies and human sign-off.",
    enabled: true,
    source: "builtin",
    suggested_roles: ["triage_agent", "support_lead"],
    tools: ["omnichannel_inbox", "sla_timer"],
    approval_gates: ["send_customer_reply"],
    workflow_steps: [{ id: "draft-reply", title: "Draft customer reply", role: "triage_agent" }],
  },
  {
    id: "agency",
    version: "1.0.0",
    title: "Agency Multi-Client Pack",
    category: "agency",
    description: "Isolated client rooms, content calendar, shareable status links.",
    enabled: true,
    source: "builtin",
    suggested_roles: ["account_lead", "producer"],
    tools: ["client_room", "content_calendar"],
    approval_gates: ["share_client_report"],
    workflow_steps: [{ id: "client-sync", title: "Prepare client calendar", role: "account_lead" }],
  },
  {
    id: "education",
    version: "1.0.0",
    title: "Education Rubric Pack",
    category: "education",
    description: "Rubric-based draft grading with mandatory instructor release gate.",
    enabled: true,
    source: "builtin",
    suggested_roles: ["teaching_assistant", "instructor"],
    tools: ["rubric_builder", "grade_review"],
    approval_gates: ["release_grades"],
    workflow_steps: [
      { id: "draft-grade", title: "Draft rubric feedback", role: "teaching_assistant" },
    ],
  },
  {
    id: "localization",
    version: "1.0.0",
    title: "Localization Niche Pack",
    category: "localization",
    description: "Declarative file-based niche pack for trilingual QA and glossary checks.",
    enabled: true,
    source: "builtin",
    suggested_roles: ["translator", "locale_qa"],
    tools: ["glossary_check"],
    approval_gates: ["release_locale"],
    workflow_steps: [{ id: "glossary-qa", title: "Verify terminology parity", role: "locale_qa" }],
  },
];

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
          path.includes(
            `/rooms/${ROOM_ID}/packs/inst_e2e_commerce/steps/commerce-publish-gate/run`,
          ) &&
          method === "POST"
        ) {
          const run = {
            id: "run_e2e_01",
            org_id: ORG_ID,
            room_id: ROOM_ID,
            installation_id: "inst_e2e_commerce",
            step_id: "commerce-publish-gate",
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
      await page.getByTestId("run-step-commerce-commerce-publish-gate").click();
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
