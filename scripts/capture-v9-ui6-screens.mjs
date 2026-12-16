/* global window, document, getComputedStyle, axe */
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
import { homedir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const OUT_DIR = join(ROOT, "docs/v9/ui6-screens");
const TMP_BUILDS_ROOT = "/tmp/v9-ui6-builds";
const CHROME_PATH =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const VIEWPORTS = [
  { width: 375, height: 812, isMobile: true, hasTouch: true },
  { width: 390, height: 844, isMobile: true, hasTouch: true },
  { width: 430, height: 932, isMobile: true, hasTouch: true },
  { width: 768, height: 1024, isMobile: false, hasTouch: true },
  { width: 1280, height: 800, isMobile: false, hasTouch: false },
  { width: 1440, height: 900, isMobile: false, hasTouch: false },
];

const THEMES = ["light", "dark"];

const ORG_ID = "org_" + "1".repeat(32);
const ROOM_ID = "room_" + "1".repeat(32);
const USER_ID = "usr_" + "1".repeat(32);
const EMP_CLAUDE_ID = "emp_" + "1".repeat(32);
const EMP_CODEX_ID = "emp_" + "2".repeat(32);
const EMP_GEMINI_ID = "emp_" + "3".repeat(32);
const ISO_NOW = "2026-12-16T05:00:00.000Z";
const ISO_FUTURE = "2027-12-16T05:00:00.000Z";

const SESSION_FIXTURE = {
  orgId: ORG_ID,
  token: "placeholder-v9-ui6-session",
  expiresAt: ISO_FUTURE,
  user: {
    id: USER_ID,
    display_name: "Alex Rivera",
    email: "alex-demo@kumiro.example",
    provider: "github",
  },
  workspaces: [
    {
      id: ORG_ID,
      name: "Kumiro Core Studio",
      slug: "kumiro-core-studio",
      role: "owner",
      status: "active",
    },
  ],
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

function discoverAxeCorePath() {
  if (process.env.V9_AXE_CORE_PATH && existsSync(process.env.V9_AXE_CORE_PATH)) {
    return process.env.V9_AXE_CORE_PATH;
  }
  const localCandidate = resolve(ROOT, "node_modules/axe-core/axe.min.js");
  if (existsSync(localCandidate)) return localCandidate;
  const storeRoots = [
    join(homedir(), "Library/pnpm/store/v10"),
    join(homedir(), ".local/share/pnpm/store/v10"),
    join(homedir(), ".pnpm-store/v10"),
  ];
  for (const storeRoot of storeRoots) {
    const indexDir = join(storeRoot, "index");
    if (!existsSync(indexDir)) continue;
    for (const prefix of readdirSync(indexDir)) {
      const subDir = join(indexDir, prefix);
      if (!statSync(subDir).isDirectory()) continue;
      for (const file of readdirSync(subDir)) {
        if (!file.includes("axe-core@") || !file.endsWith(".json")) continue;
        try {
          const parsed = JSON.parse(readFileSync(join(subDir, file), "utf8"));
          const integrity = parsed?.files?.["axe.min.js"]?.integrity;
          if (typeof integrity === "string" && integrity.startsWith("sha512-")) {
            const hex = Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex");
            const filePath = join(storeRoot, "files", hex.slice(0, 2), hex.slice(2));
            if (existsSync(filePath)) return filePath;
          }
        } catch {
          // ignore malformed entry
        }
      }
    }
  }
  return null;
}

function cleanViteBaseEnv() {
  const next = { ...process.env };
  for (const key of Object.keys(next)) {
    if (key.startsWith("VITE_")) delete next[key];
  }
  return next;
}

function runBuild(pkgName, outDir, viteEnv) {
  console.log(`[v9-ui6-build] ${pkgName} -> ${outDir}`);
  execFileSync("pnpm", ["--filter", pkgName, "exec", "vite", "build", "--outDir", outDir], {
    cwd: ROOT,
    env: { ...cleanViteBaseEnv(), ...viteEnv },
    stdio: "inherit",
  });
}

function restoreCanonicalBuilds() {
  console.log("[v9-ui6-restore] Restoring canonical builds for landing, web, admin...");
  for (const app of ["landing", "web", "admin"]) {
    execFileSync("pnpm", ["--filter", `@ai-company/${app}`, "build"], {
      cwd: ROOT,
      env: cleanViteBaseEnv(),
      stdio: "inherit",
    });
  }
}

function startStaticServer(inputRootDir) {
  const rootDir = resolve(inputRootDir);
  return new Promise((resolveServer) => {
    const server = createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      let decoded;
      try {
        decoded = decodeURIComponent(reqUrl.pathname);
      } catch {
        res.writeHead(400).end("Bad Request");
        return;
      }
      const rel = decoded.replace(/^\/+/, "");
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

async function installApiMocks(page, originUrl) {
  const rooms = [
    {
      id: ROOM_ID,
      name: "release-control",
      department_id: null,
      status: "active",
      created_at: ISO_NOW,
    },
  ];
  const employees = [
    { id: EMP_CLAUDE_ID, display_name: "Claude Code", status: "active", created_at: ISO_NOW },
    { id: EMP_CODEX_ID, display_name: "Codex Builder", status: "active", created_at: ISO_NOW },
    { id: EMP_GEMINI_ID, display_name: "Gemini Reviewer", status: "active", created_at: ISO_NOW },
  ];
  const tasks = [
    {
      id: "tsk_v9_01",
      title: "Harden OAuth PKCE redirect validator",
      state: "WORKING",
      room_id: ROOM_ID,
      assignee_id: EMP_CLAUDE_ID,
      handoff_count: 1,
      pause_reason: null,
      updated_at: ISO_NOW,
    },
    {
      id: "tsk_v9_02",
      title: "Approve production release dispatch",
      state: "BLOCKED",
      room_id: ROOM_ID,
      assignee_id: EMP_GEMINI_ID,
      handoff_count: 2,
      pause_reason: "Awaiting human SHA-256 HITL signature",
      updated_at: ISO_NOW,
    },
  ];
  const leases = [
    {
      id: "lse_v9_01",
      lease_id: "lse_v9_01",
      room_id: ROOM_ID,
      employee_id: EMP_CLAUDE_ID,
      employee_name: "Claude Code",
      paths: ["apps/api/src/oauth-route.ts"],
      status: "active",
      expires_at: ISO_FUTURE,
    },
  ];
  const roomEvents = [
    {
      event_id: "evt_ui6_101",
      seq: 101,
      type: "room.message",
      data: {
        actor_type: "human",
        actor_id: USER_ID,
        actor_name: "Alex Rivera",
        created_at: "2026-12-16T04:55:00.000Z",
        digest: "sha256:9f84c2e1aaaa",
        body: "@Claude-Code @Codex-Builder coordinate PKCE redirect hardening with atomic file leases.",
      },
    },
    {
      event_id: "evt_ui6_102",
      seq: 102,
      type: "lease.acquired",
      data: {
        actor_type: "agent",
        actor_id: EMP_CLAUDE_ID,
        actor_name: "Claude Code",
        created_at: "2026-12-16T04:55:18.000Z",
        paths: ["apps/api/src/oauth-route.ts"],
        ttl_seconds: 900,
        body: "Acquired deterministic file lease.",
      },
    },
    {
      event_id: "evt_ui6_103",
      seq: 103,
      type: "approval.requested",
      data: {
        actor_type: "agent",
        actor_id: EMP_GEMINI_ID,
        actor_name: "Gemini Reviewer",
        created_at: "2026-12-16T04:58:12.000Z",
        approval_id: "apr_ui6_01",
        requires_approval: true,
        action: "Merge PR-418 to release branch",
        digest: "sha256:9f84c2e1a703",
        body: "Awaiting human SHA-256 FIDO2 step-up confirmation.",
      },
    },
  ];

  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const isSameOrigin = url.origin === originUrl;
    const isApiCall =
      !isSameOrigin ||
      path.startsWith("/v1/") ||
      path.startsWith("/admin/") ||
      path.startsWith("/auth/") ||
      path.startsWith("/orgs/");

    if (!isApiCall) return await route.continue();

    const respond = (body, status = 200) =>
      route.fulfill({
        status,
        contentType: "application/json; charset=utf-8",
        headers: {
          "access-control-allow-origin": originUrl,
          "access-control-allow-credentials": "true",
        },
        body: JSON.stringify(body),
      });

    if (req.method() === "OPTIONS") {
      return await route.fulfill({
        status: 204,
        headers: {
          "access-control-allow-origin": originUrl,
          "access-control-allow-credentials": "true",
          "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
          "access-control-allow-headers":
            "content-type,authorization,x-idempotency-key,idempotency-key",
        },
      });
    }

    // Auth / Session
    if (path.endsWith("/auth/me") || path.endsWith("/session")) {
      return await respond({
        user: SESSION_FIXTURE.user,
        workspaces: SESSION_FIXTURE.workspaces,
        org_id: ORG_ID,
      });
    }

    // Admin Control Plane v2 endpoints
    if (path === "/admin/me") {
      return await respond({ permission: "platform.admin" });
    }
    if (path === "/admin/v2/status-outbox") {
      return await respond({
        overall: "operational",
        components: [
          { slug: "api-gateway", name: "Edge API & MCP Gateway", status: "operational" },
          { slug: "room-do", name: "Room Realtime Durable Objects", status: "operational" },
          { slug: "kms-v2", name: "Per-Org KMS Envelope v2", status: "operational" },
        ],
        incidents: [
          {
            id: "inc_v2_01",
            title: "Resolved ap-northeast WebSocket rebalance",
            severity: "minor",
            status: "resolved",
            updated_at: ISO_NOW,
          },
        ],
        outbox: [
          {
            id: "mail_01",
            recipient_hash: "sha256:88ac19f0",
            template: "webauthn_stepup_alert",
            status: "sent",
            attempts: 1,
            updated_at: ISO_NOW,
          },
          {
            id: "mail_02",
            recipient_hash: "sha256:41be20c8",
            template: "break_glass_customer_receipt",
            status: "queued",
            attempts: 1,
            updated_at: ISO_NOW,
          },
        ],
      });
    }
    if (path === "/admin/v2/dlq") {
      return await respond({
        items: [
          {
            id: "dlq_wh_901",
            queue: "github_webhooks",
            error_code: "UPSTREAM_503",
            attempts: 4,
            payload_digest: "sha256:7f301a9c",
            created_at: ISO_NOW,
          },
          {
            id: "dlq_mcp_902",
            queue: "mcp_router_callbacks",
            error_code: "TIMEOUT_504",
            attempts: 3,
            payload_digest: "sha256:29bc8e41",
            created_at: ISO_NOW,
          },
        ],
      });
    }
    if (path === "/admin/v2/noisy-neighbors") {
      return await respond({
        tenants: [
          {
            org_id: "org_burst_alpha",
            rpm: 2840,
            do_busy_count: 16,
            error_rate_pct: 3.4,
            queue_share_pct: 41,
            throttled: false,
            throttle_rpm_cap: null,
          },
          {
            org_id: "org_burst_beta",
            rpm: 1420,
            do_busy_count: 5,
            error_rate_pct: 1.1,
            queue_share_pct: 19,
            throttled: true,
            throttle_rpm_cap: 120,
          },
        ],
      });
    }
    if (path.includes("/admin/v2/orgs/") && path.endsWith("/merkle-verify")) {
      return await respond({
        org_id: "org_burst_alpha",
        verified: true,
        hash_chain_valid: true,
        merkle_root: "sha256:9c4a12e8f70b33d1",
        tree_size: 4096,
        consistency_proof_nodes: 12,
        verified_at: ISO_NOW,
      });
    }
    if (path === "/admin/v2/break-glass") {
      return await respond({
        requests: [
          {
            id: "bg_v2_01",
            target_org_id: "org_burst_alpha",
            scope: "audit.merkle_inspect",
            justification: "SEV-1 verified customer ticket #KMR-884",
            requester_hash: "adm_hash_01a",
            countersigner_hash: null,
            status: "pending_countersign",
            expires_at: new Date(Date.now() + 14 * 60_000).toISOString(),
            customer_audit_receipt_id: null,
          },
        ],
      });
    }
    if (path.startsWith("/admin/")) {
      return await respond({ ok: true, items: [] });
    }

    // V9 Control Center live endpoints
    if (path.endsWith("/security/webauthn/credentials")) {
      return await respond({
        credentials: [
          {
            id: "cred_01",
            label: "MacBook Pro Touch ID",
            credential_id_b64url: "kmr_es256_touchid_01",
            algorithm: "ES256",
            transports: ["internal"],
            sign_count: 19,
            created_at: "2026-12-01T00:00:00Z",
            last_used_at: ISO_NOW,
            status: "active",
          },
          {
            id: "cred_02",
            label: "YubiKey 5C NFC Hardware Key",
            credential_id_b64url: "kmr_ed25519_yubi_02",
            algorithm: "Ed25519",
            transports: ["usb", "nfc"],
            sign_count: 7,
            created_at: "2026-12-05T00:00:00Z",
            last_used_at: ISO_NOW,
            status: "active",
          },
        ],
      });
    }
    if (path.endsWith("/security/webauthn/policy")) {
      return await respond({
        policy: {
          require_for_merge: true,
          require_for_risky_approval: true,
          require_for_critical_spend_cents: 5000,
          updated_at: ISO_NOW,
        },
      });
    }
    if (path.endsWith("/policies") && req.method() === "GET") {
      return await respond({
        policies: [
          {
            id: "pol_01",
            name: "Block unpinned remote MCP tool mutations",
            tier: "org",
            effect: "FORBID",
            enforcement_mode: "ENFORCE",
            action_pattern: "mcp.tools.call",
            resource_pattern: "connector/*",
            condition_summary: "tool.schema_pin_status != 'verified'",
          },
          {
            id: "pol_02",
            name: "Escalate production branch merges to FIDO2 HITL",
            tier: "room",
            effect: "ESCALATE_HITL",
            enforcement_mode: "ENFORCE",
            action_pattern: "github.pr.merge",
            resource_pattern: "repo/release/*",
            condition_summary: "risk.level >= 'high'",
          },
        ],
        sandbox: {
          max_data_classification: "confidential",
          allowed_mcp_tools: ["room_post", "lease_acquire", "task_update", "worktree_run"],
          allowed_repo_path_globs: ["apps/web/**", "packages/ui/**", "docs/**"],
          egress_domain_allowlist: ["api.github.com", "api.linear.app", "api.figma.com"],
          max_spend_microcents_per_turn: 25_000_000,
        },
      });
    }
    if (path.endsWith("/policies/simulate")) {
      return await respond({
        sample_size: 10000,
        evaluated_events: 10000,
        allow_to_deny: 184,
        deny_to_allow: 12,
        escalate_hitl_count: 642,
        unchanged_count: 9162,
        duration_ms: 68,
        top_affected_actions: [
          { action: "mcp.tools.call", delta: "allow_to_deny", count: 142 },
          { action: "github.pr.merge", delta: "escalate_hitl", count: 488 },
          { action: "worktree.exec", delta: "deny_to_allow", count: 12 },
        ],
      });
    }
    if (path.endsWith("/finops/summary")) {
      return await respond({
        period_ym: "2026-12",
        total_spent_microcents: 4_860_000_000,
        total_budget_microcents: 6_500_000_000,
        downgrade_threshold_warn_pct: 70,
        downgrade_threshold_hard_pct: 90,
        departments: [
          {
            department_id: "dept_core",
            department_name: "Core Platform Engineering",
            budget_microcents: 3_500_000_000,
            spent_microcents: 2_625_000_000,
            utilization_pct: 75,
            active_model_tier: "downgraded_70",
          },
          {
            department_id: "dept_release",
            department_name: "Release Automation",
            budget_microcents: 2_000_000_000,
            spent_microcents: 1_840_000_000,
            utilization_pct: 92,
            active_model_tier: "fallback_90",
          },
          {
            department_id: "dept_design",
            department_name: "Product Systems",
            budget_microcents: 1_000_000_000,
            spent_microcents: 395_000_000,
            utilization_pct: 39.5,
            active_model_tier: "primary",
          },
        ],
        circuit_breakers: [
          {
            trip_id: "trip_cb_01",
            agent_name: "Codex Builder",
            room_name: "release-control",
            trigger_kind: "six_turn_loop",
            ewma_ratio: 2.9,
            loop_turns: 6,
            status: "tripped",
            tripped_at: ISO_NOW,
          },
        ],
        kms: {
          key_id: "dek_org_v2_01",
          envelope_prefix: "enc:v2:",
          key_version: 2,
          rotation_interval_days: 90,
          last_rotated_at: "2026-11-01T00:00:00Z",
          next_rotation_due_at: "2027-01-30T00:00:00Z",
          wrapped_records_count: 1482,
        },
      });
    }
    if (path.includes("/traces/") && path.endsWith("/flamegraph")) {
      return await respond({
        trace_id: "trc_v9_preview_01",
        room_id: ROOM_ID,
        total_duration_ms: 1840,
        spans: [
          {
            span_id: "sp_01",
            parent_span_id: null,
            depth: 0,
            name: "gen_ai.room.turn.orchestrate",
            operation: "orchestrate",
            model: "gemini-4",
            start_offset_ms: 0,
            duration_ms: 1840,
            input_tokens: 2100,
            output_tokens: 420,
            cost_microcents: 410000,
            status: "ok",
            attributes: { "gen_ai.system": "kumiro.orchestrator", "kumiro.abac": "PERMIT" },
          },
          {
            span_id: "sp_02",
            parent_span_id: "sp_01",
            depth: 1,
            name: "gen_ai.tool.lease_acquire",
            operation: "tool_call",
            model: "claude-code",
            start_offset_ms: 110,
            duration_ms: 210,
            input_tokens: 1480,
            output_tokens: 180,
            cost_microcents: 220000,
            status: "ok",
            attributes: { "gen_ai.tool.name": "lease_acquire" },
          },
          {
            span_id: "sp_03",
            parent_span_id: "sp_01",
            depth: 1,
            name: "gen_ai.chat.patch_synthesis",
            operation: "chat",
            model: "claude-code",
            start_offset_ms: 340,
            duration_ms: 820,
            input_tokens: 7200,
            output_tokens: 1890,
            cost_microcents: 1510000,
            status: "ok",
          },
          {
            span_id: "sp_04",
            parent_span_id: "sp_01",
            depth: 1,
            name: "gen_ai.hitl.webauthn_stepup",
            operation: "approval_gate",
            model: "gemini-reviewer",
            start_offset_ms: 1420,
            duration_ms: 420,
            input_tokens: 1400,
            output_tokens: 260,
            cost_microcents: 250000,
            status: "hitl_paused",
          },
        ],
      });
    }
    if (path.endsWith("/evals")) {
      return await respond({
        evals: [
          {
            id: "ev_01",
            rubric_name: "Zero-Trust Lease & Diff Safety",
            score: 96,
            threshold: 85,
            passed: true,
            judge_model: "rubric-judge-v2",
            target_ref: "pr-418",
            evaluated_at: ISO_NOW,
            rationale: "All modified files covered by active leases; zero secret leaks.",
          },
          {
            id: "ev_02",
            rubric_name: "WCAG AA Dual-Theme Contrast",
            score: 99,
            threshold: 90,
            passed: true,
            judge_model: "rubric-judge-v2",
            target_ref: "ui6-studio",
            evaluated_at: ISO_NOW,
            rationale: "100% var(--k-*) semantic tokens verified in Light & Dark modes.",
          },
        ],
      });
    }
    if (path.endsWith("/mcp/routers")) {
      return await respond({
        routers: [
          {
            id: "rtr_linear",
            name: "Linear Agent SDK Router",
            endpoint_url: "https://mcp.linear.app/v1/router",
            oauth_flow: "OAuth 2.1 PKCE + DPoP",
            pinned_schema_sha256: "sha256:7d19f4e2a8c1",
            tool_count: 11,
            status: "active",
          },
          {
            id: "rtr_figma",
            name: "Figma 2-Way Spatial Router",
            endpoint_url: "https://mcp.figma.com/v1/spatial",
            oauth_flow: "OAuth 2.1 PKCE",
            pinned_schema_sha256: "sha256:3c08b1f92e44",
            tool_count: 7,
            status: "active",
          },
        ],
      });
    }
    if (path.endsWith("/figma/pins")) {
      return await respond({
        pins: [
          {
            id: "pin_01",
            frame_name: "Room Studio · 3-Pane Header",
            figma_node_id: "412:108",
            x_pct: 26,
            y_pct: 28,
            comment: "Focus/Operator toggle stays single-row at 375px with Alt+Shift+O.",
            assignee_agent: "Claude Code",
            linear_issue_key: "KMR-214",
            status: "resolved",
          },
          {
            id: "pin_02",
            frame_name: "Composer · Structured Slash Popover",
            figma_node_id: "412:245",
            x_pct: 62,
            y_pct: 64,
            comment: "Tab/Enter command builder highlights active row cleanly.",
            assignee_agent: "Codex Builder",
            linear_issue_key: "KMR-219",
            status: "in_progress",
          },
        ],
      });
    }

    // Public Replay endpoint (return 404 for architecture-preview so explicit preview banner renders cleanly)
    if (path.startsWith("/v1/public/replays/")) {
      return await respond({ error: { code: "FEATURE_DISABLED", message: "Preview" } }, 404);
    }

    // Core Console Room / Layout endpoints
    if (path.endsWith("/rooms")) return await respond({ items: rooms, rooms });
    if (path.match(/\/rooms\/[^/]+$/)) {
      return await respond({
        room: rooms[0],
        head_seq: 103,
        members: employees.map((e) => ({
          employee_id: e.id,
          display_name: e.display_name,
          status: e.status,
          joined_at: e.created_at,
        })),
        presence: employees.map((e) => ({
          employee_id: e.id,
          state: "online",
          active_work_count: 1,
          last_heartbeat_at: ISO_NOW,
        })),
        task_counts: [
          { state: "WORKING", n: 1 },
          { state: "BLOCKED", n: 1 },
        ],
        deliveries: [],
      });
    }
    if (path.endsWith("/events")) {
      return await respond({ head_seq: 103, events: roomEvents, items: roomEvents });
    }
    if (path.endsWith("/tasks")) return await respond({ items: tasks, tasks });
    if (path.endsWith("/leases")) return await respond({ items: leases, leases });
    if (path.endsWith("/employees")) return await respond({ items: employees, employees });
    if (path.endsWith("/memory")) {
      return await respond({
        items: [{ key: "dual_theme", value: "Optical Alabaster + Optical Obsidian verified." }],
      });
    }
    if (path.endsWith("/graph")) return await respond({ nodes: [], edges: [] });
    if (path.endsWith("/notifications")) return await respond({ items: [] });

    return await respond({ items: [], templates: [], playbooks: [], elicitations: [] });
  });
}

async function inspectDom(page, viewportWidth) {
  return await page.evaluate((vw) => {
    const scrollWidth = Math.max(
      document.documentElement.scrollWidth,
      document.body ? document.body.scrollWidth : 0,
    );
    const offenders = [];
    if (scrollWidth > vw + 1) {
      for (const el of document.querySelectorAll("*")) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.right > vw + 2) {
          offenders.push({
            tag: el.tagName.toLowerCase(),
            cls: String(el.className || "").slice(0, 60),
            right: Math.round(r.right),
          });
          if (offenders.length >= 5) break;
        }
      }
    }
    const bg = getComputedStyle(document.body).backgroundColor;
    return {
      dataTheme: document.documentElement.getAttribute("data-theme"),
      scrollWidth,
      overflow: scrollWidth > vw + 1,
      offenders,
      bg,
    };
  }, viewportWidth);
}

async function runAxeAudit(page, axeScript) {
  const hasAxe = await page.evaluate(() => typeof window.axe !== "undefined");
  if (!hasAxe) {
    await page.addScriptTag({ content: axeScript });
  }
  const axeResult = await page.evaluate(async () => {
    return await axe.run(document, {
      runOnly: {
        type: "tag",
        values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
      },
    });
  });
  return axeResult.violations
    .filter((v) => v.impact === "critical" || v.impact === "serious")
    .map((v) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.slice(0, 3).map((n) => ({ target: n.target, summary: n.failureSummary })),
    }));
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  rmSync(TMP_BUILDS_ROOT, { recursive: true, force: true });
  mkdirSync(TMP_BUILDS_ROOT, { recursive: true });

  const axePath = discoverAxeCorePath();
  if (!axePath) throw new Error("Could not locate axe-core/axe.min.js");
  const axeScript = readFileSync(axePath, "utf8");
  console.log(`[v9-ui6-a11y] Loaded axe-core (${(axeScript.length / 1024).toFixed(1)} KB)`);

  const dirs = {
    landing: join(TMP_BUILDS_ROOT, "landing"),
    console: join(TMP_BUILDS_ROOT, "console"),
    admin: join(TMP_BUILDS_ROOT, "admin"),
  };

  const servers = [];
  let browser = null;

  try {
    runBuild("@ai-company/landing", dirs.landing, {
      VITE_BRAND_ENV: "prod-kumiro",
      VITE_SURFACE: "landing",
      VITE_W6_PERSONA_LANDING_ENABLED: "1",
      VITE_W8_DOCS_V2_ENABLED: "1",
      VITE_W8_PUBLIC_STATUS_ENABLED: "1",
    });
    runBuild("@ai-company/web", dirs.console, {
      VITE_BRAND_ENV: "local",
      VITE_SURFACE: "console",
      VITE_V7_UI_ENABLED: "0",
      VITE_W6_CONSOLE_V2_ENABLED: "1",
      VITE_W6_PACK_ONBOARDING_ENABLED: "1",
    });
    runBuild("@ai-company/admin", dirs.admin, {
      VITE_BRAND_ENV: "local",
      VITE_W7_ADMIN_OPS_ENABLED: "1",
    });

    const srvLanding = await startStaticServer(dirs.landing);
    const srvConsole = await startStaticServer(dirs.console);
    const srvAdmin = await startStaticServer(dirs.admin);
    servers.push(srvLanding.server, srvConsole.server, srvAdmin.server);

    const origins = {
      landing: srvLanding.url,
      console: srvConsole.url,
      admin: srvAdmin.url,
    };

    const screens = [
      {
        slug: "room-composer-palette",
        surface: "console",
        auth: true,
        path: `/app/rooms/${ROOM_ID}`,
        pngViewports: [375, 390, 430, 768, 1280, 1440],
        prepare: async (page) => {
          await page.getByTestId("room-mode-toggle").waitFor({ state: "visible" });
          await page.getByTestId("room-mode-toggle").click();
          await page.getByTestId("composer-slash-trigger").click();
          await page.getByTestId("slash-command-popover").waitFor({ state: "visible" });
        },
      },
      {
        slug: "v9-control-webauthn",
        surface: "console",
        auth: true,
        path: "/app/v9-control",
        pngViewports: [390, 768, 1440],
        prepare: async (page) => {
          await page.getByTestId("register-passkey-btn").waitFor({ state: "visible" });
        },
      },
      {
        slug: "v9-control-abac",
        surface: "console",
        auth: true,
        path: "/app/v9-control",
        pngViewports: [390, 1440],
        prepare: async (page) => {
          await page.getByTestId("v9-tab-abac").waitFor({ state: "visible" });
          await page.getByTestId("v9-tab-abac").click();
          await page.getByTestId("abac-simulate-btn").click();
          await page.getByTestId("abac-simulation-result").waitFor({ state: "visible" });
        },
      },
      {
        slug: "v9-control-finops",
        surface: "console",
        auth: true,
        path: "/app/v9-control",
        pngViewports: [390, 1440],
        prepare: async (page) => {
          await page.getByTestId("v9-tab-finops").waitFor({ state: "visible" });
          await page.getByTestId("v9-tab-finops").click();
          await page.getByTestId("kms-rotate-btn").waitFor({ state: "visible" });
        },
      },
      {
        slug: "v9-control-otel",
        surface: "console",
        auth: true,
        path: "/app/v9-control",
        pngViewports: [390, 768, 1440],
        prepare: async (page) => {
          await page.getByTestId("v9-tab-otel").waitFor({ state: "visible" });
          await page.getByTestId("v9-tab-otel").click();
          await page.getByTestId("otel-flamegraph").waitFor({ state: "visible" });
          await page.getByTestId("figma-pin-canvas").waitFor({ state: "visible" });
        },
      },
      {
        slug: "public-replay",
        surface: "landing",
        auth: false,
        path: "/replay/architecture-preview",
        pngViewports: [375, 390, 430, 768, 1280, 1440],
        prepare: async (page) => {
          await page.getByTestId("fork-pack-btn").waitFor({ state: "visible" });
        },
      },
      {
        slug: "console-replay",
        surface: "console",
        auth: true,
        path: "/app/replays/architecture-preview",
        pngViewports: [390, 1440],
        prepare: async (page) => {
          await page.getByTestId("fork-pack-btn").waitFor({ state: "visible" });
        },
      },
      {
        slug: "admin-control-plane-v2",
        surface: "admin",
        auth: false,
        path: "/control-plane",
        pngViewports: [375, 390, 430, 768, 1280, 1440],
        prepare: async (page) => {
          await page.getByTestId("dlq-bulk-replay-btn").waitFor({ state: "visible" });
          await page.getByLabel("Merkle verify Organization ID").fill("org_burst_alpha");
          await page.getByTestId("merkle-verify-btn").click();
          await page.getByTestId("merkle-verify-result").waitFor({ state: "visible" });
        },
      },
    ];

    const pwMod = await import(
      resolve(ROOT, "apps/web/node_modules/@playwright/test/index.mjs")
    ).catch(async () => await import("@playwright/test"));

    browser = await pwMod.chromium.launch({
      executablePath: existsSync(CHROME_PATH) ? CHROME_PATH : undefined,
      headless: true,
    });

    const results = [];
    const failures = [];

    for (const theme of THEMES) {
      for (const screen of screens) {
        const origin = origins[screen.surface];
        for (const vp of VIEWPORTS) {
          const context = await browser.newContext({
            viewport: { width: vp.width, height: vp.height },
            isMobile: vp.isMobile,
            hasTouch: vp.hasTouch,
            deviceScaleFactor: 2,
          });
          await context.addInitScript(
            ({ themeMode, session, withAuth }) => {
              window.localStorage.setItem("kumiro:theme", themeMode);
              window.localStorage.removeItem("kumiro:room-mode");
              if (withAuth) {
                window.sessionStorage.setItem("kumiro.session.v1", JSON.stringify(session));
              }
            },
            { themeMode: theme, session: SESSION_FIXTURE, withAuth: Boolean(screen.auth) },
          );
          const page = await context.newPage();
          await installApiMocks(page, origin);

          await page.goto(`${origin}${screen.path}`, { waitUntil: "networkidle" });
          await screen.prepare(page);
          await page.evaluate(() => window.scrollTo(0, 0));
          await page.waitForTimeout(200);

          const dom = await inspectDom(page, vp.width);
          const axeViolations = await runAxeAudit(page, axeScript);

          let png = null;
          if (screen.pngViewports.includes(vp.width)) {
            const filename = `${screen.slug}-${theme}-${vp.width}.png`;
            await page.screenshot({
              path: join(OUT_DIR, filename),
              fullPage: screen.slug !== "room-composer-palette",
            });
            png = filename;
          }

          const pass = !dom.overflow && axeViolations.length === 0;
          const record = {
            screen: screen.slug,
            theme,
            viewport: vp.width,
            dataTheme: dom.dataTheme,
            scrollWidth: dom.scrollWidth,
            overflow: dom.overflow,
            offenders: dom.offenders,
            axeSeriousCriticalCount: axeViolations.length,
            axeViolations,
            png,
            pass,
          };
          results.push(record);
          const tag = pass ? "PASS" : "FAIL";
          console.log(
            `[${tag}] ${screen.slug} | ${theme} | ${vp.width}px | scroll=${dom.scrollWidth} | axe=${axeViolations.length}${png ? ` | ${png}` : ""}`,
          );
          if (!pass) {
            failures.push(record);
          }

          await context.close();
        }
      }
    }

    const summary = {
      generatedAt: new Date().toISOString(),
      viewports: VIEWPORTS.map((v) => v.width),
      themes: THEMES,
      totalChecks: results.length,
      passedChecks: results.filter((r) => r.pass).length,
      failedChecks: failures.length,
      overflowCount: results.filter((r) => r.overflow).length,
      axeSeriousCriticalTotal: results.reduce((acc, r) => acc + r.axeSeriousCriticalCount, 0),
      screenshotsCount: results.filter((r) => Boolean(r.png)).length,
      results,
    };

    writeFileSync(
      join(OUT_DIR, "audit-summary.json"),
      JSON.stringify(summary, null, 2) + "\n",
      "utf8",
    );

    if (failures.length > 0) {
      console.error(`[v9-ui6-audit] FAILED with ${failures.length} issue(s):`);
      for (const f of failures) {
        console.error(JSON.stringify(f, null, 2));
      }
      process.exitCode = 1;
    } else {
      console.log(
        `[v9-ui6-audit] ALL ${summary.totalChecks} CHECKS PASSED (0 overflows, 0 axe-core serious/critical, ${summary.screenshotsCount} screenshots)!`,
      );
    }
  } finally {
    if (browser) await browser.close();
    for (const s of servers) s.close();
    rmSync(TMP_BUILDS_ROOT, { recursive: true, force: true });
    restoreCanonicalBuilds();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
