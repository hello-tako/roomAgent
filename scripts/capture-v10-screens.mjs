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
const OUT_DIR = join(ROOT, "docs/v10/ui-screens");
const TMP_BUILDS_ROOT = "/tmp/v10-hyperion-builds";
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
const BRANCH_ROOM_ID = "room_" + "2".repeat(32);
const USER_ID = "usr_" + "1".repeat(32);
const EMP_CLAUDE_ID = "emp_" + "1".repeat(32);
const EMP_CODEX_ID = "emp_" + "2".repeat(32);
const EMP_GEMINI_ID = "emp_" + "3".repeat(32);
const ISO_NOW = "2026-12-16T05:00:00.000Z";
const ISO_FUTURE = "2027-12-16T05:00:00.000Z";

const SESSION_FIXTURE = {
  orgId: ORG_ID,
  token: "placeholder-v10-hyperion-session",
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
      name: "Kumiro Hyperion Studio",
      slug: "kumiro-hyperion-studio",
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
  if (process.env.V10_AXE_CORE_PATH && existsSync(process.env.V10_AXE_CORE_PATH)) {
    return process.env.V10_AXE_CORE_PATH;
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
          // ignore malformed store index entry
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
  console.log(`[v10-build] ${pkgName} -> ${outDir}`);
  execFileSync("pnpm", ["--filter", pkgName, "exec", "vite", "build", "--outDir", outDir], {
    cwd: ROOT,
    env: { ...cleanViteBaseEnv(), ...viteEnv },
    stdio: "inherit",
  });
}

function restoreCanonicalBuilds() {
  console.log("[v10-restore] Restoring canonical builds for landing, web, admin...");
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
      name: "hyperion-launch",
      department_id: null,
      status: "active",
      created_at: ISO_NOW,
    },
    {
      id: BRANCH_ROOM_ID,
      name: "branch-dpop-hardening",
      department_id: null,
      status: "active",
      created_at: ISO_NOW,
    },
  ];
  const employees = [
    { id: EMP_CLAUDE_ID, display_name: "Claude Code", status: "active", created_at: ISO_NOW },
    { id: EMP_CODEX_ID, display_name: "Codex Builder", status: "active", created_at: ISO_NOW },
    { id: EMP_GEMINI_ID, display_name: "Gemini Critic", status: "active", created_at: ISO_NOW },
  ];
  const tasks = [
    {
      id: "tsk_v10_01",
      title: "Audit Ed25519 compliance receipt",
      state: "WORKING",
      room_id: ROOM_ID,
      assignee_id: EMP_CLAUDE_ID,
      handoff_count: 1,
      pause_reason: null,
      updated_at: ISO_NOW,
    },
    {
      id: "tsk_v10_02",
      title: "Verify 4-plane branch merge gate",
      state: "DONE",
      room_id: ROOM_ID,
      assignee_id: EMP_GEMINI_ID,
      handoff_count: 2,
      pause_reason: null,
      updated_at: ISO_NOW,
    },
  ];
  const leases = [
    {
      id: "lse_v10_01",
      lease_id: "lse_v10_01",
      room_id: ROOM_ID,
      employee_id: EMP_CLAUDE_ID,
      employee_name: "Claude Code",
      paths: ["apps/web/src/console/RoomHyperionStage.tsx"],
      status: "active",
      expires_at: ISO_FUTURE,
    },
  ];
  const roomEvents = [
    {
      event_id: "evt_v10_101",
      seq: 101,
      type: "room.message",
      data: {
        actor_type: "human",
        actor_id: USER_ID,
        actor_name: "Alex Rivera",
        created_at: "2026-12-16T04:55:00.000Z",
        digest: "sha256:9f84c2e1aaaa",
        body: "@Claude-Code @Codex-Builder fan out Swarm Run with disjoint file leases and run Rubric Eval.",
      },
    },
    {
      event_id: "evt_v10_102",
      seq: 102,
      type: "lease.acquired",
      data: {
        actor_type: "agent",
        actor_id: EMP_CLAUDE_ID,
        actor_name: "Claude Code",
        created_at: "2026-12-16T04:55:18.000Z",
        paths: ["apps/web/src/console/RoomHyperionStage.tsx"],
        ttl_seconds: 900,
        body: "Acquired deterministic file lease.",
      },
    },
  ];

  const swarms = [
    {
      id: "sw_v10_01",
      room_id: ROOM_ID,
      goal: "Ship V10 Hyperion bundle cut & Ed25519 compliance exporter",
      topology: "fan_out_debate_synthesize",
      stage: "critique_debate",
      round: 2,
      max_rounds: 3,
      total_budget_microcents: 500000,
      spent_microcents: 235000,
      eval_suite_id: "suite_v10_release",
      synthesis_summary: "All 3 branches converged with 0 lease collisions and 96% rubric score.",
      branches: [
        {
          id: "br_ui",
          swarm_id: "sw_v10_01",
          branch_key: "bundle-split",
          title: "Bundle & Lazy Split",
          assignee_employee_id: EMP_CLAUDE_ID,
          lease_globs: ["apps/web/src/console/**"],
          allocated_microcents: 200000,
          spent_microcents: 112000,
          role: "executor",
          status: "completed",
          summary: "Cut initial JS gzip by 50.5%",
          critique_notes: null,
          artifact_id: "art_01",
          worktree_receipt_sha256: "sha256:aa441100",
        },
        {
          id: "br_critic",
          swarm_id: "sw_v10_01",
          branch_key: "a11y-critic",
          title: "Dual-Theme A11y Critic",
          assignee_employee_id: EMP_GEMINI_ID,
          lease_globs: ["apps/web/src/landing/**"],
          allocated_microcents: 150000,
          spent_microcents: 78000,
          role: "critic",
          status: "running",
          summary: "Verified WCAG AA contrast tokens",
          critique_notes: "0 hardcoded hex colors",
          artifact_id: null,
          worktree_receipt_sha256: "sha256:bb552211",
        },
        {
          id: "br_synth",
          swarm_id: "sw_v10_01",
          branch_key: "synthesizer",
          title: "Release Synthesizer",
          assignee_employee_id: EMP_CODEX_ID,
          lease_globs: ["apps/admin/src/**"],
          allocated_microcents: 150000,
          spent_microcents: 45000,
          role: "synthesizer",
          status: "queued",
          summary: null,
          critique_notes: null,
          artifact_id: null,
          worktree_receipt_sha256: null,
        },
      ],
      created_at: ISO_NOW,
    },
  ];

  const checkpoints = [
    {
      id: "cp_41",
      room_id: ROOM_ID,
      at_seq: 41,
      label: "pre-dpop-migration",
      description: "Atomic CoW snapshot before DPoP & Swarm merge",
      events_merkle_root: "sha256:9f4e2a8c71d0b341",
      tasks_count: 6,
      memory_count: 14,
      artifacts_count: 4,
      created_at: ISO_NOW,
    },
  ];

  const branches = [
    {
      id: "rb_01",
      parent_room_id: ROOM_ID,
      branch_room_id: BRANCH_ROOM_ID,
      checkpoint_id: "cp_41",
      name: "exp-dpop-hardening",
      mode: "speculative",
      status: "open",
      created_at: ISO_NOW,
    },
  ];

  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === originUrl) {
      return await route.continue();
    }

    const path = url.pathname;
    const method = req.method();
    const corsHeaders = {
      "access-control-allow-origin": originUrl,
      "access-control-allow-credentials": "true",
      "access-control-allow-headers": "authorization, content-type, idempotency-key",
      "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    };

    if (method === "OPTIONS") {
      return await route.fulfill({ status: 204, headers: corsHeaders });
    }

    const respond = (body, status = 200) =>
      route.fulfill({
        status,
        headers: { ...corsHeaders, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // Admin API
    if (path.startsWith("/admin/")) {
      const sub = path.slice("/admin/".length);
      if (sub === "me") {
        return await respond({ permission: "platform.admin" });
      }
      if (sub === "overview" || sub === "") {
        return await respond({
          counts: { organizations: 12, rooms: 48, employees: 84, tasks: 312 },
          recent: [],
        });
      }
      if (sub === "v2/status-outbox") {
        return await respond({
          overall: "operational",
          components: [
            { slug: "gateway", name: "Edge API Gateway", status: "operational" },
            { slug: "swarm-do", name: "Swarm Durable Object", status: "operational" },
          ],
          incidents: [],
          outbox: [
            {
              id: "em_v10_1",
              recipient_hash: "sha256:outboxv10",
              template: "compliance_receipt",
              status: "sent",
              attempts: 1,
            },
          ],
        });
      }
      if (sub === "v2/dlq") {
        return await respond({
          items: [
            {
              id: "dlq_v10_1",
              queue: "ocsf_siem",
              error_code: "UPSTREAM_503",
              attempts: 2,
              payload_digest: "sha256:dlqv10",
            },
          ],
        });
      }
      if (sub === "v2/noisy-neighbors") {
        return await respond({
          tenants: [
            {
              org_id: "org_burst_alpha",
              rpm: 1840,
              do_busy_count: 9,
              error_rate_pct: 1.4,
              queue_share_pct: 22,
              throttled: false,
            },
          ],
        });
      }
      if (sub === "v2/break-glass") {
        return await respond({ requests: [] });
      }
      return await respond({ items: [], subscriptions: [], total: 0 });
    }

    // Auth / Session
    if (path.endsWith("/auth/me")) {
      return await respond({
        user: SESSION_FIXTURE.user,
        workspaces: SESSION_FIXTURE.workspaces,
      });
    }

    // V10 Swarms
    if (path.endsWith("/swarms") && method === "GET") {
      return await respond({ swarms });
    }
    if (path.endsWith("/swarms") && method === "POST") {
      return await respond({ swarm: swarms[0] });
    }
    if (path.includes("/swarms/") && path.endsWith("/advance")) {
      return await respond({ swarm: { ...swarms[0], stage: "synthesize", round: 3 } });
    }

    // V10 Time-Travel
    if (path.endsWith("/checkpoints") && method === "GET") {
      return await respond({ checkpoints, branches });
    }
    if (path.endsWith("/checkpoints") && method === "POST") {
      return await respond({ checkpoint: checkpoints[0] });
    }
    if (path.includes("/branches/") && path.endsWith("/diff")) {
      return await respond({
        branch_room_id: BRANCH_ROOM_ID,
        planes: {
          crdt_docs: { changed_docs: 1, delta_chars: 284 },
          artifacts: { changed_files: 1, conflicts: 0 },
          tasks: { added: 2, eval_before: 88, eval_after: 97 },
          memory_kg: { added_nodes: 3, conflicts: 0 },
        },
      });
    }

    // V10 Knowledge Graph
    if (path.endsWith("/kg/query")) {
      return await respond({
        nodes: [
          {
            id: "kg_01",
            room_id: ROOM_ID,
            kind: "adr",
            scope_level: "org",
            key_slug: "ed25519-jcs",
            title: "ADR: Ed25519 + RFC 8785 JCS Canonical Bundles",
            content: "All compliance packets must be signed with org Ed25519 key.",
            confidence: 0.99,
            created_at: ISO_NOW,
          },
          {
            id: "kg_02",
            room_id: ROOM_ID,
            kind: "constraint",
            scope_level: "room",
            key_slug: "zero-hex-literals",
            title: "Constraint: Optical Alabaster / Obsidian Tokens Only",
            content: "Never emit hardcoded hex colors outside packages/brand/src/tokens.css.",
            confidence: 0.97,
            created_at: ISO_NOW,
          },
        ],
        edges: [{ id: "kge_1", from_node_id: "kg_01", to_node_id: "kg_02", relation: "supports" }],
        conflicts: [
          {
            id: "conf_01",
            node_a_id: "kg_01",
            node_b_id: "kg_02",
            reason: "Retention window 30d vs 90d in EU AI Act profile",
            status: "open",
          },
        ],
      });
    }

    // V10 Compliance, SIEM, Watchdog
    if (path.endsWith("/compliance/evidence-bundles") && method === "GET") {
      return await respond({
        bundles: [
          {
            id: "cmp_v10_01",
            org_id: ORG_ID,
            framework: "eu_ai_act",
            window_days: 30,
            bundle_jcs_sha256: "sha256:8c4a91d2f0e3b71a",
            merkle_root_sha256: "sha256:5e71d0c8a4b29f11",
            ed25519_key_id: "ed25519_kmr_v10_01",
            ed25519_sig_b64: "sig_ed25519_verified_b64",
            controls_covered: 24,
            status: "verified",
            created_at: ISO_NOW,
          },
        ],
      });
    }
    if (path.endsWith("/compliance/evidence-bundles/verify")) {
      return await respond({
        verified: true,
        bundle_jcs_sha256: "sha256:8c4a91d2f0e3b71a",
        checks: { ed25519_signature: true, jcs_canonical: true, merkle_inclusion: true },
      });
    }
    if (path.endsWith("/enterprise/siem-sinks/ocsf-preview")) {
      return await respond({
        events: [
          {
            class_uid: 6003,
            class_name: "API Activity",
            severity: "Informational",
            metadata: { version: "1.1.0", product: { name: "Kumiro Hyperion" } },
          },
        ],
      });
    }
    if (path.endsWith("/enterprise/siem-sinks")) {
      return await respond({
        sinks: [
          {
            id: "siem_dd_1",
            org_id: ORG_ID,
            name: "Datadog EU Production",
            provider: "datadog",
            endpoint_url: "https://http-intake.logs.datadoghq.example/api/v2/logs",
            ip_pinned: true,
            status: "active",
            delivered_count: 1420,
            last_flushed_at: ISO_NOW,
            created_at: ISO_NOW,
          },
        ],
      });
    }
    if (path.endsWith("/watchdog/incidents")) {
      return await respond({
        incidents: [
          {
            id: "wdg_01",
            room_id: ROOM_ID,
            fault_kind: "expired_lease",
            severity: "high",
            summary: "Fenced stale path lease after worker timeout",
            remediation_action: "Revoked fencing token and unlocked apps/web/src/App.tsx",
            status: "remediated",
            detected_at: ISO_NOW,
          },
        ],
      });
    }
    if (path.endsWith("/watchdog/scan")) {
      return await respond({
        resilience_score: 99,
        dry_run: true,
        findings: [{ fault_kind: "dag_cycle", remediated: true }],
        incidents_created: [
          {
            id: "wdg_drill_01",
            room_id: ROOM_ID,
            fault_kind: "dag_cycle",
            severity: "medium",
            summary: "Dry-run Tarjan SCC cycle drill resolved cleanly",
            remediation_action: "Split cyclic edge deterministically",
            status: "dry_run",
            detected_at: ISO_NOW,
          },
        ],
      });
    }

    // V9 Control & Memory Search
    if (path.includes("/memory/search")) {
      return await respond({
        notes: [
          {
            id: "mem_01",
            key: "ed25519-policy",
            title: "Ed25519 Rotation Invariant",
            value: "Rotate org signing keys every 30 days with dual-control receipt.",
          },
        ],
        count: 1,
      });
    }
    if (path.endsWith("/artifacts")) {
      return await respond({
        items: [{ id: "art_01", title: "Ed25519 Evidence Packet Spec", kind: "markdown" }],
      });
    }
    if (path.endsWith("/pins") || path.includes("/figma/pins")) {
      return await respond({
        pins: [
          {
            id: "pin_01",
            label: "Hero CTA Contrast",
            x_pct: 36,
            y_pct: 48,
            status: "open",
          },
        ],
      });
    }
    if (path.endsWith("/evals") || path.endsWith("/evals/run")) {
      return await respond({
        items: [
          { id: "ev_01", target_ref: "pr-418", score: 0.96, passed: true, created_at: ISO_NOW },
        ],
        eval: { id: "ev_01", target_ref: "pr-418", score: 0.96, passed: true, created_at: ISO_NOW },
      });
    }

    // Core console rooms/events/tasks/leases/employees
    if (path.endsWith(`/orgs/${ORG_ID}/rooms`)) {
      return await respond({ items: rooms, rooms });
    }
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
          { state: "DONE", n: 1 },
        ],
        deliveries: [],
      });
    }
    if (path.includes(`/rooms/${ROOM_ID}/events`)) {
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
    if (path.endsWith("/graph")) {
      return await respond({
        nodes: [
          { id: "n1", key: "KMR-1", title: "Split Motion & Routes", state: "DONE" },
          { id: "n2", key: "KMR-2", title: "Run Rubric Eval Gate", state: "WORKING" },
        ],
        edges: [{ from: "n1", to: "n2" }],
      });
    }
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
  console.log(`[v10-a11y] Loaded axe-core (${(axeScript.length / 1024).toFixed(1)} KB)`);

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
        slug: "landing-v10-playground",
        surface: "landing",
        auth: false,
        path: "/",
        pngViewports: [375, 390, 430, 768, 1280, 1440],
        fullPage: false,
        prepare: async (page) => {
          await page.getByTestId("v10-hero-playground").waitFor({ state: "visible" });
          await page.getByTestId("hero-tab-timetravel").click();
          await page.getByTestId("hero-tab-swarm").click();
        },
      },
      {
        slug: "room-swarm-dag",
        surface: "console",
        auth: true,
        path: `/app/rooms/${ROOM_ID}?stage=swarm`,
        pngViewports: [375, 390, 768, 1280, 1440],
        fullPage: false,
        prepare: async (page) => {
          await page.getByTestId("v10-stage-swarm").waitFor({ state: "visible" });
          await page.getByTestId("v10-dag-svg").waitFor({ state: "visible" });
        },
      },
      {
        slug: "room-timetravel",
        surface: "console",
        auth: true,
        path: `/app/rooms/${ROOM_ID}?stage=timetravel`,
        pngViewports: [390, 1280, 1440],
        fullPage: false,
        prepare: async (page) => {
          await page.getByTestId("v10-stage-timetravel").waitFor({ state: "visible" });
        },
      },
      {
        slug: "room-live-stage",
        surface: "console",
        auth: true,
        path: `/app/rooms/${ROOM_ID}?stage=live`,
        pngViewports: [390, 1280],
        fullPage: false,
        prepare: async (page) => {
          await page.getByTestId("v10-stage-live").waitFor({ state: "visible" });
        },
      },
      {
        slug: "console-omnibar-v2",
        surface: "console",
        auth: true,
        path: `/app/rooms/${ROOM_ID}`,
        pngViewports: [390, 1280],
        fullPage: false,
        prepare: async (page) => {
          await page.getByTestId("room-mode-toggle").waitFor({ state: "visible" });
          await page.keyboard.press("Control+k");
          const input = page.getByLabel("Command palette search");
          await input.waitFor({ state: "visible" });
          await input.fill("Ed25519");
          await page.waitForTimeout(350);
        },
      },
      {
        slug: "v10-control-compliance",
        surface: "console",
        auth: true,
        path: "/app/v9-control?tab=compliance",
        pngViewports: [375, 390, 430, 768, 1280, 1440],
        fullPage: true,
        prepare: async (page) => {
          await page.getByTestId("v10-compliance-watchdog-panel").waitFor({ state: "visible" });
          await page.getByTestId("ocsf-preview-json").waitFor({ state: "visible" });
        },
      },
      {
        slug: "admin-control-plane-v10",
        surface: "admin",
        auth: false,
        path: "/control-plane",
        pngViewports: [390, 1280],
        fullPage: true,
        prepare: async (page) => {
          await page.getByTestId("dlq-bulk-replay-btn").waitFor({ state: "visible" });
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
          await screen.prepare(page, vp);
          await page.evaluate(() => window.scrollTo(0, 0));
          await page.waitForTimeout(200);

          const dom = await inspectDom(page, vp.width);
          const axeViolations = await runAxeAudit(page, axeScript);

          let png = null;
          if (screen.pngViewports.includes(vp.width)) {
            const filename = `${screen.slug}-${theme}-${vp.width}.png`;
            await page.screenshot({
              path: join(OUT_DIR, filename),
              fullPage: Boolean(screen.fullPage),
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
            if (axeViolations.length > 0) {
              console.log(`  [axe-detail] ${JSON.stringify(axeViolations)}`);
            }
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
      console.error(`[v10-audit] FAILED with ${failures.length} issue(s):`);
      for (const f of failures) {
        console.error(JSON.stringify(f, null, 2));
      }
      process.exitCode = 1;
    } else {
      console.log(
        `[v10-audit] ALL ${summary.totalChecks} CHECKS PASSED (0 overflows, 0 axe-core serious/critical, ${summary.screenshotsCount} screenshots)!`,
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
