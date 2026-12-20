import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { auditPageA11y } from "./a11y-audit";

const VIEWPORTS = [375, 390, 430, 768, 1280] as const;
const ORG_ID = "org_" + "5".repeat(32);
const ROOM_ID = "room_" + "5".repeat(32);
const USER_ID = "usr_" + "5".repeat(32);
const EMP_ID = "emp_" + "5".repeat(32);

const ARTIFACTS_W5_DIR = fileURLToPath(new URL("../../../artifacts/w5", import.meta.url));
const MANIFEST_PATH = resolve(ARTIFACTS_W5_DIR, "manifest.json");

const WORKSPACE = {
  id: ORG_ID,
  name: "Placeholder W5 Org",
  slug: "placeholder-w5-org",
  role: "owner",
  status: "active",
};

const SESSION = {
  orgId: ORG_ID,
  token: "placeholder-w5-session",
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

type W5Manifest = {
  wave: "w5";
  viewports: number[];
  a11y: { serious_or_critical: number };
  screenshots: ScreenshotRecord[];
};

const recordedScreenshots: ScreenshotRecord[] = [];
let maxA11ySeriousOrCritical = 0;

function mergeAndWriteManifest() {
  if (recordedScreenshots.length === 0) return;
  const lockDir = resolve(ARTIFACTS_W5_DIR, ".manifest.lock");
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
    let existing: W5Manifest | null = null;
    if (existsSync(MANIFEST_PATH)) {
      try {
        existing = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as W5Manifest;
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
    const manifest: W5Manifest = {
      wave: "w5",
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

async function verifyAndCapturePage(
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
  ).toBeLessThanOrEqual(width + 1);

  const report = await auditPageA11y(page, `${route} @ ${width}px`);
  maxA11ySeriousOrCritical = Math.max(maxA11ySeriousOrCritical, report.seriousOrCritical.length);

  const pngBuffer = await page.screenshot({
    path: resolve(ARTIFACTS_W5_DIR, filename),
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

test.describe.serial("W5 Integrations & Marketplace across 5 viewports", () => {
  test.beforeAll(() => {
    mkdirSync(ARTIFACTS_W5_DIR, { recursive: true });
  });

  test.afterAll(() => {
    mergeAndWriteManifest();
  });

  for (const width of VIEWPORTS) {
    test(`W5 integrations & marketplace flows at ${width}px`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: "reduce" });

      await page.addInitScript(() => {
        (
          globalThis as { __KUMIRO_ULTRA_FLAGS__?: Record<string, boolean> }
        ).__KUMIRO_ULTRA_FLAGS__ = {
          W5_INTEGRATIONS_ENABLED: true,
          W5_MARKETPLACE_ENABLED: true,
        };
      });

      const chatConnectors: Array<Record<string, unknown>> = [
        {
          id: "chat_seed_01",
          org_id: ORG_ID,
          room_id: ROOM_ID,
          employee_id: EMP_ID,
          channel: "slack",
          external_target_id: "#ops-alerts",
          secret_hint: "****1234",
          wake_policy: "allowlist",
          sender_allowlist: ["u_placeholder_01"],
          status: "active",
          created_by: USER_ID,
          created_at: "2026-12-16T00:00:00.000Z",
          updated_at: "2026-12-16T00:00:00.000Z",
        },
      ];
      const toolConnectors: Array<Record<string, unknown>> = [
        {
          id: "tool_seed_01",
          org_id: ORG_ID,
          room_id: ROOM_ID,
          provider: "github",
          mode: "read_write",
          target_ref: "kumiro-example/platform",
          secret_hint: "****gh01",
          status: "active",
          created_by: USER_ID,
          created_at: "2026-12-16T00:00:00.000Z",
          updated_at: "2026-12-16T00:00:00.000Z",
        },
      ];
      const webhooks: Array<Record<string, unknown>> = [
        {
          id: "wh_seed_01",
          org_id: ORG_ID,
          name: "Room Dispatch Hook",
          target_url: "https://hooks.kumiro.example/v1/dispatch",
          secret_hint: "****wh01",
          events: ["room.message", "task.updated"],
          status: "active",
          created_by: USER_ID,
          created_at: "2026-12-16T00:00:00.000Z",
          updated_at: "2026-12-16T00:00:00.000Z",
        },
      ];
      const listings: Array<Record<string, unknown>> = [
        {
          id: "mkt_seed_01",
          publisher_org_id: ORG_ID,
          publisher_user_id: USER_ID,
          slug: "pr-security-reviewer",
          kind: "agent",
          name: "PR Security Reviewer",
          summary: "Automated diff audit and guardrail checklist.",
          version: "1.0.0",
          moderation_status: "approved",
          price_cents: 0,
          install_count: 24,
          rating_avg: 4.8,
          rating_count: 5,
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
              session_id: "hs_placeholder_w5",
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
                  name: "w5-integrations-room",
                  department_id: null,
                  status: "active",
                  created_at: "2026-12-16T00:00:00.000Z",
                },
              ],
              next_cursor: null,
            },
          });
        }
        if (path.endsWith("/employees")) {
          return route.fulfill({
            json: {
              items: [{ id: EMP_ID, display_name: "Triage Agent", status: "active" }],
              next_cursor: null,
            },
          });
        }

        if (path.endsWith(`/rooms/${ROOM_ID}/chat-connectors`) && method === "GET") {
          return route.fulfill({ json: { ok: true, connectors: chatConnectors } });
        }
        if (path.endsWith(`/rooms/${ROOM_ID}/chat-connectors`) && method === "POST") {
          const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
          const created = {
            id: "chat_e2e_02",
            org_id: ORG_ID,
            room_id: ROOM_ID,
            employee_id: body.employee_id ?? EMP_ID,
            channel: body.channel ?? "discord",
            external_target_id: body.external_target_id ?? "#discord-bridge",
            secret_hint: "****e2e2",
            wake_policy: body.wake_policy ?? "allowlist",
            sender_allowlist: body.sender_allowlist ?? [],
            status: "active",
            created_by: USER_ID,
            created_at: "2026-12-16T00:00:00.000Z",
            updated_at: "2026-12-16T00:00:00.000Z",
          };
          chatConnectors.unshift(created);
          return route.fulfill({ status: 201, json: { ok: true, connector: created } });
        }
        if (path.includes(`/rooms/${ROOM_ID}/chat-connectors/`) && method === "DELETE") {
          const id = path.split("/").pop();
          const idx = chatConnectors.findIndex((c) => c.id === id);
          if (idx >= 0) chatConnectors.splice(idx, 1);
          return route.fulfill({ json: { ok: true } });
        }

        if (path.endsWith(`/rooms/${ROOM_ID}/tool-connectors`) && method === "GET") {
          return route.fulfill({ json: { ok: true, connectors: toolConnectors } });
        }
        if (path.endsWith(`/rooms/${ROOM_ID}/tool-connectors`) && method === "POST") {
          const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
          const created = {
            id: "tool_e2e_figma",
            org_id: ORG_ID,
            room_id: ROOM_ID,
            provider: body.provider ?? "figma",
            mode: body.mode ?? "read_only",
            target_ref: body.target_ref ?? "figma-file-99",
            secret_hint: "****fig9",
            status: "active",
            created_by: USER_ID,
            created_at: "2026-12-16T00:00:00.000Z",
            updated_at: "2026-12-16T00:00:00.000Z",
          };
          toolConnectors.unshift(created);
          return route.fulfill({ status: 201, json: { ok: true, connector: created } });
        }
        if (
          path.includes(`/rooms/${ROOM_ID}/tool-connectors/`) &&
          path.endsWith("/sync") &&
          method === "POST"
        ) {
          return route.fulfill({
            json: {
              ok: true,
              delivery: {
                id: "deliv_e2e_01",
                org_id: ORG_ID,
                connector_id: "tool_e2e_figma",
                direction: "inbound",
                event_type: "manual.sync",
                external_delivery_id: "ext_e2e_01",
                status: "synced",
                created_at: "2026-12-16T00:00:00.000Z",
              },
            },
          });
        }

        if (path.endsWith("/marketplace/listings") && method === "GET") {
          return route.fulfill({ json: { ok: true, listings } });
        }
        if (path.endsWith("/marketplace/listings") && method === "POST") {
          const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
          const created = {
            id: "mkt_e2e_02",
            publisher_org_id: ORG_ID,
            publisher_user_id: USER_ID,
            slug: body.slug ?? "e2e-pack",
            kind: body.kind ?? "pack",
            name: body.name ?? "E2E Triage Pack",
            summary: body.summary ?? "Routes triage items cleanly.",
            version: body.version ?? "1.0.0",
            moderation_status: "pending",
            price_cents: 0,
            install_count: 0,
            rating_avg: 0,
            rating_count: 0,
            created_at: "2026-12-16T00:00:00.000Z",
            updated_at: "2026-12-16T00:00:00.000Z",
          };
          listings.unshift(created);
          return route.fulfill({ status: 201, json: { ok: true, listing: created } });
        }
        if (path.endsWith("/marketplace/listings/mkt_e2e_02/moderate") && method === "POST") {
          const target = listings.find((l) => l.id === "mkt_e2e_02")!;
          target.moderation_status = "approved";
          return route.fulfill({ json: { ok: true, listing: target } });
        }
        if (path.endsWith("/marketplace/listings/mkt_e2e_02/install") && method === "POST") {
          const target = listings.find((l) => l.id === "mkt_e2e_02")!;
          target.install_count = Number(target.install_count) + 1;
          return route.fulfill({
            json: {
              ok: true,
              install: {
                id: "inst_e2e_02",
                listing_id: "mkt_e2e_02",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                installed_by: USER_ID,
                charged_cents: 0,
                status: "active",
                installed_at: "2026-12-16T00:00:00.000Z",
              },
              listing: target,
            },
          });
        }
        if (path.endsWith("/marketplace/listings/mkt_e2e_02/reviews") && method === "POST") {
          const target = listings.find((l) => l.id === "mkt_e2e_02")!;
          target.rating_avg = 5;
          target.rating_count = 1;
          return route.fulfill({
            json: {
              ok: true,
              review: {
                id: "rev_e2e_01",
                listing_id: "mkt_e2e_02",
                reviewer_org_id: ORG_ID,
                reviewer_user_id: USER_ID,
                rating: 5,
                comment: "Verified E2E review",
                created_at: "2026-12-16T00:00:00.000Z",
                updated_at: "2026-12-16T00:00:00.000Z",
              },
              listing: target,
            },
          });
        }

        return route.fulfill({ json: { ok: true, items: [], next_cursor: null } });
      });

      await page.route("**/v1/webhooks*", async (route) => {
        const method = route.request().method();
        if (method === "GET") {
          return route.fulfill({ json: { ok: true, webhooks } });
        }
        if (method === "POST") {
          const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
          const created = {
            id: "wh_e2e_02",
            org_id: ORG_ID,
            name: body.name ?? "E2E Hook",
            target_url: body.target_url ?? "https://hooks.kumiro.example/e2e",
            secret_hint: "****e2ew",
            events: body.events ?? ["room.message"],
            status: "active",
            created_by: USER_ID,
            created_at: "2026-12-16T00:00:00.000Z",
            updated_at: "2026-12-16T00:00:00.000Z",
          };
          webhooks.unshift(created);
          return route.fulfill({ status: 201, json: { ok: true, webhook: created } });
        }
        return route.fulfill({ json: { ok: true } });
      });

      await page.goto("/app/login");
      await page.evaluate((session) => {
        sessionStorage.setItem("kumiro.session.v1", JSON.stringify(session));
        localStorage.setItem("kumiro_locale", "en");
      }, SESSION);

      // 1. Integrations page: Chat Connectors, Tool Connectors (Figma read_only), Public API & Webhooks
      await page.goto("/app/integrations");
      await expect(page.getByTestId("chat-connector-card-chat_seed_01")).toBeVisible();

      await verifyAndCapturePage(
        page,
        info,
        width,
        `w5-integrations-${width}.png`,
        "/app/integrations",
      );

      // Create & delete chat connector
      await page.fill("#w5-chat-target", "#discord-bridge");
      await page.fill("#w5-chat-secret", "placeholder-chat-sig-secret");
      await page.getByTestId("submit-chat-connector").click();
      await expect(page.getByTestId("chat-connector-card-chat_e2e_02")).toBeVisible();
      await page.getByTestId("delete-chat-connector-chat_e2e_02").click();
      await expect(page.getByTestId("chat-connector-card-chat_e2e_02")).toHaveCount(0);

      // Switch to Tool Connectors & verify Figma strict read_only
      await page.getByTestId("w5-tab-tools").click();
      await page.selectOption("#w5-tool-provider", "figma");
      await expect(page.getByTestId("figma-readonly-notice")).toBeVisible();
      await expect(page.locator("#w5-tool-mode")).toBeDisabled();
      await expect(page.locator("#w5-tool-mode")).toHaveValue("read_only");
      await page.fill("#w5-tool-target", "figma-file-99");
      await page.getByTestId("submit-tool-connector").click();
      await expect(page.getByTestId("tool-connector-card-tool_e2e_figma")).toBeVisible();
      await page.getByTestId("sync-tool-connector-tool_e2e_figma").click();
      await expect(page.getByText("synced", { exact: true })).toBeVisible();

      // Switch to Public API & SDKs
      await page.getByTestId("w5-tab-api").click();
      await expect(page.getByTestId("w5-openapi-url")).toContainText("/v1/openapi.json");
      await page.fill("#w5-wh-name", "E2E Hook");
      await page.fill("#w5-wh-url", "https://hooks.kumiro.example/e2e");
      await page.getByTestId("submit-public-webhook").click();
      await expect(page.getByTestId("public-webhook-card-wh_e2e_02")).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
        `horizontal overflow on /app/integrations API tab at ${width}px`,
      ).toBeLessThanOrEqual(width + 1);

      // 2. Marketplace page: $0 Free badge, submit, moderate, install, review
      await page.goto("/app/marketplace");
      await expect(page.getByTestId("marketplace-card-mkt_seed_01")).toBeVisible();
      await expect(page.getByText("$0 Free").first()).toBeVisible();

      await verifyAndCapturePage(
        page,
        info,
        width,
        `w5-marketplace-${width}.png`,
        "/app/marketplace",
      );

      await page.getByTestId("open-submit-listing").click();
      await page.fill("#w5-mkt-name", "E2E Triage Pack");
      await page.fill("#w5-mkt-slug", "e2e-triage-pack");
      await page.fill("#w5-mkt-summary", "Routes triage items cleanly.");
      await page.getByTestId("submit-marketplace-listing").click();
      await expect(page.getByTestId("marketplace-card-mkt_e2e_02")).toBeVisible();

      await page.getByTestId("approve-listing-mkt_e2e_02").click();
      await expect(page.getByTestId("install-listing-mkt_e2e_02")).toBeVisible();
      await page.getByTestId("install-listing-mkt_e2e_02").click();
      await expect(page.getByTestId("install-listing-mkt_e2e_02")).toContainText("Installed");

      await page.getByTestId("open-review-mkt_e2e_02").click();
      await page.fill("#w5-rev-comment-mkt_e2e_02", "Verified E2E review");
      await page.getByTestId("submit-review-mkt_e2e_02").click();
      await expect(page.getByTestId("marketplace-card-mkt_e2e_02")).toContainText("5.0 (1)");
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
        `horizontal overflow on /app/marketplace after review at ${width}px`,
      ).toBeLessThanOrEqual(width + 1);
    });
  }
});
