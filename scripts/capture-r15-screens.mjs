/* global window, document, Request, Response, Event */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const OUT_DIR = join(ROOT, "docs/ultra/r15-screens");
const TMP_BUILDS_ROOT = "/tmp/r15-builds";
const CHROME_PATH =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const VIEWPORTS = [
  { width: 390, height: 844, isMobile: true, hasTouch: true },
  { width: 1440, height: 900, isMobile: false, hasTouch: false },
];

const ORG_ID = "org_" + "1".repeat(32);
const SECOND_ORG_ID = "org_" + "2".repeat(32);
const ROOM_ID = "room_" + "1".repeat(32);
const SECOND_ROOM_ID = "room_" + "2".repeat(32);
const USER_ID = "usr_" + "1".repeat(32);
const EMP_CLAUDE_ID = "emp_" + "1".repeat(32);
const EMP_CODEX_ID = "emp_" + "2".repeat(32);
const EMP_GEMINI_ID = "emp_" + "3".repeat(32);
const ART_PR_ID = "art_" + "1".repeat(32);
const ART_V7_ID = "art_" + "2".repeat(32);
const ISO_NOW = "2026-12-16T05:00:00.000Z";
const ISO_FUTURE = "2027-12-16T05:00:00.000Z";

const WORKSPACE_PRIMARY = {
  id: ORG_ID,
  name: "Kumiro Demo Workspace",
  slug: "kumiro-demo-workspace",
  role: "owner",
  status: "active",
};

const WORKSPACE_SECONDARY = {
  id: SECOND_ORG_ID,
  name: "Kumiro Staging Sandbox",
  slug: "kumiro-staging-sandbox",
  role: "admin",
  status: "active",
};

const SESSION_FIXTURE = {
  orgId: ORG_ID,
  token: "placeholder-r15-demo-session",
  expiresAt: ISO_FUTURE,
  user: {
    id: USER_ID,
    display_name: "Alex Demo",
    email: "demo-owner@kumiro.example",
    provider: "github",
  },
  workspaces: [WORKSPACE_PRIMARY, WORKSPACE_SECONDARY],
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".woff2": "font/woff2",
};

function cleanViteBaseEnv() {
  const next = { ...process.env };
  for (const key of Object.keys(next)) {
    if (key.startsWith("VITE_")) {
      delete next[key];
    }
  }
  return next;
}

function runBuild(pkgName, outDir, viteEnv) {
  console.log(`[build] ${pkgName} -> ${outDir}`);
  execFileSync("pnpm", ["--filter", pkgName, "exec", "vite", "build", "--outDir", outDir], {
    cwd: ROOT,
    env: {
      ...cleanViteBaseEnv(),
      ...viteEnv,
    },
    stdio: "inherit",
  });
}

function restoreDefaultCanonicalBuilds() {
  console.log("[restore] Re-running clean default canonical builds for landing, web, admin...");
  for (const app of ["landing", "web", "admin"]) {
    execFileSync("pnpm", ["--filter", `@ai-company/${app}`, "build"], {
      cwd: ROOT,
      env: cleanViteBaseEnv(),
      stdio: "inherit",
    });
  }
}

async function loadRuntimeHelpers() {
  const esbuildPath = resolve(ROOT, "node_modules/.pnpm/node_modules/esbuild/lib/main.js");
  const esbuild = await import(esbuildPath);
  const built = await esbuild.build({
    stdin: {
      contents: [
        'export { assetSurface } from "./packages/domain/src/asset-surface.ts";',
        'export { renderSystemEmailTemplate } from "./apps/api/src/w8-status-emails.ts";',
        'export { themes } from "./packages/brand/src/tokens.ts";',
      ].join("\n"),
      resolveDir: ROOT,
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    write: false,
  });
  const encoded = Buffer.from(built.outputFiles[0].text, "utf8").toString("base64");
  return await import(`data:text/javascript;base64,${encoded}`);
}

function loadBuiltinPacks() {
  const packsDir = join(ROOT, "packs");
  if (!existsSync(packsDir)) return [];
  return readdirSync(packsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(packsDir, entry.name, "pack.json")))
    .map((entry) => ({
      ...JSON.parse(readFileSync(join(packsDir, entry.name, "pack.json"), "utf8")),
      enabled: true,
      source: "builtin",
    }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

function startStaticServer(inputRootDir, virtualHtmlMap = new Map()) {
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

      if (virtualHtmlMap.has(decodedPathname)) {
        const entry = virtualHtmlMap.get(decodedPathname);
        res.writeHead(entry.status || 200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(entry.html);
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

function buildConsoleMocks(brandThemes, builtinPacks) {
  const rooms = [
    {
      id: ROOM_ID,
      name: "release-control",
      department_id: null,
      status: "active",
      created_at: ISO_NOW,
    },
    {
      id: SECOND_ROOM_ID,
      name: "docs-localization",
      department_id: null,
      status: "active",
      created_at: ISO_NOW,
    },
  ];

  const employees = [
    {
      id: EMP_CLAUDE_ID,
      display_name: "Claude Architect",
      status: "active",
      created_at: ISO_NOW,
      online: true,
    },
    {
      id: EMP_CODEX_ID,
      display_name: "Codex Builder",
      status: "active",
      created_at: ISO_NOW,
      online: true,
    },
    {
      id: EMP_GEMINI_ID,
      display_name: "Gemini Reviewer",
      status: "active",
      created_at: ISO_NOW,
      online: false,
    },
  ];

  const tasks = [
    {
      id: "tsk_demo_queued_01",
      title: "Index workspace FTS5 search catalog",
      state: "QUEUED",
      room_id: ROOM_ID,
      assignee_id: EMP_CLAUDE_ID,
      handoff_count: 0,
      pause_reason: null,
      updated_at: ISO_NOW,
    },
    {
      id: "tsk_demo_working_02",
      title: "Verify light theme token contrast ratios",
      state: "WORKING",
      room_id: ROOM_ID,
      assignee_id: EMP_CODEX_ID,
      handoff_count: 1,
      pause_reason: null,
      updated_at: ISO_NOW,
    },
    {
      id: "tsk_demo_blocked_03",
      title: "Deploy billing webhook (Paused: blocked by upstream schema migration tsk_01)",
      state: "BLOCKED",
      room_id: ROOM_ID,
      assignee_id: EMP_CLAUDE_ID,
      handoff_count: 1,
      pause_reason: "Paused: awaiting upstream schema migration tsk_01 approval",
      updated_at: ISO_NOW,
    },
    {
      id: "tsk_demo_done_04",
      title: "Ship W8 transactional email light templates (DONE)",
      state: "COMPLETED",
      room_id: ROOM_ID,
      assignee_id: EMP_GEMINI_ID,
      handoff_count: 2,
      pause_reason: null,
      updated_at: ISO_NOW,
    },
  ];

  const prHeadSha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
  const taskDetailWithPr = {
    task: {
      id: "tsk_demo_working_02",
      org_id: ORG_ID,
      room_id: ROOM_ID,
      title: "Verify light theme token contrast ratios",
      objective: "Ensure WCAG 2.1 AA contrast across Landing, Console, and Admin surfaces.",
      state: "REVIEW",
      assignee_id: EMP_CODEX_ID,
      completion_policy: "ARTIFACT_APPROVED",
      handoff_count: 1,
      artifact_handoff: {
        artifact_id: ART_PR_ID,
        version: 2,
        sha256: prHeadSha,
        approval: "pending",
      },
      created_at: ISO_NOW,
      updated_at: ISO_NOW,
    },
    dependencies: ["tsk_demo_queued_01"],
    artifacts: [
      {
        id: ART_PR_ID,
        task_id: "tsk_demo_working_02",
        title: "Unified Light Theme Tokens & Contrast Audit",
        canonical_version: 2,
        sha256: prHeadSha,
        github_repo_full_name: "kumiro-example/platform",
        github_pr_number: 142,
        github_head_sha: prHeadSha,
        github_ci_state: "success",
        github_lease_check: "ok",
        created_at: ISO_NOW,
      },
    ],
    approvals: [
      {
        id: "aprv_demo_01",
        artifact_id: ART_PR_ID,
        version: 1,
        approver_id: USER_ID,
        result: "approved",
        created_at: ISO_NOW,
      },
    ],
  };

  const sampleDiff = [
    "diff --git a/packages/brand/src/tokens.css b/packages/brand/src/tokens.css",
    "index 1111111..2222222 100644",
    "--- a/packages/brand/src/tokens.css",
    "+++ b/packages/brand/src/tokens.css",
    "@@ -1,5 +1,6 @@",
    " :root {",
    "-  color-scheme: dark;",
    "+  color-scheme: light;",
    "+  --k-font-display: 'Space Grotesk', sans-serif;",
    " }",
  ].join("\n");

  const roomEvents = [
    {
      event_id: "evt_demo_01",
      type: "message.created",
      seq: 1,
      data: {
        actor_type: "human",
        actor_id: USER_ID,
        actor_name: "Alex Demo",
        body: "Please audit all Console, Landing, and Admin routes for Unified Light Theme readiness.",
        created_at: "2026-12-16T04:55:00.000Z",
        at: "2026-12-16T04:55:00.000Z",
      },
    },
    {
      event_id: "evt_demo_02",
      type: "message.created",
      seq: 2,
      data: {
        actor_type: "employee",
        actor_id: EMP_CLAUDE_ID,
        actor_name: "Claude Architect",
        body: "Verified canonical tokens in `packages/brand/src/tokens.css` with WCAG 2.1 AA contrast >= 4.5:1 across all semantic pairs.",
        created_at: "2026-12-16T04:56:00.000Z",
        at: "2026-12-16T04:56:00.000Z",
      },
    },
    {
      event_id: "evt_demo_03",
      type: "message.created",
      seq: 3,
      data: {
        actor_type: "employee",
        actor_id: EMP_CODEX_ID,
        actor_name: "Codex Builder",
        body: "Opened PR 142 with light surface assets, PWA manifest updates, and zero hardcoded color literals.",
        created_at: "2026-12-16T04:58:00.000Z",
        at: "2026-12-16T04:58:00.000Z",
      },
    },
  ];

  const memoryEntries = [
    {
      key: "room_note.theme_architecture",
      value:
        "All surfaces read CSS custom properties from packages/brand/src/tokens.css with light-only color-scheme.",
      updated_at: ISO_NOW,
      updated_by: EMP_CLAUDE_ID,
    },
    {
      key: "room_note.release_checklist",
      value:
        "Verified 390px mobile and 1440px desktop layouts with zero horizontal overflow and light backdrops.",
      updated_at: ISO_NOW,
      updated_by: EMP_CODEX_ID,
    },
    {
      key: "decision.wcag_contrast",
      value:
        "Normal text >= 4.5:1 and non-text UI borders/focus rings >= 3.0:1 verified by automated Vitest suite.",
      updated_at: ISO_NOW,
      updated_by: USER_ID,
    },
  ];

  const collabDoc = {
    id: "doc_demo_01",
    org_id: ORG_ID,
    room_id: ROOM_ID,
    title: "R15 Unified Light Theme Specification",
    yjs_state_b64: "AQID",
    yjs_sv_b64: "AA==",
    plain_text:
      "Kumiro Unified Light Theme Specification\n\n1. Single canonical token source in packages/brand/src/tokens.css.\n2. Explicit light color-scheme across Landing, Console, Admin, Email, and Offline surfaces.\n3. Active collaborative leases and cursor awareness.",
    version: 3,
    updated_by_type: "employee",
    updated_by_id: EMP_CLAUDE_ID,
    created_at: ISO_NOW,
    updated_at: ISO_NOW,
    cursors: [
      {
        doc_id: "doc_demo_01",
        org_id: ORG_ID,
        room_id: ROOM_ID,
        actor_type: "human",
        actor_id: USER_ID,
        display_name: "Alex Demo",
        color: brandThemes.light.accent,
        anchor: 12,
        head: 12,
        status: "editing",
        updated_at: ISO_NOW,
      },
      {
        doc_id: "doc_demo_01",
        org_id: ORG_ID,
        room_id: ROOM_ID,
        actor_type: "employee",
        actor_id: EMP_CLAUDE_ID,
        display_name: "Claude Architect",
        color: brandThemes.light.violet,
        anchor: 64,
        head: 64,
        status: "viewing",
        updated_at: ISO_NOW,
      },
    ],
  };

  const collabArtifacts = [
    {
      id: "art_doc_demo_01",
      org_id: ORG_ID,
      room_id: ROOM_ID,
      kind: "doc",
      title: "Light Theme Rollout Runbook",
      doc_id: "doc_demo_01",
      content: {
        markdown: "Verify token contrast, meta theme-color, and zero overflow across viewports.",
      },
      r2_key: null,
      mime_type: null,
      byte_size: null,
      sha256: null,
      linked_pr_url: null,
      review_status: "in_review",
      current_version: 2,
      created_by_type: "human",
      created_by_id: USER_ID,
      created_at: ISO_NOW,
      updated_at: ISO_NOW,
    },
    {
      id: "art_board_demo_02",
      org_id: ORG_ID,
      room_id: ROOM_ID,
      kind: "board",
      title: "Design QA Checklist Board",
      doc_id: null,
      content: {
        columns: [
          {
            id: "todo",
            title: "Queued",
            cards: [{ id: "c1", title: "Capture 390px mobile screens" }],
          },
          {
            id: "done",
            title: "Completed",
            cards: [{ id: "c2", title: "Audit WCAG 2.1 AA pairs" }],
          },
        ],
      },
      r2_key: null,
      mime_type: null,
      byte_size: null,
      sha256: null,
      linked_pr_url: null,
      review_status: "approved",
      current_version: 1,
      created_by_type: "employee",
      created_by_id: EMP_CODEX_ID,
      created_at: ISO_NOW,
      updated_at: ISO_NOW,
    },
    {
      id: "art_code_demo_03",
      org_id: ORG_ID,
      room_id: ROOM_ID,
      kind: "code",
      title: "Brand Token Patch",
      doc_id: null,
      content: {
        file_path: "packages/brand/src/tokens.css",
        diff: sampleDiff,
      },
      r2_key: null,
      mime_type: null,
      byte_size: null,
      sha256: null,
      linked_pr_url: "https://github.com/kumiro-example/platform/pull/142",
      review_status: "in_review",
      current_version: 2,
      created_by_type: "employee",
      created_by_id: EMP_CODEX_ID,
      created_at: ISO_NOW,
      updated_at: ISO_NOW,
    },
  ];

  const directoryProfiles = [
    {
      id: "dir_demo_claude",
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
      id: "dir_demo_codex",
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
      endpoint_url: "https://agents.kumiro.example/codex",
    },
    {
      id: "dir_demo_gemini",
      org_id: ORG_ID,
      slug: "gemini-reviewer",
      display_name: "Gemini Reviewer",
      provider: "google",
      logo_slug: "gemini",
      transport_mode: "hosted_runner",
      skills: ["accessibility", "qa"],
      tools: ["room_memory_search"],
      est_cost_per_1k_cents: 8,
      status: "active",
      endpoint_url: null,
    },
  ];

  const schedules = [
    {
      id: "sch_demo_01",
      org_id: ORG_ID,
      room_id: ROOM_ID,
      name: "Daily Standup & Lease Summary",
      cron_expr: "0 9 * * 1-5",
      action_kind: "standup_digest",
      prompt: "Summarize completed room tasks, active file leases, and blocked dependencies.",
      max_cost_cents: 50,
      enabled: true,
      last_run_at: "2026-12-15T09:00:00.000Z",
      next_run_at: "2026-12-17T09:00:00.000Z",
      created_by: USER_ID,
      created_at: ISO_NOW,
      updated_at: ISO_NOW,
    },
    {
      id: "sch_demo_02",
      org_id: ORG_ID,
      room_id: ROOM_ID,
      name: "Weekly Cost & Token Audit",
      cron_expr: "0 10 * * 1",
      action_kind: "weekly_report",
      prompt: "Compile room budget utilization and approval gate metrics.",
      max_cost_cents: 75,
      enabled: true,
      last_run_at: null,
      next_run_at: "2026-12-21T10:00:00.000Z",
      created_by: USER_ID,
      created_at: ISO_NOW,
      updated_at: ISO_NOW,
    },
  ];

  const v7ArtifactVersion = {
    version: 1,
    seq: 1,
    actor_id: EMP_CLAUDE_ID,
    sha256: "b".repeat(64),
    approved_by: null,
    review: null,
  };

  const v7Artifact = {
    id: ART_V7_ID,
    title: "Unified Light Theme Design Brief",
    type: "document",
    seq: 1,
    canonical_version: 1,
    approved_version: null,
    regions: [
      { id: "reg_demo_01", text: "Warm paper surfaces with electric indigo primary accents." },
    ],
    proposals: [],
    versions: [v7ArtifactVersion],
  };

  return {
    rooms,
    employees,
    tasks,
    taskDetailWithPr,
    sampleDiff,
    roomEvents,
    memoryEntries,
    collabDoc,
    collabArtifacts,
    directoryProfiles,
    schedules,
    v7Artifact,
    v7ArtifactVersion,
    builtinPacks,
  };
}

async function installApiMocks(page, originUrl, mocks, stateCtrl) {
  await page.routeWebSocket(/\/socket/, (ws) => {
    ws.onMessage(() => {
      ws.send(
        JSON.stringify({
          v: 1,
          type: "session.ready",
          seq: 3,
          data: { user_id: USER_ID, actor_type: "human" },
        }),
      );
    });
  });

  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === originUrl) {
      return await route.continue();
    }

    if (stateCtrl.offlineMode) {
      return await route.abort("internetdisconnected");
    }

    const path = url.pathname;
    const method = req.method();
    const corsHeaders = {
      "access-control-allow-origin": originUrl,
      "access-control-allow-credentials": "true",
      "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      "access-control-allow-headers": "content-type,authorization,x-idempotency-key,x-csrf-token",
    };

    if (method === "OPTIONS") {
      return await route.fulfill({ status: 204, headers: corsHeaders });
    }

    const respond = (body, status = 200, extraHeaders = {}) =>
      route.fulfill({
        status,
        headers: { ...corsHeaders, ...extraHeaders },
        json: body,
      });

    // Public W8 status & changelog endpoints
    if (path === "/v1/status/public") {
      return await respond({
        overall_status: "operational",
        components: [
          {
            id: "api-gateway",
            slug: "api-gateway",
            name: "API Gateway",
            name_en: "API Gateway",
            description: "HTTPS REST, OAuth 2.1, and webhook ingress",
            status: "operational",
          },
          {
            id: "agent-runtime",
            slug: "agent-runtime",
            name: "Agent Runtime & Rooms",
            name_en: "Agent Runtime & Rooms",
            description: "Durable Object rooms, MCP mesh, and live WebSockets",
            status: "operational",
          },
          {
            id: "database-storage",
            slug: "database-storage",
            name: "Database & Storage",
            name_en: "Database & Storage",
            description: "D1 relational ledger, FTS5 search, and R2 artifacts",
            status: "operational",
          },
          {
            id: "webhooks-connectors",
            slug: "webhooks-connectors",
            name: "Webhooks & Connectors",
            name_en: "Webhooks & Connectors",
            description: "Outbound signed webhooks and Slack/GitHub bridges",
            status: "operational",
          },
          {
            id: "billing-auth",
            slug: "billing-auth",
            name: "Authentication & Billing",
            name_en: "Authentication & Billing",
            description: "Session verification, 2FA TOTP, and subscription metering",
            status: "operational",
          },
        ],
        active_incidents: [],
        recent_incidents: [
          {
            id: "inc_demo_resolved_01",
            title: "Scheduled D1 FTS5 index maintenance completed",
            severity: "maintenance",
            status: "resolved",
            summary:
              "Completed planned index compaction in 14 minutes with zero dropped room events.",
            affected_components: ["database-storage"],
            started_at: "2026-12-14T02:00:00.000Z",
            resolved_at: "2026-12-14T02:14:00.000Z",
            updated_at: "2026-12-14T02:14:00.000Z",
            updates: [
              {
                id: "upd_demo_01",
                status: "resolved",
                message: "All read/write latencies nominal following scheduled index compaction.",
                created_at: "2026-12-14T02:14:00.000Z",
              },
            ],
          },
        ],
        last_health_check_at: ISO_NOW,
      });
    }

    if (path.startsWith("/v1/changelog/public")) {
      return await respond({ entries: [] });
    }

    // MCP OAuth client verification
    if (path === "/oauth/mcp/client-info") {
      return await respond({
        client_id: url.searchParams.get("client_id") || "cli_demo",
        client_name: "Claude Code MCP Desktop",
        redirect_uri: url.searchParams.get("redirect_uri") || "http://127.0.0.1:54321/cb",
        verified: true,
      });
    }

    if (path === "/oauth/providers" || path === "/auth/providers") {
      return await respond({ providers: ["github", "google"], enabled: true });
    }

    // Classic flag-off billing endpoints
    if (path === "/billing/plans") {
      return await respond({
        plans: [
          {
            code: "free",
            tier: "free",
            name: "Free",
            interval: null,
            seat_based: false,
            min_seats: 1,
            max_seats: 1,
            trial_days: 0,
            available: true,
            price: { amount_cents: 0, currency: "USD" },
            limits: { rooms: 2, agents: 2 },
          },
          {
            code: "pro_monthly",
            tier: "pro",
            name: "Pro",
            interval: "month",
            seat_based: false,
            min_seats: 1,
            max_seats: 1,
            trial_days: 14,
            available: true,
            price: { amount_cents: 800, currency: "USD" },
            limits: { rooms: 20, agents: 10 },
          },
          {
            code: "team_monthly",
            tier: "team",
            name: "Team",
            interval: "month",
            seat_based: true,
            min_seats: 2,
            max_seats: 100,
            trial_days: 14,
            available: true,
            price: { amount_cents: 2000, currency: "USD" },
            limits: { rooms: 100, agents: 50 },
          },
        ],
      });
    }

    if (path === "/me/2fa/totp/status") {
      return await respond({ enabled: true, status: "active", confirmed_at: ISO_NOW });
    }

    if (path.endsWith("/bot-templates")) {
      return await respond({
        templates: [
          {
            id: "muse",
            name: "Muse Writer",
            category: "daily_work",
            tagline: "Drafts structured specs and release notes",
            description: "Collaborative document writer and thread summarizer.",
            defaultRole: "employee",
            recommendedScopes: ["room.read", "room.message.send"],
            defaultProtocol: "mcp",
            supportedProtocols: ["mcp", "a2a"],
            capabilities: ["markdown", "summaries"],
          },
        ],
      });
    }

    if (path.endsWith("/playbooks")) {
      return await respond({
        playbooks: [
          {
            id: "daily-standup-digest",
            name: "Daily Standup Digest",
            category: "daily_work",
            description: "Collect room updates and post action summary",
            recommendedTemplates: ["muse"],
            announcement: "Running Daily Standup Digest",
            steps: [],
          },
        ],
      });
    }

    // Admin API endpoints
    if (path.startsWith("/admin/")) {
      const sub = path.slice("/admin/".length);
      if (stateCtrl.adminDenied) {
        return await respond({ error: "Access denied" }, 403);
      }
      if (sub === "me") {
        return await respond({ permission: "platform.admin", email: "demo-owner@kumiro.example" });
      }
      if (sub === "overview") {
        return await respond({
          orgs: 12,
          rooms: 38,
          online_agents: 19,
          errors_24h: 1,
          tasks_by_state: { WORKING: 7, QUEUED: 5, REVIEW: 3, BLOCKED: 2, COMPLETED: 24 },
        });
      }
      if (sub === "w1/telemetry") {
        return await respond({
          total_requests: 18420,
          errors_5xx: 1,
          do_busy: 0,
          max_latency_ms: 142,
          p95_latency_ms: 38,
          metrics: [
            {
              route_group: "orgs.rooms",
              request_count: 11240,
              error_5xx_count: 0,
              do_busy_count: 0,
              queue_depth: 1,
              max_latency_ms: 94,
              p95_latency_ms: 29,
            },
            {
              route_group: "mcp.rpc",
              request_count: 7180,
              error_5xx_count: 1,
              do_busy_count: 0,
              queue_depth: 2,
              max_latency_ms: 142,
              p95_latency_ms: 44,
            },
          ],
          webhooks: [
            {
              id: "awh_demo_01",
              name: "Ops Pager Webhook",
              min_5xx_per_min: 5,
              min_p95_ms: 800,
              enabled: true,
              last_fired_at: ISO_NOW,
            },
          ],
        });
      }
      if (sub === "w1/rate-limits") {
        return await respond({
          policies: [
            {
              id: "rlp_demo_01",
              scope_type: "org",
              scope_id: ORG_ID,
              rpm_limit: 600,
              burst_limit: 120,
              blocked_until: "",
            },
          ],
          events: [
            {
              window_key: "2026-12-16T04:59",
              scope_type: "ip",
              scope_id: "ip_hash_demo_01",
              hits: 128,
              blocked_hits: 2,
              updated_at: ISO_NOW,
            },
          ],
        });
      }
      if (sub === "orgs") {
        return await respond({
          items: [
            { id: "org_demo_01", name: "Kumiro Demo Workspace", locked: false },
            { id: ORG_ID, name: "Kumiro Enterprise Sandbox", locked: false },
          ],
        });
      }
      if (sub === "orgs/org_demo_01" || sub === `orgs/${ORG_ID}`) {
        const targetId = sub.slice("orgs/".length);
        return await respond({
          id: targetId,
          name: "Kumiro Demo Workspace",
          locked: false,
          flags: { signup: true, memory: true, dag: true },
        });
      }
      if (sub === "agents") {
        return await respond({
          items: [
            {
              id: EMP_CLAUDE_ID,
              display_name: "Claude Architect",
              org_id: "org_demo_01",
              status: "online",
              last_seen_at: ISO_NOW,
              cooldown_until: "",
            },
            {
              id: EMP_CODEX_ID,
              display_name: "Codex Builder",
              org_id: "org_demo_01",
              status: "working",
              last_seen_at: ISO_NOW,
              cooldown_until: "",
            },
          ],
        });
      }
      if (sub === "tasks") {
        return await respond({
          items: [
            {
              id: "tsk_demo_blocked_03",
              title: "Deploy billing webhook",
              org_id: "org_demo_01",
              state: "BLOCKED",
              reason: "upstream_dependency_pending",
              updated_at: ISO_NOW,
            },
            {
              id: "tsk_demo_handoff_05",
              title: "Verify migration 0115 checksums",
              org_id: "org_demo_01",
              state: "REVIEW",
              reason: "awaiting_human_approver",
              updated_at: ISO_NOW,
            },
          ],
        });
      }
      if (sub === "leases") {
        return await respond({
          items: [
            {
              id: "lse_demo_01",
              org_id: "org_demo_01",
              task_id: "tsk_demo_working_02",
              employee_id: EMP_CODEX_ID,
              expires_at: "2026-12-16T05:30:00.000Z",
            },
          ],
        });
      }
      if (sub === "github") {
        return await respond({
          items: [
            {
              id: "gh_demo_01",
              repo_full_name: "kumiro-example/platform",
              org_id: "org_demo_01",
              installation_id: "900100",
              last_delivery_at: ISO_NOW,
              signature_errors_24h: 0,
            },
          ],
        });
      }
      if (sub === "waitlist") {
        return await respond({
          items: [
            {
              id: "wl_demo_01",
              company: "Kumiro Design Studio",
              status: "pending",
              created_at: ISO_NOW,
            },
            {
              id: "wl_demo_02",
              company: "Sakura Commerce Labs",
              status: "approved",
              created_at: ISO_NOW,
            },
          ],
        });
      }
      if (sub.startsWith("audit")) {
        return await respond({
          items: [
            {
              id: "adm_aud_01",
              action: "org.flags.updated",
              org_id: "org_demo_01",
              actor: "platform_admin",
              created_at: ISO_NOW,
            },
            {
              id: "adm_aud_02",
              action: "waitlist.approved",
              org_id: "org_demo_01",
              actor: "platform_admin",
              created_at: ISO_NOW,
            },
          ],
        });
      }
      if (sub === "flags") {
        return await respond({
          items: [
            { org_id: "org_demo_01", signup: true, memory: true, dag: true },
            { org_id: ORG_ID, signup: true, memory: true, dag: false },
          ],
        });
      }
      if (sub === "w7/analytics/funnel") {
        return await respond({
          stages: [
            { stage: "signup_completed", unique_orgs: 42, count: 48 },
            { stage: "first_room_created", unique_orgs: 37, count: 61 },
            { stage: "first_agent_connected", unique_orgs: 31, count: 54 },
            { stage: "trial_started", unique_orgs: 14, count: 14 },
            { stage: "subscription_paid", unique_orgs: 9, count: 11 },
          ],
        });
      }
      if (sub.startsWith("w7/orgs/")) {
        const targetOrg = decodeURIComponent(sub.slice("w7/orgs/".length));
        return await respond({
          org_id: targetOrg,
          subscription: {
            plan_code: "team",
            status: "active",
            seat_quantity: 5,
          },
          meters: {
            agent_messages: 1420,
            tasks_completed: 64,
            runner_minutes: 88,
            storage_bytes: 524288,
            packs_installed: 3,
            integrations_active: 4,
          },
          invoices: [
            {
              id: "inv_demo_team_01",
              dodo_invoice_id: "dodo_inv_demo_01",
              amount_cents: 10000,
              status: "paid",
              created_at: ISO_NOW,
            },
          ],
          abuse_lock: { locked: false, reason: "" },
          refund_notes: [
            {
              id: "rfn_demo_01",
              invoice_id: "inv_demo_pro_00",
              dodo_reference: "dodo_ref_demo_14d",
              amount_cents: 800,
              reason: "14-day first-payment refund policy sample",
              created_at: ISO_NOW,
            },
          ],
        });
      }
      return await respond({ items: [] });
    }

    // Console /orgs/* endpoints
    if (path.startsWith("/orgs/")) {
      if (path.endsWith("/me")) {
        return await respond({
          user_id: USER_ID,
          display_name: "Alex Demo",
          session_id: "hs_r15_demo",
          expires_at: ISO_FUTURE,
          organization: WORKSPACE_PRIMARY,
          owner: true,
          permissions: ["organization.policy.manage", "room.read", "task.create"],
        });
      }

      if (path.endsWith("/notifications")) {
        return await respond([
          {
            id: "ntf_demo_01",
            title: "PR 142 ready for review",
            body: "Codex Builder submitted Unified Light Theme Tokens.",
            time: "2m ago",
            href: "/app/prs",
            read: false,
          },
        ]);
      }

      if (path.endsWith("/pwa/status")) {
        return await respond({
          ok: true,
          enabled: true,
          push_supported: true,
          vapidConfigured: true,
          vapid_public_key: "BEl6 placeholder_vapid_key_demo",
          subscribed: false,
          pushCount: 0,
        });
      }

      if (path.includes("/push/subscriptions")) {
        return await respond({ ok: true, subscriptions: [], items: [] });
      }

      if (path.endsWith("/rooms")) {
        return await respond({ items: mocks.rooms, next_cursor: null });
      }

      if (path.endsWith(`/rooms/${ROOM_ID}`)) {
        return await respond({
          room: mocks.rooms[0],
          head_seq: 3,
          members: [
            {
              employee_id: EMP_CLAUDE_ID,
              display_name: "Claude Architect",
              status: "active",
              joined_at: ISO_NOW,
            },
            {
              employee_id: EMP_CODEX_ID,
              display_name: "Codex Builder",
              status: "active",
              joined_at: ISO_NOW,
            },
          ],
          presence: [
            {
              employee_id: EMP_CLAUDE_ID,
              state: "online",
              active_work_count: 1,
              last_heartbeat_at: ISO_NOW,
            },
            {
              employee_id: EMP_CODEX_ID,
              state: "online",
              active_work_count: 1,
              last_heartbeat_at: ISO_NOW,
            },
          ],
          task_counts: [
            { state: "QUEUED", n: 1 },
            { state: "WORKING", n: 1 },
            { state: "BLOCKED", n: 1 },
            { state: "COMPLETED", n: 1 },
          ],
          deliveries: [
            {
              seq: 3,
              event_id: "evt_demo_03",
              employee_id: EMP_CLAUDE_ID,
              status: "seen",
              updated_at: ISO_NOW,
            },
          ],
        });
      }

      if (path.endsWith(`/rooms/${ROOM_ID}/events`)) {
        return await respond({ head_seq: 3, events: mocks.roomEvents });
      }

      if (path.endsWith(`/rooms/${ROOM_ID}/memory`)) {
        return await respond({
          entries: mocks.memoryEntries,
          notes: mocks.memoryEntries.map((m, idx) => ({
            id: `note_demo_${idx + 1}`,
            kind: "decision",
            body: `${m.key}: ${m.value}`,
            superseded_by: null,
          })),
        });
      }

      if (path.endsWith("/leases")) {
        return await respond({
          leases: [
            {
              lease_id: "lse_demo_01",
              room_id: ROOM_ID,
              employee_id: EMP_CODEX_ID,
              employee_name: "Codex Builder",
              paths: ["packages/brand/src/tokens.css"],
              expires_at: "2026-12-16T05:45:00.000Z",
            },
          ],
        });
      }

      if (path.endsWith("/ops/board")) {
        return await respond({
          tasks: [
            {
              task_id: "tsk_demo_queued_01",
              title: "Index workspace FTS5 search",
              status: "QUEUED",
              assignee_id: EMP_CLAUDE_ID,
              blocked_by: [],
            },
            {
              task_id: "tsk_demo_working_02",
              title: "Verify light theme contrast",
              status: "WORKING",
              assignee_id: EMP_CODEX_ID,
              blocked_by: [],
            },
            {
              task_id: "tsk_demo_blocked_03",
              title: "Deploy billing webhook (Paused: awaiting migration)",
              status: "BLOCKED",
              assignee_id: EMP_CLAUDE_ID,
              blocked_by: ["tsk_demo_queued_01", "tsk_demo_working_02"],
            },
            {
              task_id: "tsk_demo_done_04",
              title: "Ship W8 light email templates",
              status: "COMPLETED",
              assignee_id: EMP_GEMINI_ID,
              blocked_by: [],
            },
          ],
          next_offset: null,
        });
      }

      if (path.endsWith("/ops/artifacts")) {
        return await respond({ artifacts: [mocks.v7Artifact] });
      }
      if (path.endsWith(`/ops/artifacts/${ART_V7_ID}`)) {
        return await respond({ artifact: mocks.v7Artifact });
      }
      if (path.endsWith(`/ops/artifacts/${ART_V7_ID}/versions/1`)) {
        return await respond({
          version: mocks.v7ArtifactVersion,
          regions: mocks.v7Artifact.regions,
          type: mocks.v7Artifact.type,
          title: mocks.v7Artifact.title,
        });
      }

      if (path.endsWith("/tasks") && method === "GET") {
        if (stateCtrl.tasksMode === "loading") {
          await new Promise((resolveHold) => {
            stateCtrl.releaseLoadingQueue.push(resolveHold);
          });
          return await respond({ items: mocks.tasks, next_cursor: null });
        }
        if (stateCtrl.tasksMode === "empty") {
          return await respond({ items: [], next_cursor: null });
        }
        if (stateCtrl.tasksMode === "error") {
          return await respond(
            {
              error: {
                code: "INTERNAL_ERROR",
                message: "Temporary upstream failure.",
              },
            },
            500,
          );
        }
        return await respond({ items: mocks.tasks, next_cursor: null });
      }

      if (path.includes("/tasks/") && path.endsWith("/commands") && method === "POST") {
        if (stateCtrl.taskCommandError) {
          return await respond(
            {
              error: {
                code: "INTERNAL_ERROR",
                message: "Temporary upstream failure.",
              },
            },
            500,
          );
        }
        return await respond({
          task_id: "tsk_demo_queued_01",
          state: "DELIVERED",
          duplicate: false,
        });
      }

      if (path.includes("/tasks/") && path.endsWith("/graph")) {
        return await respond({
          nodes: [
            { id: "tsk_demo_queued_01", key: "schema", title: "Schema Check", state: "COMPLETED" },
            {
              id: "tsk_demo_blocked_03",
              key: "deploy",
              title: "Webhook Cutover",
              state: "BLOCKED",
            },
          ],
          edges: [{ from: "tsk_demo_queued_01", to: "tsk_demo_blocked_03" }],
        });
      }

      if (path.match(/\/tasks\/tsk_[^/]+$/)) {
        return await respond(mocks.taskDetailWithPr);
      }

      if (path.endsWith(`/artifacts/${ART_PR_ID}`)) {
        return await route.fulfill({
          status: 200,
          headers: {
            ...corsHeaders,
            "content-type": "text/plain; charset=utf-8",
            "x-checksum-sha256": mocks.taskDetailWithPr.task.artifact_handoff.sha256,
          },
          body: mocks.sampleDiff,
        });
      }

      if (path.endsWith("/employees") && method === "GET") {
        return await respond({ items: mocks.employees, next_cursor: null });
      }

      if (path.match(/\/employees\/emp_[^/]+\/sessions$/)) {
        return await respond({
          sessions: [
            {
              id: "ags_demo_01",
              issued_at: ISO_NOW,
              expires_at: ISO_FUTURE,
            },
          ],
        });
      }

      if (path.match(/\/employees\/emp_[^/]+\/reset-breaker$/) && method === "POST") {
        return await respond({ ok: true });
      }

      if (path.match(/\/employees\/emp_[^/]+$/)) {
        return await respond({
          id: EMP_CLAUDE_ID,
          display_name: "Claude Architect",
          status: "active",
          permissions: ["room.read", "room.message.send", "task.read", "task.accept"],
          created_at: ISO_NOW,
        });
      }

      if (path.endsWith("/join-codes")) {
        return await respond({ code: "join_demo_placeholder_10m", expires_at: ISO_FUTURE });
      }

      // W1 Audit & Privacy & Settings
      if (path.endsWith("/immutable-audit")) {
        return await respond({
          chain_valid: true,
          items: [
            {
              id: "aud_demo_01",
              org_id: ORG_ID,
              seq: 1,
              prev_hash: "0".repeat(64),
              entry_hash: "a".repeat(64),
              actor_type: "human",
              actor_id: "Alex Demo",
              category: "auth.login",
              action: "oauth.session.established",
              target_type: "session",
              target_id: "hs_r15_demo",
              metadata_json: "{}",
              created_at: ISO_NOW,
            },
            {
              id: "aud_demo_02",
              org_id: ORG_ID,
              seq: 2,
              prev_hash: "a".repeat(64),
              entry_hash: "c".repeat(64),
              actor_type: "employee",
              actor_id: "Codex Builder",
              category: "role.change",
              action: "lease.acquired",
              target_type: "path",
              target_id: "packages/brand/src/tokens.css",
              metadata_json: "{}",
              created_at: ISO_NOW,
            },
          ],
          events: [
            {
              id: "aud_demo_01",
              org_id: ORG_ID,
              seq: 1,
              prev_hash: "0".repeat(64),
              entry_hash: "a".repeat(64),
              actor_type: "human",
              actor_id: "Alex Demo",
              category: "auth.login",
              action: "oauth.session.established",
              target_type: "session",
              target_id: "hs_r15_demo",
              metadata_json: "{}",
              created_at: ISO_NOW,
            },
          ],
        });
      }

      if (path.endsWith("/audit")) {
        return await respond({ entries: [] });
      }

      if (path.endsWith("/privacy/retention")) {
        return await respond({
          org_id: ORG_ID,
          message_retention_days: 365,
          audit_retention_days: 365,
          deletion_requested_at: null,
          deletion_scheduled_for: null,
          deletion_cancelled_at: null,
        });
      }

      if (path.endsWith("/privacy/exports")) {
        return await respond({
          exports: [
            {
              id: "exp_demo_01",
              org_id: ORG_ID,
              status: "completed",
              format: "json",
              byte_size: 18432,
              created_at: ISO_NOW,
            },
          ],
        });
      }

      if (path.endsWith("/github/repos")) {
        return await respond({
          repositories: [
            {
              repo_full_name: "kumiro-example/platform",
              installation_id: "900100",
              default_branch: "main",
              installation_revoked: 0,
            },
          ],
        });
      }

      // W2 Runtime
      if (path.endsWith("/agent-directory")) {
        return await respond({
          profiles: mocks.directoryProfiles,
          items: mocks.directoryProfiles,
          total: mocks.directoryProfiles.length,
        });
      }
      if (path.endsWith("/dag-plans")) {
        return await respond({ plans: [] });
      }
      if (path.endsWith("/cost/budgets")) {
        return await respond({
          budgets: [
            {
              id: "bud_demo_01",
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
              updated_at: ISO_NOW,
            },
          ],
        });
      }
      if (path.endsWith("/cost/report")) {
        return await respond({
          entries: [
            {
              id: "led_demo_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              task_id: "tsk_demo_working_02",
              employee_id: EMP_CLAUDE_ID,
              provider: "anthropic",
              model: "claude-sonnet",
              estimated_cents: 50,
              actual_cents: 42,
              input_tokens: 2100,
              output_tokens: 840,
              created_at: ISO_NOW,
            },
          ],
        });
      }
      if (path.endsWith("/risky-approvals")) {
        return await respond({
          approvals: [
            {
              id: "rsk_demo_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              task_id: "tsk_demo_working_02",
              action_kind: "external_send",
              target: "Dispatch release summary to signed webhook",
              payload_json: "{}",
              estimated_cost_cents: 25,
              requested_by_type: "employee",
              requested_by_id: EMP_CLAUDE_ID,
              status: "pending",
              channel: "console",
              decision_note: null,
              decided_by: null,
              decided_at: null,
              expires_at: ISO_FUTURE,
              created_at: ISO_NOW,
            },
          ],
        });
      }
      if (path.endsWith("/schedules")) {
        return await respond({ schedules: mocks.schedules });
      }

      // W3 Collab
      if (path.endsWith("/collab/docs")) {
        return await respond({ docs: [mocks.collabDoc] });
      }
      if (path.endsWith("/collab/docs/doc_demo_01")) {
        return await respond({ doc: mocks.collabDoc, cursors: mocks.collabDoc.cursors });
      }
      if (path.endsWith("/collab/docs/doc_demo_01/versions")) {
        return await respond({
          versions: [
            {
              id: "snap_demo_01",
              doc_id: "doc_demo_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              version: 2,
              yjs_state_b64: "AQ==",
              plain_text: "Previous v2 draft",
              actor_type: "human",
              actor_id: USER_ID,
              restored_from_version: null,
              created_at: ISO_NOW,
            },
          ],
        });
      }
      if (path.endsWith("/collab/docs/doc_demo_01/awareness")) {
        return await respond({ cursors: mocks.collabDoc.cursors });
      }
      if (path.endsWith("/collab/artifacts")) {
        return await respond({ artifacts: mocks.collabArtifacts });
      }
      if (path.match(/\/collab\/artifacts\/art_[^/]+$/)) {
        const id = path.split("/").at(-1);
        const found =
          mocks.collabArtifacts.find((item) => item.id === id) || mocks.collabArtifacts[0];
        return await respond({
          artifact: found,
          reviews: [],
          comments: [
            {
              id: "cmt_demo_01",
              artifact_id: found.id,
              org_id: ORG_ID,
              room_id: ROOM_ID,
              anchor_kind: "line",
              anchor_ref: "L8",
              body: "Confirmed WCAG AA >= 4.5:1 across all light surfaces.",
              resolved: false,
              resolved_by: null,
              resolved_at: null,
              author_type: "employee",
              author_id: EMP_CLAUDE_ID,
              created_at: ISO_NOW,
              updated_at: ISO_NOW,
            },
          ],
        });
      }
      if (path.endsWith("/collab/shares")) {
        return await respond({ shares: [] });
      }
      if (path.endsWith("/threads")) {
        return await respond({
          threads: [
            {
              id: "thr_demo_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              root_event_seq: 2,
              title: "Unified Light Theme Token Review",
              linked_task_id: "tsk_demo_working_02",
              summary_text:
                "Team aligned on warm paper canvas and electric indigo primary actions.",
              summarized_at: ISO_NOW,
              message_count: 2,
              created_by_type: "human",
              created_by_id: USER_ID,
              created_at: ISO_NOW,
              updated_at: ISO_NOW,
              messages: [],
            },
          ],
        });
      }
      if (path.endsWith("/threads/thr_demo_01")) {
        return await respond({
          thread: {
            id: "thr_demo_01",
            org_id: ORG_ID,
            room_id: ROOM_ID,
            root_event_seq: 2,
            title: "Unified Light Theme Token Review",
            linked_task_id: "tsk_demo_working_02",
            summary_text: "Team aligned on warm paper canvas and electric indigo primary actions.",
            summarized_at: ISO_NOW,
            message_count: 2,
            created_by_type: "human",
            created_by_id: USER_ID,
            created_at: ISO_NOW,
            updated_at: ISO_NOW,
          },
          messages: [
            {
              id: "tmsg_demo_01",
              thread_id: "thr_demo_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              author_type: "human",
              author_id: USER_ID,
              body: "Confirming all 3 surfaces share packages/brand/src/tokens.css.",
              created_at: ISO_NOW,
            },
            {
              id: "tmsg_demo_02",
              thread_id: "thr_demo_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              author_type: "employee",
              author_id: EMP_CLAUDE_ID,
              body: "Verified: 0 hardcoded color literals remain outside brand tokens.",
              created_at: ISO_NOW,
            },
          ],
        });
      }

      // W4 Packs Gallery
      if (path.endsWith("/packs") && !path.includes("/rooms/")) {
        return await respond({ ok: true, packs: mocks.builtinPacks });
      }
      if (path.includes("/rooms/") && path.endsWith("/packs")) {
        return await respond({ ok: true, installations: [], step_runs: [] });
      }

      // W5 Integrations & Marketplace
      if (path.endsWith("/chat-connectors")) {
        return await respond({
          ok: true,
          connectors: [
            {
              id: "chat_demo_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              employee_id: EMP_CLAUDE_ID,
              channel: "slack",
              external_target_id: "channel-ops-alerts",
              secret_hint: "****demo",
              wake_policy: "allowlist",
              sender_allowlist: ["u_demo_01"],
              status: "active",
              created_by: USER_ID,
              created_at: ISO_NOW,
              updated_at: ISO_NOW,
            },
          ],
        });
      }
      if (path.endsWith("/tool-connectors")) {
        return await respond({
          ok: true,
          connectors: [
            {
              id: "tool_demo_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              provider: "github",
              mode: "read_write",
              target_ref: "kumiro-example/platform",
              secret_hint: "****gh01",
              status: "active",
              created_by: USER_ID,
              created_at: ISO_NOW,
              updated_at: ISO_NOW,
            },
          ],
        });
      }
      if (path.endsWith("/webhooks")) {
        return await respond({
          ok: true,
          webhooks: [
            {
              id: "wh_demo_01",
              org_id: ORG_ID,
              name: "Release Dispatch Hook",
              target_url: "https://hooks.kumiro.example/v1/dispatch",
              secret_hint: "****wh01",
              events: ["room.message", "task.updated"],
              status: "active",
              created_by: USER_ID,
              created_at: ISO_NOW,
              updated_at: ISO_NOW,
            },
          ],
        });
      }
      if (path.endsWith("/marketplace/listings")) {
        return await respond({
          ok: true,
          listings: [
            {
              id: "mkt_demo_01",
              publisher_org_id: ORG_ID,
              publisher_user_id: USER_ID,
              slug: "pr-security-reviewer",
              kind: "agent",
              name: "PR Security & Light A11y Reviewer",
              summary: "Automated diff audit, lease verification, and WCAG contrast checklist.",
              version: "1.2.0",
              moderation_status: "approved",
              price_cents: 0,
              install_count: 42,
              rating_avg: 4.9,
              rating_count: 12,
              created_at: ISO_NOW,
              updated_at: ISO_NOW,
            },
            {
              id: "mkt_demo_02",
              publisher_org_id: ORG_ID,
              publisher_user_id: USER_ID,
              slug: "localization-pack-pro",
              kind: "pack",
              name: "Tri-Locale Docs & Changelog Pack",
              summary: "Coordinated EN/VI/JA terminology and release notes workflow.",
              version: "1.0.0",
              moderation_status: "approved",
              price_cents: 0,
              install_count: 29,
              rating_avg: 4.8,
              rating_count: 8,
              created_at: ISO_NOW,
              updated_at: ISO_NOW,
            },
          ],
        });
      }

      // Classic Billing (Flag-off) & W7 Commercial
      if (path.endsWith("/billing")) {
        return await respond({
          billing_enabled: true,
          can_manage: true,
          plan: {
            code: "pro_monthly",
            tier: "pro",
            status: "active",
            seats: 1,
            current_period_end: "2027-01-16T00:00:00.000Z",
            grace_until: null,
          },
          usage: {
            rooms_used: 2,
            agents_connected: 3,
          },
        });
      }

      if (path.endsWith("/metering")) {
        return await respond({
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
        });
      }

      if (path.endsWith("/billing/v2")) {
        return await respond({
          subscription: {
            org_id: ORG_ID,
            dodo_subscription_id: "sub_demo_pro_01",
            plan_code: "pro",
            billing_interval: "monthly",
            seat_quantity: 1,
            status: "active",
            dunning_attempt: 0,
            cancel_at_period_end: false,
          },
          invoices: [
            {
              id: "inv_demo_01",
              org_id: ORG_ID,
              dodo_invoice_id: "dodo_inv_demo_01",
              plan_code: "pro",
              billing_interval: "monthly",
              seat_quantity: 1,
              amount_cents: 800,
              currency: "USD",
              status: "paid",
              reason: "subscription",
              refunded_cents: 0,
              created_at: "2026-12-15T00:00:00.000Z",
            },
          ],
        });
      }

      if (path.endsWith("/team/v2")) {
        return await respond({
          members: [
            {
              id: "rb_demo_owner",
              org_id: ORG_ID,
              user_id: USER_ID,
              role: "owner",
              room_scope: [],
              granted_by: USER_ID,
              status: "active",
              created_at: ISO_NOW,
              updated_at: ISO_NOW,
            },
            {
              id: "rb_demo_reviewer",
              org_id: ORG_ID,
              user_id: "usr_" + "2".repeat(32),
              role: "admin",
              room_scope: [ROOM_ID],
              granted_by: USER_ID,
              status: "active",
              created_at: ISO_NOW,
              updated_at: ISO_NOW,
            },
          ],
          groups: [
            {
              id: "grp_demo_01",
              org_id: ORG_ID,
              name: "Release Approvers",
              role: "admin",
              member_count: 2,
              created_at: ISO_NOW,
            },
          ],
          pending_ownership_transfers: [],
        });
      }

      if (path.endsWith("/enterprise/sso")) {
        return await respond({ sso: null });
      }
      if (path.endsWith("/enterprise/scim/tokens")) {
        return await respond({ tokens: [] });
      }
      if (path.endsWith("/enterprise/audit-exports")) {
        return await respond({ schedules: [] });
      }
      if (path.endsWith("/enterprise/residency")) {
        return await respond({
          org_id: ORG_ID,
          region: "auto",
          do_location_hint: "auto",
          r2_prefix: `orgs/${ORG_ID}/`,
        });
      }
      if (path.endsWith("/referrals")) {
        return await respond({
          codes: [
            {
              code: "KUMIRO-DEMO-2026",
              owner_org_id: ORG_ID,
              owner_user_id: USER_ID,
              kind: "referral",
              status: "active",
              created_at: ISO_NOW,
            },
          ],
          attributions: [
            {
              id: "attr_demo_01",
              code: "KUMIRO-DEMO-2026",
              referred_org_id: SECOND_ORG_ID,
              stage: "paid",
              reward_note: "Owner policy pending",
              payout_status: "recorded_only",
              created_at: ISO_NOW,
              updated_at: ISO_NOW,
            },
          ],
        });
      }

      return await respond({ ok: true, items: [], next_cursor: null, entries: [] });
    }

    return await respond({ ok: true, items: [] });
  });
}

async function assertLightAndNoOverflow(page, slug, viewportWidth) {
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready;
    }
  });

  const check = await page.evaluate((vw) => {
    const scrollWidth = document.documentElement.scrollWidth;
    const bodyBg = window.getComputedStyle(document.body).backgroundColor || "";
    const htmlBg = window.getComputedStyle(document.documentElement).backgroundColor || "";

    const parseChannels = (raw) => {
      const nums = (raw.match(/\d+(?:\.\d+)?/g) || []).map(Number);
      if (nums.length < 3) return null;
      const alpha = nums.length >= 4 ? nums[3] : 1;
      return { r: nums[0], g: nums[1], b: nums[2], alpha };
    };

    const parsedBody = parseChannels(bodyBg);
    const parsedHtml = parseChannels(htmlBg);
    const effective =
      parsedBody && parsedBody.alpha > 0
        ? parsedBody
        : parsedHtml && parsedHtml.alpha > 0
          ? parsedHtml
          : { r: 255, g: 255, b: 255, alpha: 1 };

    const rgbAvg = (effective.r + effective.g + effective.b) / 3;
    const offenders = [];
    if (scrollWidth > vw + 1) {
      for (const el of Array.from(document.querySelectorAll("*"))) {
        const rect = el.getBoundingClientRect();
        if (rect.right > vw + 1.5) {
          offenders.push({
            tag: el.tagName.toLowerCase(),
            cls: String(el.className || "").slice(0, 80),
            right: Math.round(rect.right),
          });
          if (offenders.length >= 5) break;
        }
      }
    }

    return {
      scrollWidth,
      bodyBg,
      htmlBg,
      rgbAvg: Math.round(rgbAvg * 100) / 100,
      offenders,
    };
  }, viewportWidth);

  if (check.scrollWidth > viewportWidth + 1) {
    throw new Error(
      `[OVERFLOW] ${slug} at ${viewportWidth}px: scrollWidth=${check.scrollWidth} > ${viewportWidth + 1} offenders=${JSON.stringify(check.offenders)}`,
    );
  }

  if (check.rgbAvg <= 220) {
    throw new Error(
      `[DARK_BG] ${slug} at ${viewportWidth}px: rgbAvg=${check.rgbAvg} <= 220 (body="${check.bodyBg}", html="${check.htmlBg}")`,
    );
  }

  return check;
}

function formatIndexMarkdown(records) {
  const sections = ["Landing", "Console", "Admin", "System"];
  const lines = [
    "# R15 Unified Light Theme Visual Evidence",
    "",
    `- **Viewports captured:** \`390x844\` (mobile) and \`1440x900\` (desktop)`,
    `- **Total unique screens/states:** ${records.length}`,
    `- **Total PNG files:** ${records.length * 2}`,
    `- **Automated assertions:** 0 dark backgrounds (all computed body RGB averages > 220) and 0 horizontal overflows (\`scrollWidth <= viewportWidth + 1\`)`,
    "",
  ];

  for (const section of sections) {
    const group = records.filter((r) => r.section === section);
    lines.push(`## ${section} (${group.length} screens / ${group.length * 2} PNGs)`);
    lines.push("");
    lines.push("| Screen | Route / State | 390px | 1440px | 390px Size | 1440px Size |");
    lines.push("| --- | --- | --- | --- | ---: | ---: |");
    for (const rec of group) {
      const f390 = `${rec.slug}-390.png`;
      const f1440 = `${rec.slug}-1440.png`;
      const kb390 = `${(rec.bytes390 / 1024).toFixed(1)} KB`;
      const kb1440 = `${(rec.bytes1440 / 1024).toFixed(1)} KB`;
      const safeRoute = rec.routeLabel.replaceAll("|", "\\|");
      lines.push(
        `| \`${rec.slug}\` | ${safeRoute} | [${f390}](./${f390}) | [${f1440}](./${f1440}) | ${kb390} | ${kb1440} |`,
      );
    }
    lines.push("");
  }

  const md = lines.join("\n");
  if (md.includes("\u00b7")) {
    throw new Error("Generated index.md must not contain the middle dot separator character.");
  }
  return md;
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  rmSync(TMP_BUILDS_ROOT, { recursive: true, force: true });
  mkdirSync(TMP_BUILDS_ROOT, { recursive: true });

  const dirs = {
    landingAll: join(TMP_BUILDS_ROOT, "landing-all"),
    consoleAll: join(TMP_BUILDS_ROOT, "console-all"),
    consoleV7: join(TMP_BUILDS_ROOT, "console-v7"),
    consoleFlagOff: join(TMP_BUILDS_ROOT, "console-flagoff"),
    adminAll: join(TMP_BUILDS_ROOT, "admin-all"),
  };

  const servers = [];
  let browser = null;

  try {
    // 1. Build all 5 required static bundles into /tmp/r15-builds/*
    runBuild("@ai-company/landing", dirs.landingAll, {
      VITE_BRAND_ENV: "local",
      VITE_SURFACE: "landing",
      VITE_W6_PERSONA_LANDING_ENABLED: "1",
      VITE_W8_DOCS_V2_ENABLED: "1",
      VITE_W8_PUBLIC_STATUS_ENABLED: "1",
    });

    runBuild("@ai-company/web", dirs.consoleAll, {
      VITE_BRAND_ENV: "local",
      VITE_SURFACE: "console",
      VITE_V7_UI_ENABLED: "0",
      VITE_W4_PACKS_ENABLED: "1",
      VITE_W4_PACKS_ENGINE_ENABLED: "1",
      VITE_W4_GALLERY_ENABLED: "1",
      VITE_W5_INTEGRATIONS_ENABLED: "1",
      VITE_W5_MARKETPLACE_ENABLED: "1",
      VITE_W6_CONSOLE_V2_ENABLED: "1",
      VITE_W6_PACK_ONBOARDING_ENABLED: "1",
      VITE_W6_PWA_PUSH_ENABLED: "1",
      VITE_W7_BILLING_V2_ENABLED: "1",
      VITE_W7_TEAM_RBAC_V2_ENABLED: "1",
      VITE_W7_ENTERPRISE_ENABLED: "1",
      VITE_W7_REFERRALS_ENABLED: "1",
    });

    runBuild("@ai-company/web", dirs.consoleV7, {
      VITE_BRAND_ENV: "local",
      VITE_SURFACE: "console",
      VITE_V7_UI_ENABLED: "1",
    });

    runBuild("@ai-company/web", dirs.consoleFlagOff, {
      VITE_BRAND_ENV: "local",
      VITE_SURFACE: "console",
      VITE_V7_UI_ENABLED: "0",
      VITE_W4_PACKS_ENABLED: "0",
      VITE_W4_PACKS_ENGINE_ENABLED: "0",
      VITE_W4_GALLERY_ENABLED: "0",
      VITE_W5_INTEGRATIONS_ENABLED: "0",
      VITE_W5_MARKETPLACE_ENABLED: "0",
      VITE_W6_CONSOLE_V2_ENABLED: "0",
      VITE_W6_PACK_ONBOARDING_ENABLED: "0",
      VITE_W7_BILLING_V2_ENABLED: "0",
      VITE_W7_TEAM_RBAC_V2_ENABLED: "0",
      VITE_W7_ENTERPRISE_ENABLED: "0",
      VITE_W7_REFERRALS_ENABLED: "0",
    });

    runBuild("@ai-company/admin", dirs.adminAll, {
      VITE_BRAND_ENV: "local",
      VITE_W7_ADMIN_OPS_ENABLED: "1",
    });

    // 2. Load Worker 404 HTML, W8 system email HTML, and brand tokens
    const helpers = await loadRuntimeHelpers();
    const res404 = await helpers
      .assetSurface("landing")
      .fetch(new Request("https://kumiro.dev/missing-r15-check"), {
        ASSETS: {
          fetch: async () => new Response("Not found", { status: 404 }),
        },
      });
    const landing404Html = await res404.text();
    const welcomeEmailHtml = helpers.renderSystemEmailTemplate("welcome", "en", {
      org_name: "Kumiro Demo Workspace",
      recipient_name: "Alex",
    }).html;

    const virtualLandingHtml = new Map([
      ["/__r15/landing-404.html", { status: 404, html: landing404Html }],
      ["/__r15/system-w8-email.html", { status: 200, html: welcomeEmailHtml }],
    ]);

    const srvLanding = await startStaticServer(dirs.landingAll, virtualLandingHtml);
    const srvConsoleAll = await startStaticServer(dirs.consoleAll);
    const srvConsoleV7 = await startStaticServer(dirs.consoleV7);
    const srvConsoleFlagOff = await startStaticServer(dirs.consoleFlagOff);
    const srvAdmin = await startStaticServer(dirs.adminAll);
    servers.push(
      srvLanding.server,
      srvConsoleAll.server,
      srvConsoleV7.server,
      srvConsoleFlagOff.server,
      srvAdmin.server,
    );

    const originBySurface = {
      landing: srvLanding.url,
      consoleAll: srvConsoleAll.url,
      consoleV7: srvConsoleV7.url,
      consoleFlagOff: srvConsoleFlagOff.url,
      admin: srvAdmin.url,
    };

    const mocks = buildConsoleMocks(helpers.themes, loadBuiltinPacks());

    // 3. Define every mandatory screen across Landing, Console, Admin, and System
    const screens = [
      // A. Landing (22 screens)
      {
        section: "Landing",
        slug: "landing-home",
        surface: "landing",
        path: "/",
        routeLabel: "`/` (Landing Home)",
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-pricing",
        surface: "landing",
        path: "/pricing",
        routeLabel: "`/pricing`",
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-docs",
        surface: "landing",
        path: "/docs",
        routeLabel: "`/docs` (W8 Docs Hub)",
        wait: async (page) => {
          await page.getByTestId("w8-docs-search").waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-docs-quickstarts",
        surface: "landing",
        path: "/docs/quickstarts",
        routeLabel: "`/docs/quickstarts` (Quickstarts section)",
        wait: async (page) => {
          await page.getByTestId("w8-docs-search").waitFor({ state: "visible" });
          await page.evaluate(() => {
            document
              .getElementById("quickstarts")
              ?.scrollIntoView({ block: "start", behavior: "instant" });
          });
        },
      },
      {
        section: "Landing",
        slug: "landing-docs-concepts",
        surface: "landing",
        path: "/docs/concepts",
        routeLabel: "`/docs/concepts` (Concepts section)",
        wait: async (page) => {
          await page.getByTestId("w8-docs-search").waitFor({ state: "visible" });
          await page.evaluate(() => {
            document
              .getElementById("concepts")
              ?.scrollIntoView({ block: "start", behavior: "instant" });
          });
        },
      },
      {
        section: "Landing",
        slug: "landing-docs-api-sdks",
        surface: "landing",
        path: "/docs/api-sdks",
        routeLabel: "`/docs/api-sdks` (API & SDKs section)",
        wait: async (page) => {
          await page.getByTestId("w8-docs-search").waitFor({ state: "visible" });
          await page.evaluate(() => {
            document
              .getElementById("api-sdks")
              ?.scrollIntoView({ block: "start", behavior: "instant" });
          });
        },
      },
      {
        section: "Landing",
        slug: "landing-security",
        surface: "landing",
        path: "/security",
        routeLabel: "`/security`",
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-changelog",
        surface: "landing",
        path: "/changelog",
        routeLabel: "`/changelog`",
        wait: async (page) => {
          await page.getByTestId("changelog-filter-feature").waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-support",
        surface: "landing",
        path: "/support",
        routeLabel: "`/support`",
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-status",
        surface: "landing",
        path: "/status",
        routeLabel: "`/status` (5 operational components + resolved incident)",
        wait: async (page) => {
          await page.getByTestId("status-component-api-gateway").waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-for-dev",
        surface: "landing",
        path: "/for/dev",
        routeLabel: "`/for/dev`",
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-for-creator",
        surface: "landing",
        path: "/for/creator",
        routeLabel: "`/for/creator`",
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-for-commerce",
        surface: "landing",
        path: "/for/commerce",
        routeLabel: "`/for/commerce`",
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-for-research",
        surface: "landing",
        path: "/for/research",
        routeLabel: "`/for/research`",
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-for-support",
        surface: "landing",
        path: "/for/support",
        routeLabel: "`/for/support`",
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-for-agency",
        surface: "landing",
        path: "/for/agency",
        routeLabel: "`/for/agency`",
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-privacy",
        surface: "landing",
        path: "/privacy",
        routeLabel: "`/privacy`",
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-terms",
        surface: "landing",
        path: "/terms",
        routeLabel: "`/terms`",
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-refund",
        surface: "landing",
        path: "/refund",
        routeLabel: "`/refund`",
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-legal-commerce",
        surface: "landing",
        path: "/legal/commerce",
        routeLabel: "`/legal/commerce`",
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-tokushoho",
        surface: "landing",
        path: "/tokushoho",
        routeLabel: "`/tokushoho` -> `/legal/commerce`",
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-404",
        surface: "landing",
        path: "/__r15/landing-404.html",
        routeLabel: "Worker `404` HTML via `assetSurface('landing').fetch(...)`",
        wait: async (page) => {
          await page.getByRole("heading", { name: "Page not found" }).waitFor({ state: "visible" });
        },
      },

      // B. Console (37 screens/states)
      {
        section: "Console",
        slug: "console-login",
        surface: "consoleAll",
        auth: false,
        path: "/app/login",
        routeLabel: "`/app/login` (Classic login)",
        wait: async (page) => {
          await page.getByRole("button", { name: /GitHub/i }).waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-v7-login",
        surface: "consoleV7",
        auth: false,
        path: "/app/login",
        routeLabel: "`/app/login` (V7 Studio login)",
        wait: async (page) => {
          await page.locator(".v7 [id='login']").waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-onboarding",
        surface: "consoleAll",
        auth: true,
        path: "/app/onboarding",
        routeLabel: "`/app/onboarding` (Classic onboarding)",
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-v7-connect",
        surface: "consoleV7",
        auth: true,
        path: `/app/rooms/${ROOM_ID}/connect`,
        routeLabel: "`/app/rooms/:roomId/connect` (V7 Studio agent picker)",
        wait: async (page) => {
          await page.locator("[id='connect'] .picker button").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-pack-onboarding",
        surface: "consoleAll",
        auth: true,
        path: "/app/onboarding-v2",
        routeLabel: "`/app/onboarding-v2` (W6 starter pack onboarding)",
        wait: async (page) => {
          await page
            .getByRole("button", { name: /Continue to Starter Pack/i })
            .waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-room-list",
        surface: "consoleAll",
        auth: true,
        path: "/app/hub",
        routeLabel: "`/app/hub` (Workspace Hub room list)",
        wait: async (page) => {
          await page
            .locator("main")
            .getByText("release-control")
            .first()
            .waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-room-chat",
        surface: "consoleAll",
        auth: true,
        path: `/app/rooms/${ROOM_ID}`,
        routeLabel: "`/app/rooms/:roomId` (Room live chat & agent presence)",
        wait: async (page) => {
          await page.getByText("Verified canonical tokens").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-v7-room",
        surface: "consoleV7",
        auth: true,
        path: `/app/rooms/${ROOM_ID}`,
        routeLabel: "`/app/rooms/:roomId` (V7 Studio unified room)",
        wait: async (page) => {
          await page.locator(".roster").waitFor({ state: "visible" });
          const enBtn = page.getByRole("button", { name: "EN", exact: true });
          if (await enBtn.isVisible()) {
            await enBtn.click();
          }
          await page.getByText("Claude Architect").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-room-board-blocked",
        surface: "consoleAll",
        auth: true,
        path: "/app/tasks",
        routeLabel:
          "`/app/tasks` Board (`QUEUED`, `WORKING`, `BLOCKED` with pause & dependency reason, `COMPLETED`)",
        wait: async (page, vp) => {
          await page.locator(".v8-board").first().waitFor({ state: "visible" });
          await page
            .getByText(/Deploy billing webhook/i)
            .first()
            .waitFor({ state: "visible" });
          if (vp.width < 900) {
            await page.evaluate(() => {
              const board = document.querySelector(".v8-board");
              if (board) {
                const top = board.getBoundingClientRect().top + window.scrollY - 64;
                window.scrollTo({ top: Math.max(0, top), behavior: "instant" });
              }
            });
          }
        },
      },
      {
        section: "Console",
        slug: "console-room-threads",
        surface: "consoleAll",
        auth: true,
        path: "/app/collab?tab=threads",
        routeLabel: "`/app/collab?tab=threads` (Threaded discussions)",
        wait: async (page) => {
          const tab = page.getByRole("tab", { name: /Threads/i });
          await tab.waitFor({ state: "visible" });
          await tab.click();
          await page
            .getByText("Unified Light Theme Token Review")
            .first()
            .waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-room-artifacts",
        surface: "consoleAll",
        auth: true,
        path: "/app/collab?tab=artifacts",
        routeLabel: "`/app/collab?tab=artifacts` (Multi-domain rich artifacts)",
        wait: async (page) => {
          const tab = page.getByRole("tab", { name: /Rich Artifacts/i });
          await tab.waitFor({ state: "visible" });
          await tab.click();
          await page.getByText("Light Theme Rollout Runbook").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-room-crdt-editor",
        surface: "consoleAll",
        auth: true,
        path: "/app/collab?tab=doc",
        routeLabel: "`/app/collab?tab=doc` (Realtime CRDT editor & active cursors)",
        wait: async (page) => {
          const tab = page.getByRole("tab", { name: /Live Doc/i });
          await tab.waitFor({ state: "visible" });
          await tab.click();
          await page.locator("main textarea").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-room-review",
        surface: "consoleAll",
        auth: true,
        path: "/app/prs",
        routeLabel: "`/app/prs` (Pull Request diff & review gate)",
        wait: async (page) => {
          await page.getByText("kumiro-example/platform").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-agents",
        surface: "consoleAll",
        auth: true,
        path: "/app/agents",
        routeLabel: "`/app/agents` (Connected agents & capabilities)",
        wait: async (page) => {
          await page.getByText("Claude Architect").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-mcp",
        surface: "consoleAll",
        auth: true,
        path: "/app/oauth/mcp/consent?client_id=cli_demo&redirect_uri=http://127.0.0.1:54321/cb&state=st_demo&code_challenge=ch_demo&code_challenge_method=S256",
        routeLabel: "`/app/oauth/mcp/consent` (Verified MCP OAuth consent)",
        wait: async (page) => {
          await page.getByText("Claude Code MCP Desktop").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-mcp-directory",
        surface: "consoleAll",
        auth: true,
        path: "/app/runtime?tab=directory",
        routeLabel: "`/app/runtime?tab=directory` (MCP & A2A Agent Directory)",
        wait: async (page) => {
          await page
            .getByRole("heading", { name: "Agent Runtime & Interoperability" })
            .waitFor({ state: "visible" });
          await page.getByText("Claude Architect").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-connectors",
        surface: "consoleAll",
        auth: true,
        path: "/app/integrations",
        routeLabel: "`/app/integrations` (Chat & Tool connectors)",
        wait: async (page) => {
          await page.getByText("channel-ops-alerts").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-marketplace",
        surface: "consoleAll",
        auth: true,
        path: "/app/marketplace",
        routeLabel: "`/app/marketplace` (Agent & Pack Marketplace)",
        wait: async (page) => {
          await page
            .getByText("PR Security & Light A11y Reviewer")
            .first()
            .waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-gallery",
        surface: "consoleAll",
        auth: true,
        path: "/app/packs",
        routeLabel: "`/app/packs` (Domain Starter Pack Gallery)",
        wait: async (page) => {
          await page.getByTestId("pack-card-dev").waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-schedules",
        surface: "consoleAll",
        auth: true,
        path: "/app/runtime?tab=schedules",
        routeLabel: "`/app/runtime?tab=schedules` (Cron & recurring room schedules)",
        wait: async (page) => {
          const tab = page.getByRole("tab", { name: "Schedules" });
          await tab.waitFor({ state: "visible" });
          await tab.click();
          await page
            .getByText("Daily Standup & Lease Summary")
            .first()
            .waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-approvals",
        surface: "consoleAll",
        auth: true,
        path: "/app/approvals",
        routeLabel: "`/app/approvals` (Human-in-the-loop sensitive action approvals)",
        wait: async (page) => {
          await page.getByText("PENDING HUMAN GATE").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-memory",
        surface: "consoleAll",
        auth: true,
        path: `/app/rooms/${ROOM_ID}`,
        routeLabel: "`/app/rooms/:roomId` (Room memory / `room_note` inspector)",
        wait: async (page, vp) => {
          await page.locator("main h1").first().waitFor({ state: "visible" });
          if (vp.width < 1024) {
            const inspectorBtn = page.getByRole("button", { name: /^Inspector \(/ });
            await inspectorBtn.waitFor({ state: "visible" });
            await inspectorBtn.click();
          }
          const memBtn = page.getByRole("button", { name: /^Memory \(/ });
          await memBtn.waitFor({ state: "visible" });
          await memBtn.click();
          await page
            .getByText("room_note.theme_architecture")
            .first()
            .waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-cost-guard",
        surface: "consoleAll",
        auth: true,
        path: "/app/runtime?tab=cost",
        routeLabel: "`/app/runtime?tab=cost` (Room & task cost budget guardrails)",
        wait: async (page) => {
          const tab = page.getByRole("tab", { name: "Cost Guard & Approvals" });
          await tab.waitFor({ state: "visible" });
          await tab.click();
          await page
            .getByText("Dispatch release summary to signed webhook")
            .first()
            .waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-team-rbac",
        surface: "consoleAll",
        auth: true,
        path: "/app/commercial",
        routeLabel: "`/app/commercial` (Team & RBAC V2 tab)",
        wait: async (page) => {
          const tab = page.getByTestId("w7-tab-rbac");
          await tab.waitFor({ state: "visible" });
          await tab.click();
          await page.getByTestId(`w7-binding-${USER_ID}`).waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-referrals",
        surface: "consoleAll",
        auth: true,
        path: "/app/commercial",
        routeLabel: "`/app/commercial` (Referrals tab)",
        wait: async (page) => {
          const tab = page.getByTestId("w7-tab-referrals");
          await tab.waitFor({ state: "visible" });
          await tab.click();
          await page.getByTestId("w7-recorded-only-badge").waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-billing",
        surface: "consoleAll",
        auth: true,
        path: "/app/commercial",
        routeLabel: "`/app/commercial` (Billing & Metering V2 tab)",
        wait: async (page) => {
          await page.getByTestId("w7-meter-agent_messages").waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-billing-flag-off",
        surface: "consoleFlagOff",
        auth: true,
        path: "/app/billing",
        routeLabel: "`/app/billing` (Flag-Off Console build with `VITE_W7_*` disabled)",
        wait: async (page) => {
          await page.locator("main h1").first().waitFor({ state: "visible" });
          await page
            .locator("main")
            .getByText("Current subscription")
            .first()
            .waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-settings",
        surface: "consoleAll",
        auth: true,
        path: "/app/settings",
        routeLabel: "`/app/settings` (Workspace settings & 2FA)",
        wait: async (page) => {
          await page
            .getByText("Two-Factor Authentication (2FA)")
            .first()
            .waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-privacy",
        surface: "consoleAll",
        auth: true,
        path: "/app/settings",
        routeLabel: "`/app/settings` (Privacy, Retention, Export & Deletion section)",
        wait: async (page) => {
          const heading = page.getByText("Privacy, Retention & Data Lifecycle").first();
          await heading.waitFor({ state: "visible" });
          await page.evaluate(() => {
            const el = Array.from(document.querySelectorAll("h2, h3")).find((node) =>
              node.textContent?.includes("Privacy, Retention & Data Lifecycle"),
            );
            if (el) {
              const top = el.getBoundingClientRect().top + window.scrollY - 72;
              window.scrollTo({ top: Math.max(0, top), behavior: "instant" });
            }
          });
        },
      },
      {
        section: "Console",
        slug: "console-audit",
        surface: "consoleAll",
        auth: true,
        path: "/app/audit",
        routeLabel: "`/app/audit` (Immutable hash-chained audit log)",
        wait: async (page) => {
          await page.getByRole("button", { name: /Export CSV/i }).waitFor({ state: "visible" });
          await page.getByText("oauth.session.established").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-modal",
        surface: "consoleAll",
        auth: true,
        path: "/app/hub",
        routeLabel: "`/app/hub` with Command Palette modal (`role='dialog'`) open",
        wait: async (page) => {
          await page
            .locator("main")
            .getByText("release-control")
            .first()
            .waitFor({ state: "visible" });
          const modifier = process.platform === "darwin" ? "Meta" : "Control";
          await page.keyboard.press(`${modifier}+k`);
          await page.getByRole("dialog", { name: "Command Palette" }).waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-toast",
        surface: "consoleAll",
        auth: true,
        path: "/app/billing?checkout=cancelled",
        routeLabel: "Console with active Toast notification (`Checkout cancelled`)",
        wait: async (page) => {
          const toastText = page.getByText("Checkout cancelled").first();
          await toastText.waitFor({ state: "visible" });
          await toastText.hover().catch(() => {});
          await page.waitForTimeout(300);
        },
      },
      {
        section: "Console",
        slug: "console-dropdown",
        surface: "consoleAll",
        auth: true,
        path: "/app/hub",
        routeLabel: "Console header Workspace Switcher dropdown open",
        wait: async (page) => {
          await page
            .locator("main")
            .getByText("release-control")
            .first()
            .waitFor({ state: "visible" });
          await page
            .locator("header button")
            .filter({ hasText: "Kumiro Demo Workspace" })
            .first()
            .click();
          await page.getByText("Kumiro Staging Sandbox").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-empty",
        surface: "consoleAll",
        auth: true,
        path: "/app/tasks",
        routeLabel: "`/app/tasks` with `items: []` Guided Empty State card",
        beforeGoto: (ctrl) => {
          ctrl.tasksMode = "empty";
        },
        afterCapture: (ctrl) => {
          ctrl.tasksMode = "normal";
        },
        wait: async (page) => {
          await page.getByText("No matching tasks").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-loading",
        surface: "consoleAll",
        auth: true,
        path: "/app/tasks",
        routeLabel: "`/app/tasks` live `.k-skeleton` loading state",
        beforeGoto: (ctrl) => {
          ctrl.tasksMode = "loading";
        },
        afterCapture: (ctrl) => {
          ctrl.tasksMode = "normal";
          while (ctrl.releaseLoadingQueue.length > 0) {
            const release = ctrl.releaseLoadingQueue.shift();
            release?.();
          }
        },
        wait: async (page) => {
          await page.locator(".k-skeleton").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-error",
        surface: "consoleAll",
        auth: true,
        path: "/app/tasks",
        routeLabel: "`/app/tasks` HTTP `500` `INTERNAL_ERROR` error banner (`role='alert'`)",
        beforeGoto: (ctrl) => {
          ctrl.taskCommandError = true;
        },
        afterCapture: (ctrl) => {
          ctrl.taskCommandError = false;
        },
        wait: async (page) => {
          const moveSelect = page
            .getByRole("combobox", { name: "Move Index workspace FTS5 search catalog" })
            .first();
          await moveSelect.waitFor({ state: "visible" });
          await moveSelect.selectOption("DELIVERED");
          await page
            .locator("[role='alert']")
            .filter({ hasText: "Temporary upstream failure." })
            .first()
            .waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-offline",
        surface: "consoleAll",
        auth: true,
        path: "/app/overview",
        routeLabel: "Console with `context.setOffline(true)` and `offline` event active",
        afterCapture: async (ctrl, context) => {
          ctrl.offlineMode = false;
          await context.setOffline(false);
        },
        wait: async (page, _vp, context, ctrl) => {
          await page
            .getByRole("heading", { name: "Mission control" })
            .waitFor({ state: "visible" });
          ctrl.offlineMode = true;
          await context.setOffline(true);
          await page.evaluate(() => {
            window.dispatchEvent(new Event("offline"));
          });
          await page.getByRole("button", { name: "Refresh" }).click();
          await page.locator("[role='alert']").first().waitFor({ state: "visible" });
        },
      },

      // C. Admin (13 screens)
      {
        section: "Admin",
        slug: "admin-gate-denied",
        surface: "admin",
        path: "/orgs",
        routeLabel: "`/orgs` when `/admin/me` returns `403` (`Access denied`)",
        beforeGoto: (ctrl) => {
          ctrl.adminDenied = true;
        },
        afterCapture: (ctrl) => {
          ctrl.adminDenied = false;
        },
        wait: async (page) => {
          await page.getByRole("heading", { name: "Access denied" }).waitFor({ state: "visible" });
        },
      },
      {
        section: "Admin",
        slug: "admin-overview",
        surface: "admin",
        path: "/",
        routeLabel: "`/` (Fleet overview + W1 Telemetry & Rate Limits)",
        wait: async (page) => {
          await page.getByRole("heading", { name: "Task states" }).waitFor({ state: "visible" });
          await page.getByText("orgs.rooms").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Admin",
        slug: "admin-orgs",
        surface: "admin",
        path: "/orgs",
        routeLabel: "`/orgs`",
        wait: async (page) => {
          await page.getByText("Kumiro Demo Workspace").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Admin",
        slug: "admin-org-detail",
        surface: "admin",
        path: "/orgs/org_demo_01",
        routeLabel: "`/orgs/org_demo_01`",
        wait: async (page) => {
          await page
            .getByRole("button", { name: "Lock organization" })
            .waitFor({ state: "visible" });
        },
      },
      {
        section: "Admin",
        slug: "admin-confirm-modal",
        surface: "admin",
        path: "/orgs/org_demo_01",
        routeLabel: "`/orgs/org_demo_01` with `<dialog class='confirm'>` open",
        wait: async (page) => {
          const lockBtn = page.getByRole("button", { name: "Lock organization" });
          await lockBtn.waitFor({ state: "visible" });
          await lockBtn.click();
          await page.locator("dialog.confirm[open]").waitFor({ state: "visible" });
        },
      },
      {
        section: "Admin",
        slug: "admin-agents",
        surface: "admin",
        path: "/agents",
        routeLabel: "`/agents`",
        wait: async (page) => {
          await page.getByText("Claude Architect").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Admin",
        slug: "admin-tasks",
        surface: "admin",
        path: "/tasks",
        routeLabel: "`/tasks`",
        wait: async (page) => {
          await page.getByText("Deploy billing webhook").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Admin",
        slug: "admin-leases",
        surface: "admin",
        path: "/leases",
        routeLabel: "`/leases`",
        wait: async (page) => {
          await page.getByText("lse_demo_01").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Admin",
        slug: "admin-github",
        surface: "admin",
        path: "/github",
        routeLabel: "`/github`",
        wait: async (page) => {
          await page.getByText("kumiro-example/platform").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Admin",
        slug: "admin-waitlist",
        surface: "admin",
        path: "/waitlist",
        routeLabel: "`/waitlist`",
        wait: async (page) => {
          await page.getByText("Kumiro Design Studio").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Admin",
        slug: "admin-audit",
        surface: "admin",
        path: "/audit",
        routeLabel: "`/audit`",
        wait: async (page) => {
          await page.getByText("org.flags.updated").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Admin",
        slug: "admin-flags",
        surface: "admin",
        path: "/flags",
        routeLabel: "`/flags`",
        wait: async (page) => {
          await page
            .getByRole("button", { name: /Memory for org_demo_01/i })
            .waitFor({ state: "visible" });
        },
      },
      {
        section: "Admin",
        slug: "admin-commercial",
        surface: "admin",
        path: "/commercial",
        routeLabel: "`/commercial` (W7 Commercial Ops & Privacy Funnel)",
        wait: async (page) => {
          await page
            .getByRole("heading", { name: /Organization billing/i })
            .waitFor({ state: "visible" });
          await page.getByLabel("Organization ID").first().fill(ORG_ID);
          await page.getByRole("button", { name: "Lookup Org" }).click();
          await page.getByText("dodo_inv_demo_01").first().waitFor({ state: "visible" });
        },
      },

      // D. System HTML Surfaces (2 additional screens alongside landing-404)
      {
        section: "System",
        slug: "system-w8-email",
        surface: "landing",
        path: "/__r15/system-w8-email.html",
        routeLabel: "`renderSystemEmailTemplate('welcome', 'en', ...)` HTML",
        wait: async (page) => {
          await page.getByText("Kumiro Demo Workspace").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "System",
        slug: "system-sw-offline",
        surface: "consoleAll",
        auth: false,
        path: "/offline.html",
        routeLabel: "`/offline.html` (Service Worker light offline fallback)",
        wait: async (page) => {
          await page
            .getByRole("heading", { name: "You are currently offline" })
            .waitFor({ state: "visible" });
        },
      },
    ];

    // 4. Launch Playwright Chromium
    const pwMod = await import(
      resolve(ROOT, "apps/web/node_modules/@playwright/test/index.mjs")
    ).catch(async () => await import("@playwright/test"));
    browser = await pwMod.chromium.launch({
      ...(existsSync(CHROME_PATH) ? { executablePath: CHROME_PATH } : {}),
      headless: true,
      args: ["--no-sandbox"],
    });

    const recordsBySlug = new Map();
    for (const screen of screens) {
      recordsBySlug.set(screen.slug, {
        section: screen.section,
        slug: screen.slug,
        routeLabel: screen.routeLabel,
        bytes390: 0,
        bytes1440: 0,
      });
    }

    const failures = [];

    // Group contexts by (viewport, surface) so storage & mocks stay crisp and isolated
    for (const vp of VIEWPORTS) {
      console.log(`\n=== Capturing ${screens.length} screens at ${vp.width}x${vp.height} ===`);
      for (const surfaceKey of Object.keys(originBySurface)) {
        const surfaceScreens = screens.filter((s) => s.surface === surfaceKey);
        if (surfaceScreens.length === 0) continue;

        const originUrl = originBySurface[surfaceKey];
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          isMobile: vp.isMobile,
          hasTouch: vp.hasTouch,
          reducedMotion: "reduce",
          colorScheme: "dark", // Deliberately emulate OS dark preference to prove light lock holds!
        });

        await context.addInitScript((sessionData) => {
          try {
            window.localStorage.setItem("kumiro_locale", "en");
            if (window.sessionStorage.getItem("__r15_unauth") !== "1") {
              window.sessionStorage.setItem("kumiro.session.v1", JSON.stringify(sessionData));
            }
          } catch {
            // ignore storage errors on synthetic origins
          }
        }, SESSION_FIXTURE);

        const page = await context.newPage();
        page.setDefaultTimeout(10000);
        const stateCtrl = {
          tasksMode: "normal",
          taskCommandError: false,
          adminDenied: false,
          offlineMode: false,
          releaseLoadingQueue: [],
        };
        await installApiMocks(page, originUrl, mocks, stateCtrl);

        // Prime origin storage once
        await page
          .goto(`${originUrl}/robots.txt`, { waitUntil: "domcontentloaded" })
          .catch(() => {});

        for (const screen of surfaceScreens) {
          await page.evaluate(
            ({ shouldAuth, sessionData }) => {
              try {
                window.localStorage.setItem("kumiro_locale", "en");
                if (shouldAuth) {
                  window.sessionStorage.removeItem("__r15_unauth");
                  window.sessionStorage.setItem("kumiro.session.v1", JSON.stringify(sessionData));
                } else {
                  window.sessionStorage.setItem("__r15_unauth", "1");
                  window.sessionStorage.removeItem("kumiro.session.v1");
                }
              } catch {
                // ignore
              }
            },
            { shouldAuth: Boolean(screen.auth), sessionData: SESSION_FIXTURE },
          );

          if (screen.beforeGoto) {
            await screen.beforeGoto(stateCtrl, context);
          }

          try {
            const navWait = screen.slug === "console-loading" ? "domcontentloaded" : "load";
            await page.goto(`${originUrl}${screen.path}`, { waitUntil: navWait });
            if (screen.wait) {
              await screen.wait(page, vp, context, stateCtrl);
            }
            await page.waitForTimeout(120);

            const check = await assertLightAndNoOverflow(page, screen.slug, vp.width);
            const filename = `${screen.slug}-${vp.width}.png`;
            const outPath = join(OUT_DIR, filename);
            const buf = await page.screenshot({
              path: outPath,
              fullPage: false,
              animations: "disabled",
            });

            const rec = recordsBySlug.get(screen.slug);
            if (vp.width === 390) {
              rec.bytes390 = buf.byteLength;
            } else {
              rec.bytes1440 = buf.byteLength;
            }
            console.log(
              `  [ok] ${filename} (${(buf.byteLength / 1024).toFixed(1)} KB, scrollW=${check.scrollWidth}, rgbAvg=${check.rgbAvg})`,
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`  [FAIL] ${screen.slug}-${vp.width}: ${msg}`);
            failures.push(`${screen.slug}-${vp.width}: ${msg}`);
          } finally {
            if (screen.afterCapture) {
              await screen.afterCapture(stateCtrl, context);
            }
          }
        }

        await context.close();
      }
    }

    if (failures.length > 0) {
      throw new Error(
        `R15 screenshot audit encountered ${failures.length} failure(s):\n` + failures.join("\n"),
      );
    }

    const orderedRecords = screens.map((s) => recordsBySlug.get(s.slug));
    const indexMd = formatIndexMarkdown(orderedRecords);
    const indexPath = join(OUT_DIR, "index.md");
    writeFileSync(indexPath, indexMd, "utf8");
    execFileSync("pnpm", ["exec", "prettier", "--write", indexPath], {
      cwd: ROOT,
      stdio: "inherit",
    });

    console.log(
      `\n[done] Captured ${orderedRecords.length * 2} screenshots (${orderedRecords.length} screens x 2 viewports) and generated ${indexPath}`,
    );
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    for (const srv of servers) {
      srv.close();
    }
    rmSync(TMP_BUILDS_ROOT, { recursive: true, force: true });
    restoreDefaultCanonicalBuilds();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
