import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { auditPageA11y } from "./a11y-audit";

const VIEWPORTS = [375, 390, 430, 768, 1280] as const;
const ORG_ID = "org_" + "2".repeat(32);
const ROOM_ID = "room_" + "4".repeat(32);
const USER_ID = "usr_" + "5".repeat(32);

const ARTIFACTS_W2_DIR = fileURLToPath(new URL("../../../artifacts/w2", import.meta.url));
const MANIFEST_PATH = resolve(ARTIFACTS_W2_DIR, "manifest.json");

const WORKSPACE = {
  id: ORG_ID,
  name: "Placeholder W2 Org",
  slug: "placeholder-w2-org",
  role: "owner",
  status: "active",
};

const SESSION = {
  orgId: ORG_ID,
  token: "placeholder-w2-session",
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  user: {
    id: USER_ID,
    display_name: "Placeholder Lead",
    email: "placeholder-lead@kumiro.example",
    provider: "github",
  },
  workspaces: [WORKSPACE],
};

const DIRECTORY_PROFILES = [
  {
    id: "dir_placeholder_claude",
    org_id: ORG_ID,
    slug: "claude-architect",
    display_name: "Claude Architect",
    provider: "anthropic",
    logo_slug: "claude",
    transport_mode: "mcp_oauth",
    skills: ["architecture", "code-review"],
    tools: ["room_board", "git_diff"],
    est_cost_per_1k_cents: 15,
    status: "active",
    endpoint_url: null,
  },
  {
    id: "dir_placeholder_codex",
    org_id: ORG_ID,
    slug: "codex-builder",
    display_name: "Codex Builder",
    provider: "openai",
    logo_slug: "codex",
    transport_mode: "a2a",
    skills: ["typescript", "testing"],
    tools: ["sandbox_exec"],
    est_cost_per_1k_cents: 12,
    status: "active",
    endpoint_url: "https://placeholder-a2a.kumiro.example/agent",
  },
  {
    id: "dir_placeholder_gemini",
    org_id: ORG_ID,
    slug: "gemini-auditor",
    display_name: "Gemini Auditor",
    provider: "google",
    logo_slug: "gemini",
    transport_mode: "hosted_runner",
    skills: ["security", "compliance"],
    tools: ["room_memory_search"],
    est_cost_per_1k_cents: 8,
    status: "active",
    endpoint_url: null,
  },
];

type ScreenshotRecord = {
  filename: string;
  viewport: number;
  route: string;
  size_bytes: number;
  sha256: string;
};

type W2Manifest = {
  wave: "w2";
  viewports: number[];
  a11y: { serious_or_critical: number };
  screenshots: ScreenshotRecord[];
};

const recordedScreenshots: ScreenshotRecord[] = [];
let maxA11ySeriousOrCritical = 0;

function mergeAndWriteManifest() {
  if (recordedScreenshots.length === 0) return;
  let existing: W2Manifest | null = null;
  if (existsSync(MANIFEST_PATH)) {
    try {
      existing = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as W2Manifest;
    } catch {
      existing = null;
    }
  }
  const byFilename = new Map<string, ScreenshotRecord>();
  for (const s of existing?.screenshots ?? []) {
    byFilename.set(s.filename, s);
  }
  for (const s of recordedScreenshots) {
    byFilename.set(s.filename, s);
  }
  const viewportOrder = new Map<number, number>(VIEWPORTS.map((v, idx) => [v, idx]));
  const sorted = Array.from(byFilename.values()).sort(
    (a, b) =>
      (viewportOrder.get(a.viewport) ?? 999) - (viewportOrder.get(b.viewport) ?? 999) ||
      a.filename.localeCompare(b.filename),
  );
  const previousViolations = existing?.a11y?.serious_or_critical ?? 0;
  const manifest: W2Manifest = {
    wave: "w2",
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
}

test.describe.serial("W2 agent runtime console UI across 5 viewports", () => {
  test.beforeAll(() => {
    mkdirSync(ARTIFACTS_W2_DIR, { recursive: true });
  });

  test.afterAll(() => {
    mergeAndWriteManifest();
  });

  for (const width of VIEWPORTS) {
    test(`W2 runtime flows, contrast, overflow, and a11y at ${width}px`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: "reduce" });

      const capturedRequests: Array<{ method: string; path: string; body: unknown }> = [];

      await page.route("**/orgs/**", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const path = url.pathname;
        const method = req.method();
        const rawBody = req.postData();
        const body = rawBody ? (JSON.parse(rawBody) as unknown) : null;
        capturedRequests.push({ method, path, body });

        if (path.endsWith("/me")) {
          return route.fulfill({
            json: {
              user_id: USER_ID,
              display_name: "Placeholder Lead",
              session_id: "hs_placeholder_w2",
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
                  name: "w2-runtime-ops",
                  department_id: null,
                  status: "active",
                  created_at: "2026-12-16T00:00:00.000Z",
                },
              ],
              next_cursor: null,
            },
          });
        }
        if (path.endsWith("/agent-directory") && method === "GET") {
          return route.fulfill({ json: { profiles: DIRECTORY_PROFILES, total: 3 } });
        }
        if (path.endsWith(`/rooms/${ROOM_ID}/agent-directory/install`) && method === "POST") {
          return route.fulfill({
            status: 201,
            json: {
              employee: {
                id: "emp_placeholder_installed",
                display_name: "Codex Builder",
                status: "active",
                role: "employee",
              },
              room_id: ROOM_ID,
              profile: DIRECTORY_PROFILES[1],
              transport_mode: "a2a",
              delivery_mode: "a2a",
            },
          });
        }
        if (path.endsWith("/dag-plans") && method === "GET") {
          return route.fulfill({ json: { plans: [] } });
        }
        if (path.endsWith("/dag-plans") && method === "POST") {
          return route.fulfill({
            status: 201,
            json: {
              plan: {
                id: "dag_placeholder_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                goal: (body as { goal: string }).goal,
                lead_actor_type: "human",
                lead_actor_id: USER_ID,
                status: "draft",
                nodes: [
                  {
                    key: "step_1",
                    title: "Verify schema migration",
                    objective: "Verify schema migration",
                    depends_on: [],
                    assignee_id: "emp_placeholder_claude",
                    deadline_iso: "2026-12-20T12:00:00Z",
                  },
                  {
                    key: "step_2",
                    title: "Run E2E verification",
                    objective: "Run E2E verification",
                    depends_on: ["step_1"],
                    assignee_id: "emp_placeholder_codex",
                    deadline_iso: "2026-12-20T18:00:00Z",
                  },
                ],
                approved_by: null,
                approved_at: null,
                created_at: "2026-12-16T00:00:00.000Z",
                updated_at: "2026-12-16T00:00:00.000Z",
              },
            },
          });
        }
        if (path.endsWith("/dag-plans/dag_placeholder_01") && method === "PUT") {
          return route.fulfill({
            json: {
              plan: {
                id: "dag_placeholder_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                goal: "Ship W2 runtime safely",
                lead_actor_type: "human",
                lead_actor_id: USER_ID,
                status: "draft",
                nodes: (body as { nodes: unknown[] }).nodes,
                approved_by: null,
                approved_at: null,
                created_at: "2026-12-16T00:00:00.000Z",
                updated_at: "2026-12-16T00:01:00.000Z",
              },
            },
          });
        }
        if (path.endsWith("/dag-plans/dag_placeholder_01/materialize") && method === "POST") {
          return route.fulfill({
            json: {
              plan: {
                id: "dag_placeholder_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                goal: "Ship W2 runtime safely",
                lead_actor_type: "human",
                lead_actor_id: USER_ID,
                status: "materialized",
                nodes: [
                  {
                    key: "step_1",
                    title: "Verify schema migration",
                    objective: "Verify schema migration",
                    depends_on: [],
                    assignee_id: "emp_placeholder_claude",
                    deadline_iso: "2026-12-20T12:00:00Z",
                  },
                  {
                    key: "step_2",
                    title: "Run E2E verification",
                    objective: "Run E2E verification",
                    depends_on: ["step_1"],
                    assignee_id: "emp_placeholder_codex",
                    deadline_iso: "2026-12-20T18:00:00Z",
                  },
                ],
                approved_by: USER_ID,
                approved_at: "2026-12-16T00:01:00.000Z",
                created_at: "2026-12-16T00:00:00.000Z",
                updated_at: "2026-12-16T00:01:00.000Z",
              },
              tasks: [
                {
                  id: "tsk_placeholder_1",
                  key: "step_1",
                  state: "QUEUED",
                  assignee_id: "emp_placeholder_claude",
                },
                { id: "tsk_placeholder_2", key: "step_2", state: "BLOCKED", assignee_id: null },
              ],
            },
          });
        }
        if (path.endsWith("/cost/budgets") && method === "GET") {
          return route.fulfill({
            json: {
              budgets: [
                {
                  id: "bud_placeholder_01",
                  org_id: ORG_ID,
                  room_id: ROOM_ID,
                  employee_id: "*",
                  monthly_limit_cents: 5000,
                  daily_limit_cents: 1000,
                  per_task_limit_cents: 250,
                  spent_month_cents: 1450,
                  spent_day_cents: 420,
                  month_key: "2026-12",
                  day_key: "2026-12-16",
                  updated_at: "2026-12-16T00:00:00.000Z",
                },
              ],
            },
          });
        }
        if (path.endsWith("/cost/report") && method === "GET") {
          return route.fulfill({
            json: {
              entries: [
                {
                  id: "led_placeholder_01",
                  org_id: ORG_ID,
                  room_id: ROOM_ID,
                  task_id: "tsk_placeholder_1",
                  employee_id: "emp_placeholder_claude",
                  provider: "anthropic",
                  model: "claude-sonnet",
                  estimated_cents: 50,
                  actual_cents: 42,
                  input_tokens: 2100,
                  output_tokens: 840,
                  created_at: "2026-12-16T00:00:00.000Z",
                },
              ],
            },
          });
        }
        if (path.endsWith("/risky-approvals") && method === "GET") {
          return route.fulfill({
            json: {
              approvals: [
                {
                  id: "rsk_placeholder_01",
                  org_id: ORG_ID,
                  room_id: ROOM_ID,
                  task_id: "tsk_placeholder_1",
                  action_kind: "external_send",
                  target: "Publish release summary to webhook",
                  payload_json: "{}",
                  estimated_cost_cents: 25,
                  requested_by_type: "employee",
                  requested_by_id: "emp_placeholder_claude",
                  status: "pending",
                  channel: "console",
                  decision_note: null,
                  decided_by: null,
                  decided_at: null,
                  expires_at: "2026-12-17T00:00:00.000Z",
                  created_at: "2026-12-16T00:00:00.000Z",
                },
              ],
            },
          });
        }
        if (path.endsWith("/risky-approvals/rsk_placeholder_01/decide") && method === "POST") {
          return route.fulfill({
            json: {
              approval: {
                id: "rsk_placeholder_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                task_id: "tsk_placeholder_1",
                action_kind: "external_send",
                target: "Publish release summary to webhook",
                payload_json: "{}",
                estimated_cost_cents: 25,
                requested_by_type: "employee",
                requested_by_id: "emp_placeholder_claude",
                status: (body as { decision: string }).decision,
                channel: "console",
                decision_note: null,
                decided_by: USER_ID,
                decided_at: "2026-12-16T00:02:00.000Z",
                expires_at: "2026-12-17T00:00:00.000Z",
                created_at: "2026-12-16T00:00:00.000Z",
              },
            },
          });
        }
        if (path.endsWith("/schedules") && method === "GET") {
          return route.fulfill({ json: { schedules: [] } });
        }
        if (path.endsWith("/schedules") && method === "POST") {
          return route.fulfill({
            status: 201,
            json: {
              schedule: {
                id: "sch_placeholder_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                name: (body as { name: string }).name,
                cron_expr: (body as { cron_expr: string }).cron_expr,
                action_kind: (body as { action_kind: string }).action_kind,
                prompt: (body as { prompt: string }).prompt,
                max_cost_cents: (body as { max_cost_cents: number }).max_cost_cents,
                enabled: true,
                last_run_at: null,
                next_run_at: "2026-12-17T09:00:00.000Z",
                created_by: USER_ID,
                created_at: "2026-12-16T00:00:00.000Z",
                updated_at: "2026-12-16T00:00:00.000Z",
              },
            },
          });
        }
        return route.fulfill({ json: { items: [], next_cursor: null, entries: [] } });
      });

      await page.goto("/app/login");
      await page.evaluate((session) => {
        sessionStorage.setItem("kumiro.session.v1", JSON.stringify(session));
        localStorage.setItem("kumiro_locale", "en");
      }, SESSION);

      // Navigate to /app/runtime (Agent Directory tab)
      await page.goto("/app/runtime");
      await expect(
        page.getByRole("heading", { name: "Agent Runtime & Interoperability" }),
      ).toBeVisible();
      await expect(page.getByText("Claude Architect")).toBeVisible();
      await expect(page.getByText("Codex Builder")).toBeVisible();

      // Check zero horizontal overflow + a11y + theme contrast on Directory tab
      expect(await page.evaluate(() => document.documentElement.scrollWidth), "dir overflow").toBe(
        width,
      );
      const a11yDir = await auditPageA11y(page, `w2-directory-${width}`);
      maxA11ySeriousOrCritical = Math.max(
        maxA11ySeriousOrCritical,
        a11yDir.seriousOrCritical.length,
      );

      // Verify light and dark theme token separation without contrast collapse
      const themeContrast = await page.evaluate(() => {
        const root = document.documentElement;
        const h1 = document.querySelector("h1")!;
        const darkBg = getComputedStyle(document.body).backgroundColor;
        const darkText = getComputedStyle(h1).color;
        root.setAttribute("data-theme", "light");
        const lightBg = getComputedStyle(document.body).backgroundColor;
        const lightText = getComputedStyle(h1).color;
        root.setAttribute("data-theme", "dark");
        return { darkBg, darkText, lightBg, lightText };
      });
      expect(themeContrast.darkBg).not.toBe(themeContrast.darkText);
      expect(themeContrast.lightBg).not.toBe(themeContrast.lightText);

      // Capture canonical viewport screenshot on /app/runtime
      const runtimeShot = await page.screenshot({
        path: resolve(ARTIFACTS_W2_DIR, `w2-runtime-${width}.png`),
        fullPage: true,
      });
      writeFileSync(info.outputPath(`w2-runtime-${width}.png`), runtimeShot);
      recordedScreenshots.push({
        filename: `w2-runtime-${width}.png`,
        viewport: width,
        route: "/app/runtime",
        size_bytes: runtimeShot.byteLength,
        sha256: createHash("sha256").update(runtimeShot).digest("hex"),
      });

      // Filter Agent Directory and install Codex Builder
      await page.getByLabel("Search Directory").fill("Codex");
      await expect(page.getByText("Codex Builder")).toBeVisible();
      await expect(page.getByText("Claude Architect")).toHaveCount(0);
      await page.getByRole("button", { name: "Add to room" }).first().click();
      await expect(page.getByRole("button", { name: "Added to room" })).toBeVisible();

      const installReq = capturedRequests.find(
        (r) => r.method === "POST" && r.path.endsWith(`/rooms/${ROOM_ID}/agent-directory/install`),
      );
      expect(installReq?.body).toEqual({ slug: "codex-builder" });

      // 2. DAG Planner tab
      await page.getByRole("tab", { name: "DAG Planner" }).click();
      await page.getByLabel("Goal for Agent Lead DAG Plan").fill("Ship W2 runtime safely");
      await page.getByRole("button", { name: "Generate Plan" }).click();
      await expect(page.getByText("Plan Nodes (2)")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth), "dag overflow").toBe(
        width,
      );
      const a11yDag = await auditPageA11y(page, `w2-dag-${width}`);
      maxA11ySeriousOrCritical = Math.max(
        maxA11ySeriousOrCritical,
        a11yDag.seriousOrCritical.length,
      );
      await page.getByRole("button", { name: "Approve & Materialize DAG" }).click();
      await expect(page.getByText("Materialized 2 DAG tasks")).toBeVisible();

      // 3. Cost Guard & Approvals tab
      await page.getByRole("tab", { name: "Cost Guard & Approvals" }).click();
      await expect(page.getByText("$4.20 / $10.00 (42%)")).toBeVisible();
      await expect(page.getByText("Publish release summary to webhook")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth), "cost overflow").toBe(
        width,
      );
      const a11yCost = await auditPageA11y(page, `w2-cost-${width}`);
      maxA11ySeriousOrCritical = Math.max(
        maxA11ySeriousOrCritical,
        a11yCost.seriousOrCritical.length,
      );
      await page.getByRole("button", { name: "Approve" }).click();
      const approveReq = capturedRequests.find(
        (r) => r.method === "POST" && r.path.endsWith("/risky-approvals/rsk_placeholder_01/decide"),
      );
      expect(approveReq?.body).toEqual({ decision: "approved" });

      // 4. Schedules tab
      await page.getByRole("tab", { name: "Schedules" }).click();
      await page.getByLabel("Schedule Name").fill("Weekly Ops Digest");
      await page.getByLabel("Action Kind").selectOption("weekly_report");
      await page.getByLabel("Cron Expression (5-field)").fill("0 9 * * 1");
      await page.getByLabel("Max Cost (cents)").fill("75");
      await page.getByLabel("Custom Prompt").fill("Summarize weekly delivery and cost caps.");
      await page.getByRole("button", { name: "Create Schedule" }).click();
      await expect(page.getByText("Weekly Ops Digest")).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
        "sched overflow",
      ).toBe(width);
      const a11ySched = await auditPageA11y(page, `w2-schedules-${width}`);
      maxA11ySeriousOrCritical = Math.max(
        maxA11ySeriousOrCritical,
        a11ySched.seriousOrCritical.length,
      );
      const schedReq = capturedRequests.find(
        (r) => r.method === "POST" && r.path.endsWith("/schedules"),
      );
      expect(schedReq?.body).toEqual({
        name: "Weekly Ops Digest",
        cron_expr: "0 9 * * 1",
        action_kind: "weekly_report",
        prompt: "Summarize weekly delivery and cost caps.",
        max_cost_cents: 75,
      });
    });
  }
});
