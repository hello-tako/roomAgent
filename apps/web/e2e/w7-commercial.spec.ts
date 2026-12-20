import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { auditPageA11y } from "./a11y-audit";

const VIEWPORTS = [375, 390, 430, 768, 1280] as const;
const ORG_ID = "org_" + "7".repeat(32);
const ROOM_ID = "room_" + "7".repeat(32);
const USER_ID = "usr_" + "7".repeat(32);

const ARTIFACTS_W7_DIR = fileURLToPath(new URL("../../../artifacts/w7", import.meta.url));
const MANIFEST_PATH = resolve(ARTIFACTS_W7_DIR, "manifest.json");

const WORKSPACE = {
  id: ORG_ID,
  name: "Placeholder W7 Org",
  slug: "placeholder-w7-org",
  role: "owner",
  status: "active",
};

const SESSION = {
  orgId: ORG_ID,
  token: "placeholder-w7-session",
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

type W7Manifest = {
  wave: "w7";
  viewports: number[];
  a11y: { serious_or_critical: number };
  screenshots: ScreenshotRecord[];
};

const recordedScreenshots: ScreenshotRecord[] = [];
let maxA11ySeriousOrCritical = 0;

function mergeAndWriteManifest() {
  if (recordedScreenshots.length === 0) return;
  const lockDir = resolve(ARTIFACTS_W7_DIR, ".manifest.lock");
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
    let existing: W7Manifest | null = null;
    if (existsSync(MANIFEST_PATH)) {
      try {
        existing = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as W7Manifest;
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
    const manifest: W7Manifest = {
      wave: "w7",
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
    path: resolve(ARTIFACTS_W7_DIR, filename),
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

test.describe.serial("W7 Commercial Console across 5 viewports", () => {
  test.beforeAll(() => {
    mkdirSync(ARTIFACTS_W7_DIR, { recursive: true });
  });

  test.afterAll(() => {
    mergeAndWriteManifest();
  });

  for (const width of VIEWPORTS) {
    test(`W7 commercial tabs at ${width}px`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: "reduce" });

      await page.addInitScript(() => {
        (
          globalThis as { __KUMIRO_ULTRA_FLAGS__?: Record<string, boolean> }
        ).__KUMIRO_ULTRA_FLAGS__ = {
          W7_BILLING_V2_ENABLED: true,
          W7_TEAM_RBAC_V2_ENABLED: true,
          W7_ENTERPRISE_ENABLED: true,
          W7_REFERRALS_ENABLED: true,
        };
      });

      let subscription = {
        org_id: ORG_ID,
        dodo_subscription_id: "sub_placeholder_e2e",
        plan_code: "free",
        billing_interval: "monthly",
        seat_quantity: 1,
        status: "free",
        dunning_attempt: 0,
        cancel_at_period_end: false,
      };
      const invoices = [
        {
          id: "inv_e2e_01",
          org_id: ORG_ID,
          dodo_invoice_id: "dodo_inv_e2e_01",
          plan_code: "pro",
          billing_interval: "monthly",
          seat_quantity: 1,
          amount_cents: 800,
          currency: "USD",
          status: "paid",
          reason: "subscription",
          refunded_cents: 0,
          created_at: "2026-12-15T00:00:00Z",
        },
      ];
      const bindings = [
        {
          id: "rb_e2e_1",
          org_id: ORG_ID,
          user_id: USER_ID,
          role: "owner",
          room_scope: [] as string[],
          granted_by: USER_ID,
          status: "active",
          created_at: "2026-12-15T00:00:00Z",
          updated_at: "2026-12-15T00:00:00Z",
        },
      ];
      const groups: Array<Record<string, unknown>> = [];
      const transfers: Array<Record<string, unknown>> = [];
      const scimTokens: Array<Record<string, unknown>> = [];
      const auditExports: Array<Record<string, unknown>> = [];
      const referralCodes: Array<Record<string, unknown>> = [];
      const attributions = [
        {
          id: "attr_e2e_01",
          code: "KUMIRO-E2E",
          referred_org_id: "org_placeholder_ref_01",
          stage: "paid",
          reward_note: "Owner policy pending",
          payout_status: "recorded_only",
          created_at: "2026-12-15T00:00:00Z",
          updated_at: "2026-12-15T00:00:00Z",
        },
      ];

      await page.route(`**/orgs/${ORG_ID}/rooms*`, (route) =>
        route.fulfill({
          json: {
            items: [{ id: ROOM_ID, name: "general", status: "active" }],
            next_cursor: null,
          },
        }),
      );
      await page.route(`**/orgs/${ORG_ID}/notifications*`, (route) => route.fulfill({ json: [] }));
      await page.route(`**/orgs/${ORG_ID}/metering*`, (route) =>
        route.fulfill({
          json: {
            period_ym: "2026-12",
            usage: {
              agent_messages: 420,
              tasks_completed: 18,
              runner_minutes: 36,
              storage_bytes: 204800,
              packs_installed: 2,
              integrations_active: 3,
            },
            quotas: {
              agent_messages: 1000,
              tasks_completed: 100,
              runner_minutes: 120,
              storage_bytes: 1048576,
              packs_installed: 5,
              integrations_active: 5,
            },
            overage: {
              billed_status: "disabled_off",
              overage_enabled: false,
            },
          },
        }),
      );
      await page.route(`**/orgs/${ORG_ID}/billing/v2`, (route) =>
        route.fulfill({ json: { subscription, invoices } }),
      );
      await page.route(`**/orgs/${ORG_ID}/billing/v2/trial`, (route) => {
        subscription = { ...subscription, plan_code: "pro", status: "trialing" };
        return route.fulfill({ json: { subscription, invoices } });
      });
      await page.route(`**/orgs/${ORG_ID}/billing/v2/subscription`, (route) => {
        const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
        subscription = {
          ...subscription,
          plan_code: String(body.plan_code ?? "team"),
          billing_interval: String(body.billing_interval ?? "yearly"),
          seat_quantity: Number(body.seat_quantity ?? 2),
          status: "active",
        };
        return route.fulfill({ json: { subscription, invoices } });
      });
      await page.route(`**/orgs/${ORG_ID}/team/v2`, (route) =>
        route.fulfill({
          json: { members: bindings, groups, pending_ownership_transfers: transfers },
        }),
      );
      await page.route(`**/orgs/${ORG_ID}/team/v2/roles/*`, (route) => {
        const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
        const targetUid = decodeURIComponent(
          route.request().url().split("/team/v2/roles/")[1] ?? "",
        );
        const rec = {
          id: "rb_e2e_2",
          org_id: ORG_ID,
          user_id: targetUid,
          role: String(body.role),
          room_scope: (body.room_scope as string[]) ?? [],
          granted_by: USER_ID,
          status: "active",
          created_at: "2026-12-15T00:00:00Z",
          updated_at: "2026-12-15T00:00:00Z",
        };
        bindings.push(rec);
        return route.fulfill({ json: rec });
      });
      await page.route(`**/orgs/${ORG_ID}/enterprise/sso`, (route) =>
        route.fulfill({ json: { sso: null } }),
      );
      await page.route(`**/orgs/${ORG_ID}/enterprise/scim/tokens`, (route) => {
        if (route.request().method() === "GET")
          return route.fulfill({ json: { tokens: scimTokens } });
        const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
        const tok = {
          id: "scim_e2e_1",
          org_id: ORG_ID,
          name: String(body.name),
          token_hint: "scim_****e2e1",
          status: "active",
          created_by: USER_ID,
          created_at: "2026-12-15T00:00:00Z",
        };
        scimTokens.push(tok);
        return route.fulfill({
          status: 201,
          json: { token: tok, scim_token: "placeholder_scim_e2e_once" },
        });
      });
      await page.route(`**/orgs/${ORG_ID}/enterprise/audit-exports`, (route) =>
        route.fulfill({ json: { schedules: auditExports } }),
      );
      await page.route(`**/orgs/${ORG_ID}/enterprise/residency`, (route) =>
        route.fulfill({
          json: {
            org_id: ORG_ID,
            region: "auto",
            do_location_hint: "auto",
            r2_prefix: `orgs/${ORG_ID}/`,
          },
        }),
      );
      await page.route("**/v1/enterprise/contact-sales", (route) =>
        route.fulfill({ status: 201, json: { lead_id: "lead_e2e_01" } }),
      );
      await page.route(`**/orgs/${ORG_ID}/referrals`, (route) =>
        route.fulfill({ json: { codes: referralCodes, attributions } }),
      );
      await page.route(`**/orgs/${ORG_ID}/referrals/code`, (route) => {
        const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
        const code = {
          code: "KUMIRO-E2E-NEW",
          owner_org_id: ORG_ID,
          owner_user_id: USER_ID,
          kind: body.kind,
          status: "active",
          created_at: "2026-12-15T00:00:00Z",
        };
        referralCodes.push(code);
        return route.fulfill({ status: 201, json: { code } });
      });

      await page.goto("/app/login");
      await page.evaluate((session) => {
        sessionStorage.setItem("kumiro.session.v1", JSON.stringify(session));
        localStorage.setItem("kumiro_locale", "en");
      }, SESSION);

      await page.goto("/app/commercial");
      await expect(page.getByTestId("w7-meter-agent_messages")).toBeVisible();
      await expect(page.getByTestId("w7-overage-notice")).toContainText("disabled_off");

      await verifyAndCapturePage(
        page,
        info,
        width,
        `w7-commercial-${width}.png`,
        "/app/commercial",
      );

      // Billing interaction
      await page.getByTestId("w7-start-trial-btn").click();
      await expect(page.getByTestId("w7-billing-status-card")).toContainText("trialing");

      // RBAC tab
      await page.getByTestId("w7-tab-rbac").click();
      await page.fill("#w7-rbac-user-id", "usr_placeholder_guest");
      await page.selectOption("#w7-rbac-role", "guest");
      await page.fill("#w7-rbac-room-scope", ROOM_ID);
      await page.getByTestId("w7-assign-role-btn").click();
      await expect(page.getByTestId("w7-binding-usr_placeholder_guest")).toContainText("guest");
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
        `horizontal overflow on RBAC tab at ${width}px`,
      ).toBeLessThanOrEqual(width + 1);

      // Enterprise tab
      await page.getByTestId("w7-tab-enterprise").click();
      await page.fill("#w7-scim-name", "Okta E2E");
      await page.getByTestId("w7-issue-scim-btn").click();
      await expect(page.getByTestId("w7-scim-once-token")).toContainText(
        "placeholder_scim_e2e_once",
      );
      await page.fill("#w7-sales-company", "Placeholder Enterprise");
      await page.fill("#w7-sales-email", "placeholder-sales@kumiro.example");
      await page.getByTestId("w7-contact-sales-btn").click();
      await expect(page.getByTestId("w7-sales-confirmation")).toContainText("lead_e2e_01");
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
        `horizontal overflow on Enterprise tab at ${width}px`,
      ).toBeLessThanOrEqual(width + 1);

      // Referrals tab
      await page.getByTestId("w7-tab-referrals").click();
      await expect(page.getByTestId("w7-recorded-only-badge")).toContainText(
        "Recorded only (manual payout pending owner policy)",
      );
      await page.getByTestId("w7-create-referral-btn").click();
      await expect(page.getByTestId("w7-ref-code-KUMIRO-E2E-NEW")).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
        `horizontal overflow on Referrals tab at ${width}px`,
      ).toBeLessThanOrEqual(width + 1);
    });
  }
});
