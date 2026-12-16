import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { auditPageA11y } from "./a11y-audit";

const VIEWPORTS = [375, 390, 430, 768, 1280] as const;
const ORG_ID = "org_" + "1".repeat(32);
const USER_ID = "usr_" + "3".repeat(32);

const ARTIFACTS_W1_DIR = fileURLToPath(new URL("../../../artifacts/w1", import.meta.url));
const MANIFEST_PATH = resolve(ARTIFACTS_W1_DIR, "manifest.json");

const WORKSPACE = {
  id: ORG_ID,
  name: "Placeholder W1 Org",
  slug: "placeholder-w1-org",
  role: "owner",
  status: "active",
};

const SESSION = {
  orgId: ORG_ID,
  token: "placeholder-w1-session",
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  user: {
    id: USER_ID,
    display_name: "An",
    email: "placeholder-user@kumiro.example",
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

const recordedScreenshots: ScreenshotRecord[] = [];
let maxA11ySeriousOrCritical = 0;

test.describe
  .serial("W1 governance CSV, privacy lifecycle, and 2FA settings across 5 viewports", () => {
  test.beforeAll(() => {
    mkdirSync(ARTIFACTS_W1_DIR, { recursive: true });
  });

  test.afterAll(() => {
    const expectedCount = VIEWPORTS.length * 2;
    if (recordedScreenshots.length < expectedCount) return;
    const viewportOrder = new Map<number, number>(VIEWPORTS.map((v, idx) => [v, idx]));
    const sorted = [...recordedScreenshots].sort(
      (a, b) =>
        (viewportOrder.get(a.viewport) ?? 999) - (viewportOrder.get(b.viewport) ?? 999) ||
        a.filename.localeCompare(b.filename),
    );
    const manifest = {
      wave: "w1",
      viewports: [...VIEWPORTS],
      a11y: { serious_or_critical: maxA11ySeriousOrCritical },
      screenshots: sorted,
    };
    const json = JSON.stringify(manifest, null, 2).replace(
      /"viewports": \[\s*([\s\S]*?)\s*\]/,
      `"viewports": [${VIEWPORTS.join(", ")}]`,
    );
    mkdirSync(dirname(MANIFEST_PATH), { recursive: true });
    writeFileSync(MANIFEST_PATH, json + "\n", "utf8");
  });

  for (const width of VIEWPORTS) {
    test(`W1 audit CSV and privacy/2FA settings ${width}px`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: "reduce" });

      await page.route("**/orgs/**", (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith("/me")) {
          return route.fulfill({
            json: {
              user_id: USER_ID,
              display_name: "An",
              session_id: "hs_1",
              expires_at: SESSION.expiresAt,
              organization: WORKSPACE,
              owner: true,
              permissions: ["organization.policy.manage"],
            },
          });
        }
        if (path.endsWith("/immutable-audit")) {
          return route.fulfill({
            json: {
              chain_valid: true,
              events: [
                {
                  id: "aud_1",
                  org_id: ORG_ID,
                  seq: 1,
                  prev_hash: "0".repeat(64),
                  entry_hash: "a".repeat(64),
                  actor_type: "human",
                  actor_id: USER_ID,
                  category: "auth.login",
                  action: "oauth.session",
                  target_type: "session",
                  target_id: "cses_1",
                  metadata_json: "{}",
                  created_at: "2026-12-16T00:00:00.000Z",
                },
              ],
            },
          });
        }
        if (path.endsWith("/audit")) {
          return route.fulfill({ json: { entries: [] } });
        }
        if (path.endsWith("/privacy/retention")) {
          return route.fulfill({
            json: {
              org_id: ORG_ID,
              message_retention_days: 365,
              audit_retention_days: 365,
              deletion_requested_at: null,
              deletion_scheduled_for: null,
              deletion_cancelled_at: null,
            },
          });
        }
        if (path.endsWith("/privacy/exports")) {
          return route.fulfill({ json: { exports: [] } });
        }
        if (path.endsWith("/rooms")) {
          return route.fulfill({
            json: {
              items: [
                {
                  id: "room_" + "2".repeat(32),
                  name: "Ops Room",
                  department_id: null,
                  status: "active",
                  created_at: "2026-12-16T00:00:00.000Z",
                },
              ],
              next_cursor: null,
            },
          });
        }
        if (
          path.endsWith("/employees") ||
          path.endsWith("/github/repos") ||
          path.endsWith("/members")
        ) {
          return route.fulfill({ json: { items: [], repositories: [], members: [] } });
        }
        return route.fulfill({ json: { items: [], next_cursor: null, entries: [] } });
      });
      await page.route("**/me/2fa/totp/status", (route) =>
        route.fulfill({ json: { enabled: false, status: "none" } }),
      );

      await page.goto("/app/login");
      await page.evaluate((session) => {
        sessionStorage.setItem("kumiro.session.v1", JSON.stringify(session));
        localStorage.setItem("kumiro_locale", "en");
      }, SESSION);

      // 1. Audit page (W1-3)
      await page.goto("/app/audit");
      await expect(page.getByRole("button", { name: /Export CSV/i })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth), "audit").toBe(width);
      const a1 = await auditPageA11y(page, `w1-audit-${width}`);
      maxA11ySeriousOrCritical = Math.max(maxA11ySeriousOrCritical, a1.seriousOrCritical.length);
      const auditShot = await page.screenshot({
        path: resolve(ARTIFACTS_W1_DIR, `w1-audit-${width}.png`),
        fullPage: true,
      });
      writeFileSync(info.outputPath(`w1-audit-${width}.png`), auditShot);
      recordedScreenshots.push({
        filename: `w1-audit-${width}.png`,
        viewport: width,
        route: "/app/audit",
        size_bytes: auditShot.byteLength,
        sha256: createHash("sha256").update(auditShot).digest("hex"),
      });

      // 2. Settings page (W1-4 Privacy + W1-5 2FA)
      await page.goto("/app/settings");
      await expect(page.getByText("Privacy, Retention & Data Lifecycle")).toBeVisible();
      await expect(page.getByText("Two-Factor Authentication (2FA)")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth), "settings").toBe(
        width,
      );
      const a2 = await auditPageA11y(page, `w1-settings-${width}`);
      maxA11ySeriousOrCritical = Math.max(maxA11ySeriousOrCritical, a2.seriousOrCritical.length);
      const settingsShot = await page.screenshot({
        path: resolve(ARTIFACTS_W1_DIR, `w1-settings-${width}.png`),
        fullPage: true,
      });
      writeFileSync(info.outputPath(`w1-settings-${width}.png`), settingsShot);
      recordedScreenshots.push({
        filename: `w1-settings-${width}.png`,
        viewport: width,
        route: "/app/settings",
        size_bytes: settingsShot.byteLength,
        sha256: createHash("sha256").update(settingsShot).digest("hex"),
      });
    });
  }
});
