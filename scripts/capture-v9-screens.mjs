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
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const OUT_DIR = join(ROOT, "docs/v9/screens");
const TMP_BUILDS_ROOT = "/tmp/v9-builds";
const CHROME_PATH =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const REQUESTED_VIEWPORTS = process.env.V9_VIEWPORTS
  ? process.env.V9_VIEWPORTS.split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0)
  : null;

const ALL_VIEWPORTS = [
  { width: 375, height: 812, isMobile: true, hasTouch: true },
  { width: 390, height: 844, isMobile: true, hasTouch: true },
  { width: 430, height: 932, isMobile: true, hasTouch: true },
  { width: 768, height: 1024, isMobile: false, hasTouch: true },
  { width: 1280, height: 800, isMobile: false, hasTouch: false },
  { width: 1440, height: 900, isMobile: false, hasTouch: false },
].filter((vp) => !REQUESTED_VIEWPORTS || REQUESTED_VIEWPORTS.includes(vp.width));

const ORG_ID = "org_" + "1".repeat(32);
const SECOND_ORG_ID = "org_" + "2".repeat(32);
const ROOM_ID = "room_" + "1".repeat(32);
const SECOND_ROOM_ID = "room_" + "2".repeat(32);
const USER_ID = "usr_" + "1".repeat(32);
const EMP_CLAUDE_ID = "emp_" + "1".repeat(32);
const EMP_CODEX_ID = "emp_" + "2".repeat(32);
const EMP_GEMINI_ID = "emp_" + "3".repeat(32);
const ISO_NOW = "2026-12-16T05:00:00.000Z";
const ISO_FUTURE = "2027-12-16T05:00:00.000Z";

const WORKSPACE_PRIMARY = {
  id: ORG_ID,
  name: "Kumiro Core Studio",
  slug: "kumiro-core-studio",
  role: "owner",
  status: "active",
};

const WORKSPACE_SECONDARY = {
  id: SECOND_ORG_ID,
  name: "Kumiro Staging Lab",
  slug: "kumiro-staging-lab",
  role: "admin",
  status: "active",
};

const SESSION_FIXTURE = {
  orgId: ORG_ID,
  token: "placeholder-v9-demo-session",
  expiresAt: ISO_FUTURE,
  user: {
    id: USER_ID,
    display_name: "Alex Rivera",
    email: "alex-demo@kumiro.example",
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
          // ignore malformed index entry
        }
      }
    }
  }
  return null;
}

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
  console.log(`[v9-build] ${pkgName} -> ${outDir}`);
  execFileSync("pnpm", ["--filter", pkgName, "exec", "vite", "build", "--outDir", outDir], {
    cwd: ROOT,
    env: { ...cleanViteBaseEnv(), ...viteEnv },
    stdio: "inherit",
  });
}

function restoreDefaultCanonicalBuilds() {
  console.log("[v9-restore] Restoring canonical builds for landing, web, admin...");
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

function buildMocks(brandThemes, builtinPacks) {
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
      name: "billing-webhooks",
      department_id: null,
      status: "active",
      created_at: ISO_NOW,
    },
  ];

  const employees = [
    {
      id: EMP_CLAUDE_ID,
      display_name: "Claude Code",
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
      online: true,
    },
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
      title: "Patch webhook replay window check",
      state: "QUEUED",
      room_id: ROOM_ID,
      assignee_id: EMP_CODEX_ID,
      handoff_count: 0,
      pause_reason: null,
      updated_at: ISO_NOW,
    },
    {
      id: "tsk_v9_03",
      title: "Approve production release dispatch",
      state: "BLOCKED",
      room_id: ROOM_ID,
      assignee_id: EMP_GEMINI_ID,
      handoff_count: 2,
      pause_reason: "Awaiting human SHA-256 HITL signature",
      updated_at: ISO_NOW,
    },
    {
      id: "tsk_v9_04",
      title: "Verify WCAG AA contrast across V9 tokens",
      state: "COMPLETED",
      room_id: ROOM_ID,
      assignee_id: EMP_GEMINI_ID,
      handoff_count: 1,
      pause_reason: null,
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
    {
      id: "lse_v9_02",
      lease_id: "lse_v9_02",
      room_id: ROOM_ID,
      employee_id: EMP_CODEX_ID,
      employee_name: "Codex Builder",
      paths: ["packages/brand/src/tokens.css"],
      status: "active",
      expires_at: ISO_FUTURE,
    },
  ];

  const roomEvents = [
    {
      event_id: "evt_v9_101",
      seq: 101,
      type: "room.message",
      data: {
        actor_type: "human",
        actor_id: USER_ID,
        actor_name: "Alex Rivera",
        created_at: "2026-12-16T04:55:00.000Z",
        body: "@claude-code @codex-builder coordinate the OAuth PKCE redirect hardening and keep `apps/api/src/oauth-route.ts` leased until tests pass.",
      },
    },
    {
      event_id: "evt_v9_102",
      seq: 102,
      type: "lease.acquired",
      data: {
        actor_type: "employee",
        actor_id: EMP_CLAUDE_ID,
        actor_name: "Claude Code",
        created_at: "2026-12-16T04:55:18.000Z",
        path: "apps/api/src/oauth-route.ts",
        paths: ["apps/api/src/oauth-route.ts"],
        ttl_seconds: 900,
        body: "Acquired deterministic file lease on `apps/api/src/oauth-route.ts`.",
      },
    },
    {
      event_id: "evt_v9_103",
      seq: 103,
      type: "agent.activity",
      data: {
        actor_type: "employee",
        actor_id: EMP_CLAUDE_ID,
        actor_name: "Claude Code",
        created_at: "2026-12-16T04:56:04.000Z",
        tool_name: "vitest.run",
        thought:
          "Validating exact redirect_uri host binding and S256 PKCE verifier length before updating consent handshake.",
        arguments: { target: "test/mcp-oauth.test.ts" },
        tool_result: "14/14 assertions passed in 312ms",
        diff: [
          "--- a/apps/api/src/oauth-route.ts",
          "+++ b/apps/api/src/oauth-route.ts",
          "@@ -84,4 +84,6 @@ export function validateRedirect(uri: string) {",
          "-  return uri.startsWith('http://127.0.0.1');",
          "+  const parsed = new URL(uri);",
          "+  return parsed.hostname === '127.0.0.1' && parsed.protocol === 'http:';",
          " }",
        ].join("\n"),
        body: "Hardened PKCE redirect validation and verified 14/14 unit tests.",
      },
    },
    {
      event_id: "evt_v9_104",
      seq: 104,
      type: "approval.requested",
      data: {
        actor_type: "employee",
        actor_id: EMP_GEMINI_ID,
        actor_name: "Gemini Reviewer",
        created_at: "2026-12-16T04:58:12.000Z",
        approval_id: "apr_v9_01",
        requires_approval: true,
        risk_level: "high",
        action: "Merge PR #418 to release branch",
        digest: "sha256:9f84c2e1...a703",
        body: "Awaiting human SHA-256 confirmation before dispatching signed release webhook.",
      },
    },
  ];

  const collabDoc = {
    id: "doc_v9_01",
    org_id: ORG_ID,
    room_id: ROOM_ID,
    title: "V9 Optical Architecture Spec",
    yjs_state_b64: "AQID",
    yjs_sv_b64: "AA==",
    plain_text:
      "# Kumiro V9 Optical Spec\n\nAll surfaces share Optical Alabaster canvas, Electric Cobalt accents, and deterministic multi-agent lease visibility.",
    version: 3,
    updated_by_type: "employee",
    updated_by_id: EMP_CLAUDE_ID,
    created_at: ISO_NOW,
    updated_at: ISO_NOW,
    cursors: [
      {
        doc_id: "doc_v9_01",
        org_id: ORG_ID,
        room_id: ROOM_ID,
        actor_type: "human",
        actor_id: USER_ID,
        display_name: "Alex Rivera",
        color: brandThemes.light.accent,
        anchor: 12,
        head: 12,
        status: "editing",
        updated_at: ISO_NOW,
      },
      {
        doc_id: "doc_v9_01",
        org_id: ORG_ID,
        room_id: ROOM_ID,
        actor_type: "employee",
        actor_id: EMP_CLAUDE_ID,
        display_name: "Claude Code",
        color: brandThemes.light.violet,
        anchor: 48,
        head: 48,
        status: "viewing",
        updated_at: ISO_NOW,
      },
    ],
  };

  const collabArtifacts = [
    {
      id: "art_v9_01",
      org_id: ORG_ID,
      room_id: ROOM_ID,
      kind: "doc",
      title: "V9 Launch Verification Runbook",
      doc_id: "doc_v9_01",
      content: { markdown: "# Launch Runbook\n\nVerify zero legacy warm tones and WCAG AA." },
      review_status: "in_review",
      current_version: 2,
      created_by_type: "human",
      created_by_id: USER_ID,
      created_at: ISO_NOW,
      updated_at: ISO_NOW,
    },
    {
      id: "art_v9_02",
      org_id: ORG_ID,
      room_id: ROOM_ID,
      kind: "board",
      title: "Release Readiness Board",
      doc_id: null,
      content: {
        columns: [
          { id: "todo", title: "Queued", cards: [{ id: "c1", title: "Audit mobile 375px" }] },
          { id: "done", title: "Verified", cards: [{ id: "c2", title: "Convergence Prism SVG" }] },
        ],
      },
      review_status: "approved",
      current_version: 1,
      created_by_type: "employee",
      created_by_id: EMP_CODEX_ID,
      created_at: ISO_NOW,
      updated_at: ISO_NOW,
    },
  ];

  const statusPublic = {
    overall: "operational",
    generated_at: ISO_NOW,
    components: [
      { slug: "api-gateway", name: "API & MCP Gateway", status: "operational" },
      { slug: "room-realtime", name: "Room Realtime Durable Objects", status: "operational" },
      { slug: "agent-bridge", name: "Local Bridge & Cloud Runners", status: "operational" },
      { slug: "oauth-auth", name: "OAuth 2.1 & Access Control", status: "operational" },
      { slug: "billing-webhooks", name: "Dodo Billing & Webhooks", status: "operational" },
    ],
    incidents: [
      {
        id: "inc_demo_01",
        title: "Elevated WebSocket reconnect latency in ap-northeast",
        status: "resolved",
        severity: "minor",
        created_at: "2026-12-10T02:15:00.000Z",
        resolved_at: "2026-12-10T02:38:00.000Z",
        summary: "Automatically rerouted edge sessions with zero dropped room sequence numbers.",
      },
    ],
  };

  return {
    rooms,
    employees,
    tasks,
    leases,
    roomEvents,
    collabDoc,
    collabArtifacts,
    builtinPacks,
    statusPublic,
  };
}

async function installApiMocks(page, originUrl, mocks, surfaceKey = "consoleAll") {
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
      path.startsWith("/oauth/");

    if (!isApiCall) {
      return await route.continue();
    }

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
          "access-control-allow-headers": "content-type,authorization,idempotency-key",
        },
      });
    }

    // Public W8 status & changelog
    if (path === "/v1/status/public") return await respond(mocks.statusPublic);
    if (path === "/v1/changelog/public") {
      return await respond({
        entries: [
          {
            id: "chg_v9_01",
            slug: "v9-optical-control-room",
            version_tag: "v0.9.0",
            category: "feature",
            title_en: "V9 Optical Control Room & 3-Pane Studio",
            title_vi: "Không gian Điều phối Quang học V9 & Phòng Studio 3-Pane",
            title_ja: "V9 オプティカル制御ルーム & 3ペインスタジオ",
            summary_en:
              "Unified 5 Core Hubs, Glass-Box thought and tool streaming, deterministic path lease chips, and resizable Contextual Stage.",
            summary_vi:
              "Hợp nhất 5 Core Hubs, luồng suy luận Glass-Box, nhãn khóa đường dẫn xác định và khung Stage co giãn.",
            summary_ja:
              "5つのコアハブ、Glass-Box推論トレース、確定パスリース、リサイズ可能なステージを統合しました。",
            published_at: "2026-12-16T00:00:00.000Z",
          },
          {
            id: "chg_v9_02",
            slug: "hardened-mcp-oauth-pkce",
            version_tag: "v0.8.4",
            category: "reliability",
            title_en: "Hardened MCP OAuth 2.1 PKCE Consent Flow",
            title_vi: "Gia cố luồng cấp quyền MCP OAuth 2.1 PKCE",
            title_ja: "MCP OAuth 2.1 PKCE 同意フローの強化",
            summary_en:
              "Server-verified client identities, exact loopback redirect enforcement, and scoped employee binding for desktop MCP agents.",
            summary_vi:
              "Xác minh định danh client phía máy chủ và kiểm tra redirect loopback chính xác cho agent MCP.",
            summary_ja:
              "サーバー検証済みクライアント識別子と厳密なループバックリダイレクト検証を適用しました。",
            published_at: "2026-12-14T00:00:00.000Z",
          },
          {
            id: "chg_v9_03",
            slug: "tri-locale-docs-hub",
            version_tag: "v0.8.2",
            category: "docs",
            title_en: "Interactive Docs Hub & 1-Click MCP Quickstarts",
            title_vi: "Trung tâm Tài liệu tương tác & Quickstart MCP 1 chạm",
            title_ja: "インタラクティブドキュメントハブとワンクリックMCPクイックスタート",
            summary_en:
              "Full EN/VI/JA documentation hub with keyboard slash search, live status telemetry, and copy-ready IDE deep-links.",
            summary_vi:
              "Tài liệu đa ngôn ngữ EN/VI/JA với tìm kiếm nhanh phím / và liên kết cài đặt IDE 1 chạm.",
            summary_ja:
              "EN/VI/JA対応ドキュメントハブ、キーボード検索、IDEディープリンクを提供しました。",
            published_at: "2026-12-12T00:00:00.000Z",
          },
        ],
      });
    }

    // Auth / Session / MCP OAuth
    if (path.endsWith("/auth/me") || path.endsWith("/session")) {
      return await respond({
        user: SESSION_FIXTURE.user,
        workspaces: SESSION_FIXTURE.workspaces,
        org_id: ORG_ID,
      });
    }
    if (
      path.includes("/oauth/mcp/client-info") ||
      path.includes("/oauth/mcp/consent") ||
      path.includes("/oauth/authorize")
    ) {
      return await respond({
        client_id: "cli_claude_desktop",
        client_name: "Claude Code MCP Desktop",
        verified: true,
        scopes: ["room.read", "room.message.send", "task.read", "lease.acquire"],
        redirect_uri: "http://127.0.0.1:54321/cb",
        workspace: WORKSPACE_PRIMARY,
      });
    }

    // Admin endpoints
    if (path === "/admin/me") {
      return await respond({
        permission: "platform.admin",
        admin: { email_hash: "sha256_demo_admin", role: "platform_admin" },
      });
    }
    if (path === "/admin/overview") {
      return await respond({
        orgs: 184,
        rooms: 742,
        online_agents: 63,
        errors_24h: 2,
        tasks_by_state: {
          COMPLETED: 1420,
          WORKING: 84,
          QUEUED: 39,
          BLOCKED: 7,
        },
      });
    }
    if (path === "/admin/telemetry" || path === "/admin/w1/telemetry") {
      return await respond({
        total_requests: 94210,
        error_5xx_count: 2,
        do_busy_count: 0,
        max_latency_ms: 192,
        p95_latency_ms: 48,
        metrics: [
          {
            route_group: "orgs.rooms",
            request_count: 48200,
            error_5xx_count: 0,
            do_busy_count: 0,
            queue_depth: 1,
            max_latency_ms: 140,
            p95_latency_ms: 34,
          },
          {
            route_group: "mcp.gateway",
            request_count: 31400,
            error_5xx_count: 1,
            do_busy_count: 0,
            queue_depth: 2,
            max_latency_ms: 192,
            p95_latency_ms: 52,
          },
        ],
        webhooks: [],
      });
    }
    if (path.startsWith("/admin/rate-limits") || path.startsWith("/admin/w1/rate-limits")) {
      return await respond({ policies: [], events: [] });
    }
    if (path === "/admin/orgs") {
      return await respond({
        items: [
          {
            id: ORG_ID,
            name: "Kumiro Core Studio",
            slug: "kumiro-core-studio",
            plan: "team",
            status: "active",
            locked: false,
            rooms_count: 12,
            created_at: ISO_NOW,
          },
          {
            id: SECOND_ORG_ID,
            name: "Kumiro Staging Lab",
            slug: "kumiro-staging-lab",
            plan: "pro",
            status: "active",
            locked: false,
            rooms_count: 4,
            created_at: ISO_NOW,
          },
        ],
      });
    }
    if (path.startsWith("/admin/")) {
      return await respond({ items: [], webhooks: [], policies: [], events: [] });
    }

    // Console /orgs/:id/me & Rooms & Events & V7 Ops
    if (path.endsWith("/me") && path.startsWith("/orgs/")) {
      return await respond({
        user_id: USER_ID,
        display_name: "Alex Rivera",
        session_id: "hs_v9_demo",
        expires_at: ISO_FUTURE,
        organization: WORKSPACE_PRIMARY,
        owner: true,
        permissions: ["organization.policy.manage", "room.read", "task.create"],
      });
    }
    if (path.endsWith("/ops/board")) {
      return await respond({
        tasks: mocks.tasks.map((t) => ({
          task_id: t.id,
          title: t.title,
          status: t.state,
          assignee_id: t.assignee_id,
          blocked_by: t.state === "BLOCKED" ? ["tsk_v9_01"] : [],
        })),
        next_offset: null,
      });
    }
    if (path.endsWith("/ops/artifacts")) {
      return await respond({ artifacts: [] });
    }
    if (path.endsWith("/bot-templates")) {
      return await respond({
        templates: [
          {
            id: "muse",
            name: "Claude Architect",
            role: "Lead architecture & code review",
            defaultProtocol: "mcp",
            supportedProtocols: ["mcp", "a2a", "rest"],
          },
        ],
      });
    }
    if (path.endsWith("/playbooks")) {
      return await respond({
        playbooks: [
          {
            id: "pr-review-triage",
            name: "PR Security Triage",
            description: "Run multi-agent PR diff and lease audit",
          },
        ],
      });
    }
    if (path.endsWith("/rooms")) return await respond({ items: mocks.rooms, rooms: mocks.rooms });
    if (path.match(/\/rooms\/[^/]+$/)) {
      return await respond({
        room: mocks.rooms[0],
        head_seq: 104,
        members: mocks.employees.map((e) => ({
          employee_id: e.id,
          display_name: e.display_name,
          status: e.status,
          joined_at: e.created_at,
        })),
        presence: mocks.employees.map((e) => ({
          employee_id: e.id,
          state: "online",
          active_work_count: 1,
          last_heartbeat_at: ISO_NOW,
        })),
        task_counts: [
          { state: "QUEUED", n: 1 },
          { state: "WORKING", n: 1 },
          { state: "BLOCKED", n: 1 },
          { state: "COMPLETED", n: 1 },
        ],
        deliveries: [],
      });
    }
    if (path.endsWith("/events") || path.includes("/messages")) {
      const v7Events = [
        {
          event_id: "evt_v7_101",
          seq: 101,
          type: "message.created",
          data: {
            actor_type: "human",
            actor_id: USER_ID,
            actor_name: "Alex Rivera",
            created_at: "2026-12-16T04:55:00.000Z",
            body: "@claude-code @codex-builder coordinate the OAuth PKCE redirect hardening and keep `apps/api/src/oauth-route.ts` leased until tests pass.",
          },
        },
        {
          event_id: "evt_v7_102",
          seq: 102,
          type: "message.created",
          data: {
            actor_type: "employee",
            actor_id: EMP_CLAUDE_ID,
            actor_name: "Claude Code",
            created_at: "2026-12-16T04:56:04.000Z",
            body: "Acquired file lease on `apps/api/src/oauth-route.ts` and verified 14/14 PKCE redirect assertions.",
          },
        },
      ];
      return await respond({
        head_seq: 104,
        events: surfaceKey === "consoleV7" ? v7Events : mocks.roomEvents,
        items: surfaceKey === "consoleV7" ? v7Events : mocks.roomEvents,
      });
    }
    if (path.endsWith("/snapshot")) {
      return await respond({
        room: mocks.rooms[0],
        employees: mocks.employees,
        events: mocks.roomEvents,
        tasks: mocks.tasks,
        leases: mocks.leases,
        artifacts: mocks.collabArtifacts,
      });
    }
    if (path.match(/\/employees\/[^/]+\/sessions$/)) {
      return await respond({
        sessions: [
          {
            id: "ags_v9_01",
            issued_at: ISO_NOW,
            expires_at: ISO_FUTURE,
          },
        ],
      });
    }
    if (path.endsWith("/pwa/status")) {
      return await respond({
        ok: true,
        enabled: true,
        push_supported: true,
        vapidConfigured: true,
        vapid_public_key: "BEl6_placeholder_v9_vapid_key",
        subscribed: false,
        pushCount: 0,
      });
    }
    if (path.endsWith("/employees") || path.endsWith("/agents")) {
      return await respond({ items: mocks.employees, employees: mocks.employees });
    }
    if (path.endsWith("/tasks")) {
      return await respond({ items: mocks.tasks, tasks: mocks.tasks });
    }
    if (path.endsWith("/leases")) {
      return await respond({ items: mocks.leases, leases: mocks.leases });
    }
    if (path.endsWith("/memory")) {
      return await respond({
        items: [
          {
            id: "mem_v9_01",
            key: "room_note.optical_tokens",
            content: "Optical Alabaster #F6F8FC + Electric Cobalt #2E44E6 locked across surfaces.",
            updated_at: ISO_NOW,
          },
        ],
      });
    }
    if (path.endsWith("/graph")) {
      return await respond({
        nodes: mocks.tasks.map((t) => ({ id: t.id, title: t.title, state: t.state })),
        edges: [{ from: "tsk_v9_01", to: "tsk_v9_03" }],
      });
    }
    if (path.endsWith("/notifications")) {
      return await respond({
        items: [
          {
            id: "ntf_v9_01",
            title: "Human approval requested in #release-control",
            read: false,
            created_at: ISO_NOW,
          },
        ],
      });
    }
    if (path.endsWith("/approvals")) {
      return await respond({
        items: [
          {
            id: "apr_v9_01",
            room_id: ROOM_ID,
            action: "Merge PR #418 to release branch",
            status: "pending",
            created_at: ISO_NOW,
          },
        ],
      });
    }

    // W3 Collab
    if (path.endsWith("/collab/docs")) return await respond({ docs: [mocks.collabDoc] });
    if (path.includes("/collab/docs/doc_v9_01/versions")) {
      return await respond({
        versions: [
          {
            id: "snap_v9_03",
            doc_id: "doc_v9_01",
            org_id: ORG_ID,
            room_id: ROOM_ID,
            version: 3,
            yjs_state_b64: "AQID",
            plain_text: "Optical Alabaster + Electric Cobalt tokens verified.",
            actor_type: "employee",
            actor_id: EMP_CLAUDE_ID,
            restored_from_version: null,
            created_at: ISO_NOW,
          },
          {
            id: "snap_v9_02",
            doc_id: "doc_v9_01",
            org_id: ORG_ID,
            room_id: ROOM_ID,
            version: 2,
            yjs_state_b64: "AQI=",
            plain_text: "Initial V9 optical specification draft.",
            actor_type: "human",
            actor_id: USER_ID,
            restored_from_version: null,
            created_at: "2026-12-16T04:10:00.000Z",
          },
        ],
      });
    }
    if (path.includes("/collab/docs/doc_v9_01/awareness")) {
      return await respond({ cursors: mocks.collabDoc.cursors });
    }
    if (path.includes("/collab/docs/doc_v9_01")) {
      return await respond({ doc: mocks.collabDoc, cursors: mocks.collabDoc.cursors });
    }
    if (path.endsWith("/collab/artifacts"))
      return await respond({ artifacts: mocks.collabArtifacts });
    if (path.includes("/collab/artifacts/")) {
      return await respond({ artifact: mocks.collabArtifacts[0], reviews: [], comments: [] });
    }
    if (path.endsWith("/threads")) return await respond({ threads: [] });
    if (path.endsWith("/collab/shares") || path.endsWith("/shares")) {
      return await respond({ shares: [] });
    }

    // W4 Packs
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
            id: "chat_v9_01",
            org_id: ORG_ID,
            room_id: ROOM_ID,
            employee_id: EMP_CLAUDE_ID,
            channel: "slack",
            external_target_id: "channel-release-control",
            secret_hint: "****v901",
            wake_policy: "allowlist",
            sender_allowlist: ["u_demo_01"],
            status: "active",
            created_by: USER_ID,
            created_at: ISO_NOW,
            updated_at: ISO_NOW,
          },
          {
            id: "chat_v9_02",
            org_id: ORG_ID,
            room_id: ROOM_ID,
            employee_id: EMP_CODEX_ID,
            channel: "discord",
            external_target_id: "channel-pr-triage",
            secret_hint: "****v902",
            wake_policy: "mention",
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
            id: "tool_v9_01",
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
            id: "wh_v9_01",
            org_id: ORG_ID,
            name: "Release Signed Dispatch",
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
            id: "mkt_v9_01",
            publisher_org_id: ORG_ID,
            publisher_user_id: USER_ID,
            slug: "pr-security-a11y-reviewer",
            kind: "agent",
            name: "PR Security & WCAG AA Reviewer",
            summary: "Automated diff audit, lease verification, and WCAG 2.2 contrast checklist.",
            version: "2.1.0",
            moderation_status: "approved",
            price_cents: 0,
            install_count: 64,
            rating_avg: 4.9,
            rating_count: 19,
            created_at: ISO_NOW,
            updated_at: ISO_NOW,
          },
          {
            id: "mkt_v9_02",
            publisher_org_id: ORG_ID,
            publisher_user_id: USER_ID,
            slug: "tri-locale-docs-pack",
            kind: "pack",
            name: "Tri-Locale Docs & Release Pack",
            summary: "Coordinated EN/VI/JA terminology and release notes workflow.",
            version: "1.4.0",
            moderation_status: "approved",
            price_cents: 0,
            install_count: 41,
            rating_avg: 4.8,
            rating_count: 11,
            created_at: ISO_NOW,
            updated_at: ISO_NOW,
          },
        ],
      });
    }

    // W7 Commercial
    if (path.endsWith("/metering")) {
      return await respond({
        period_ym: "2026-12",
        usage: {
          agent_messages: 420,
          tasks_completed: 24,
          runner_minutes: 38,
          storage_bytes: 204800,
          packs_installed: 3,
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
        overage: { billed_status: "disabled_off", overage_enabled: false },
      });
    }
    if (path.endsWith("/billing/v2")) {
      return await respond({
        subscription: {
          org_id: ORG_ID,
          dodo_subscription_id: "sub_v9_pro_01",
          plan_code: "pro",
          billing_interval: "monthly",
          seat_quantity: 1,
          status: "active",
          dunning_attempt: 0,
          cancel_at_period_end: false,
        },
        invoices: [
          {
            id: "inv_v9_01",
            org_id: ORG_ID,
            dodo_invoice_id: "dodo_inv_v9_01",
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
            id: "rb_v9_owner",
            org_id: ORG_ID,
            user_id: USER_ID,
            role: "owner",
            room_scope: [],
            granted_by: USER_ID,
            status: "active",
            created_at: ISO_NOW,
            updated_at: ISO_NOW,
          },
        ],
        groups: [],
        pending_ownership_transfers: [],
      });
    }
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
        usage: { rooms_used: 2, agents_connected: 3 },
      });
    }

    return await respond({ items: [], next_cursor: null });
  });
}

async function runAuditChecks(page, slug, viewportWidth, axeScript) {
  const layout = await page.evaluate((vw) => {
    const scrollWidth = Math.max(
      document.documentElement.scrollWidth,
      document.body ? document.body.scrollWidth : 0,
    );
    const parseRgb = (raw) => {
      const m = String(raw || "").match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
      if (!m) return null;
      return [Number(m[1]), Number(m[2]), Number(m[3])];
    };
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const htmlBg = getComputedStyle(document.documentElement).backgroundColor;
    const rgb = parseRgb(bodyBg) || parseRgb(htmlBg) || [255, 255, 255];
    const rgbAvg = (rgb[0] + rgb[1] + rgb[2]) / 3;
    const offenders = [];
    if (scrollWidth > vw + 1) {
      for (const el of document.querySelectorAll("*")) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.right > vw + 2) {
          offenders.push({
            tag: el.tagName.toLowerCase(),
            cls: String(el.className || "").slice(0, 60),
            right: Math.round(rect.right),
          });
          if (offenders.length >= 5) break;
        }
      }
    }
    return { scrollWidth, rgbAvg: Math.round(rgbAvg * 100) / 100, offenders };
  }, viewportWidth);

  let axeViolations = [];
  if (axeScript) {
    await page.addScriptTag({ content: axeScript });
    const axeResult = await page.evaluate(async () => {
      return await axe.run(document, {
        runOnly: {
          type: "tag",
          values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
        },
      });
    });
    axeViolations = axeResult.violations
      .filter((v) => v.impact === "critical" || v.impact === "serious")
      .map((v) => ({
        id: v.id,
        impact: v.impact,
        help: v.help,
        nodes: v.nodes.slice(0, 3).map((n) => ({
          target: n.target,
          summary: n.failureSummary,
        })),
      }));
  }

  return {
    slug,
    viewportWidth,
    overflow: layout.scrollWidth > viewportWidth + 1,
    scrollWidth: layout.scrollWidth,
    rgbAvg: layout.rgbAvg,
    darkBg: layout.rgbAvg <= 220,
    offenders: layout.offenders,
    axeSeriousOrCritical: axeViolations,
  };
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  rmSync(TMP_BUILDS_ROOT, { recursive: true, force: true });
  mkdirSync(TMP_BUILDS_ROOT, { recursive: true });

  const axePath = discoverAxeCorePath();
  if (!axePath) {
    throw new Error("Could not locate axe-core/axe.min.js; set V9_AXE_CORE_PATH.");
  }
  const axeScript = readFileSync(axePath, "utf8");
  console.log(`[v9-a11y] Loaded axe-core (${(axeScript.length / 1024).toFixed(1)} KB)`);

  const dirs = {
    landing: join(TMP_BUILDS_ROOT, "landing"),
    consoleAll: join(TMP_BUILDS_ROOT, "console-all"),
    consoleV7: join(TMP_BUILDS_ROOT, "console-v7"),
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

    runBuild("@ai-company/admin", dirs.admin, {
      VITE_BRAND_ENV: "local",
      VITE_W7_ADMIN_OPS_ENABLED: "1",
    });

    const helpers = await loadRuntimeHelpers();
    const welcomeEmailHtml = helpers.renderSystemEmailTemplate("welcome", "en", {
      org_name: "Kumiro Core Studio",
      recipient_name: "Alex",
    }).html;

    const srvLanding = await startStaticServer(
      dirs.landing,
      new Map([["/__v9/system-w8-email.html", { status: 200, html: welcomeEmailHtml }]]),
    );
    const srvConsoleAll = await startStaticServer(dirs.consoleAll);
    const srvConsoleV7 = await startStaticServer(dirs.consoleV7);
    const srvAdmin = await startStaticServer(dirs.admin);
    servers.push(srvLanding.server, srvConsoleAll.server, srvConsoleV7.server, srvAdmin.server);

    const originBySurface = {
      landing: srvLanding.url,
      consoleAll: srvConsoleAll.url,
      consoleV7: srvConsoleV7.url,
      admin: srvAdmin.url,
    };

    const mocks = buildMocks(helpers.themes, loadBuiltinPacks());

    const screens = [
      // Landing & Satellites
      {
        section: "Landing",
        slug: "landing-home",
        surface: "landing",
        path: "/",
        pngViewports: [375, 390, 430, 768, 1280, 1440],
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-pricing",
        surface: "landing",
        path: "/pricing",
        pngViewports: [390, 1440],
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-security",
        surface: "landing",
        path: "/security",
        pngViewports: [390, 1440],
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-docs",
        surface: "landing",
        path: "/docs",
        pngViewports: [390, 1440],
        wait: async (page) => {
          await page.getByTestId("w8-docs-search").waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-status",
        surface: "landing",
        path: "/status",
        pngViewports: [1440],
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-changelog",
        surface: "landing",
        path: "/changelog",
        pngViewports: [1440],
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-for-dev",
        surface: "landing",
        path: "/for/dev",
        pngViewports: [1440],
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-support",
        surface: "landing",
        path: "/support",
        pngViewports: [1440],
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Landing",
        slug: "landing-privacy",
        surface: "landing",
        path: "/privacy",
        pngViewports: [1440],
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      // Auth / Onboarding / Consent
      {
        section: "Auth",
        slug: "console-login",
        surface: "consoleAll",
        auth: false,
        path: "/app/login",
        pngViewports: [390, 1440],
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Auth",
        slug: "console-onboarding",
        surface: "consoleAll",
        auth: true,
        path: "/app/onboarding-v2",
        pngViewports: [390, 1440],
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Auth",
        slug: "console-mcp-consent",
        surface: "consoleAll",
        auth: true,
        path: "/app/oauth/mcp/consent?client_id=cli_claude_desktop&redirect_uri=http://127.0.0.1:54321/cb&state=st_v9&code_challenge=ch_v9&code_challenge_method=S256",
        pngViewports: [390, 1440],
        wait: async (page) => {
          await page.getByText("Claude Code MCP Desktop").first().waitFor({ state: "visible" });
        },
      },
      // Room Studio 3-Pane & V7 Studio
      {
        section: "Studio",
        slug: "console-room-studio",
        surface: "consoleAll",
        auth: true,
        path: `/app/rooms/${ROOM_ID}`,
        pngViewports: [375, 390, 430, 768, 1280, 1440],
        wait: async (page) => {
          await page
            .getByText("Merge PR #418 to release branch")
            .first()
            .waitFor({ state: "visible" });
        },
      },
      {
        section: "Studio",
        slug: "console-v7-room",
        surface: "consoleV7",
        auth: true,
        path: `/app/rooms/${ROOM_ID}`,
        pngViewports: [390, 1440],
        wait: async (page) => {
          await page.locator(".roster").waitFor({ state: "visible" });
        },
      },
      // Console 5 Core Hubs
      {
        section: "Console",
        slug: "console-hub",
        surface: "consoleAll",
        auth: true,
        path: "/app/hub",
        pngViewports: [390, 1440],
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-agents",
        surface: "consoleAll",
        auth: true,
        path: "/app/agents",
        pngViewports: [1440],
        wait: async (page) => {
          await page.getByText("Claude Code").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-integrations",
        surface: "consoleAll",
        auth: true,
        path: "/app/integrations",
        pngViewports: [1440],
        wait: async (page) => {
          await page.getByText("channel-release-control").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-packs",
        surface: "consoleAll",
        auth: true,
        path: "/app/packs",
        pngViewports: [390, 1440],
        wait: async (page) => {
          await page.getByTestId("pack-card-dev").waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-marketplace",
        surface: "consoleAll",
        auth: true,
        path: "/app/marketplace",
        pngViewports: [1440],
        wait: async (page) => {
          await page
            .getByText("PR Security & WCAG AA Reviewer")
            .first()
            .waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-collab",
        surface: "consoleAll",
        auth: true,
        path: "/app/collab",
        pngViewports: [1440],
        wait: async (page) => {
          await page.locator("main h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-commercial",
        surface: "consoleAll",
        auth: true,
        path: "/app/commercial",
        pngViewports: [390, 1440],
        wait: async (page) => {
          await page.getByTestId("w7-meter-agent_messages").waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-design-system",
        surface: "consoleAll",
        auth: true,
        path: "/app/design-system",
        pngViewports: [1440],
        wait: async (page) => {
          await page.locator("main h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "Console",
        slug: "console-cmdk",
        surface: "consoleAll",
        auth: true,
        path: "/app/hub",
        pngViewports: [1440],
        wait: async (page) => {
          await page.locator("main h1").first().waitFor({ state: "visible" });
          const modifier = process.platform === "darwin" ? "Meta" : "Control";
          await page.keyboard.press(`${modifier}+k`);
          await page.getByRole("dialog", { name: "Command Palette" }).waitFor({ state: "visible" });
        },
      },
      // Admin & System
      {
        section: "Admin",
        slug: "admin-overview",
        surface: "admin",
        path: "/",
        pngViewports: [390, 1440],
        wait: async (page) => {
          await page.getByRole("heading", { name: "Task states" }).waitFor({ state: "visible" });
        },
      },
      {
        section: "Admin",
        slug: "admin-orgs",
        surface: "admin",
        path: "/orgs",
        pngViewports: [1440],
        wait: async (page) => {
          await page.getByText("Kumiro Core Studio").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "System",
        slug: "system-offline",
        surface: "consoleAll",
        auth: false,
        path: "/offline.html",
        pngViewports: [390, 1440],
        wait: async (page) => {
          await page.locator("h1").first().waitFor({ state: "visible" });
        },
      },
      {
        section: "System",
        slug: "system-w8-email",
        surface: "landing",
        path: "/__v9/system-w8-email.html",
        pngViewports: [1440],
        wait: async (page) => {
          await page.getByText("Kumiro Core Studio").first().waitFor({ state: "visible" });
        },
      },
    ];

    const pwMod = await import(
      resolve(ROOT, "apps/web/node_modules/@playwright/test/index.mjs")
    ).catch(async () => await import("@playwright/test"));

    browser = await pwMod.chromium.launch({
      ...(existsSync(CHROME_PATH) ? { executablePath: CHROME_PATH } : {}),
      headless: true,
      args: ["--no-sandbox"],
    });

    const auditRows = [];
    const screenshots = [];
    const failures = [];

    const onlySlug = process.env.V9_ONLY ? process.env.V9_ONLY.trim() : "";
    const activeScreens = onlySlug ? screens.filter((s) => s.slug === onlySlug) : screens;

    for (const vp of ALL_VIEWPORTS) {
      console.log(`\n=== Auditing ${activeScreens.length} screens at ${vp.width}x${vp.height} ===`);
      for (const surfaceKey of Object.keys(originBySurface)) {
        const surfaceScreens = activeScreens.filter((s) => s.surface === surfaceKey);
        if (surfaceScreens.length === 0) continue;

        const originUrl = originBySurface[surfaceKey];
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          isMobile: vp.isMobile,
          hasTouch: vp.hasTouch,
          reducedMotion: "reduce",
          colorScheme: "dark",
        });

        await context.addInitScript((sessionData) => {
          try {
            window.localStorage.setItem("kumiro_locale", "en");
            if (window.sessionStorage.getItem("__v9_unauth") !== "1") {
              window.sessionStorage.setItem("kumiro.session.v1", JSON.stringify(sessionData));
            }
          } catch {
            // ignore storage errors
          }
        }, SESSION_FIXTURE);

        const page = await context.newPage();
        page.setDefaultTimeout(12000);
        page.on("pageerror", (e) => console.error(`  [pageerror:${surfaceKey}] ${e.message}`));
        await page.routeWebSocket("**/*", (ws) => {
          ws.onMessage((msg) => {
            if (typeof msg === "string" && msg.includes("session.hello")) {
              ws.send(JSON.stringify({ v: 1, type: "session.ready", data: { head_seq: 104 } }));
            }
          });
        });
        await installApiMocks(page, originUrl, mocks, surfaceKey);
        await page
          .goto(`${originUrl}/robots.txt`, { waitUntil: "domcontentloaded" })
          .catch(() => {});

        for (const screen of surfaceScreens) {
          await page.evaluate(
            ({ shouldAuth, sessionData }) => {
              try {
                window.localStorage.setItem("kumiro_locale", "en");
                if (shouldAuth) {
                  window.sessionStorage.removeItem("__v9_unauth");
                  window.sessionStorage.setItem("kumiro.session.v1", JSON.stringify(sessionData));
                } else {
                  window.sessionStorage.setItem("__v9_unauth", "1");
                  window.sessionStorage.removeItem("kumiro.session.v1");
                }
              } catch {
                // ignore
              }
            },
            { shouldAuth: Boolean(screen.auth), sessionData: SESSION_FIXTURE },
          );

          try {
            await page.goto(`${originUrl}${screen.path}`, { waitUntil: "load" });
            if (screen.wait) await screen.wait(page, vp);
            await page.waitForTimeout(150);

            const audit = await runAuditChecks(page, screen.slug, vp.width, axeScript);
            auditRows.push(audit);

            if (audit.overflow) {
              failures.push(
                `[OVERFLOW] ${screen.slug}@${vp.width}: scrollWidth=${audit.scrollWidth} offenders=${JSON.stringify(audit.offenders)}`,
              );
            }
            if (audit.darkBg) {
              failures.push(`[DARK_BG] ${screen.slug}@${vp.width}: rgbAvg=${audit.rgbAvg}`);
            }
            if (audit.axeSeriousOrCritical.length > 0) {
              failures.push(
                `[AXE] ${screen.slug}@${vp.width}: ${JSON.stringify(audit.axeSeriousOrCritical)}`,
              );
            }

            if (screen.pngViewports.includes(vp.width)) {
              const filename = `${screen.slug}-${vp.width}.png`;
              const outPath = join(OUT_DIR, filename);
              const buf = await page.screenshot({
                path: outPath,
                fullPage: false,
                animations: "disabled",
              });
              screenshots.push({
                section: screen.section,
                slug: screen.slug,
                viewport: vp.width,
                filename,
                bytes: buf.byteLength,
                scrollWidth: audit.scrollWidth,
                rgbAvg: audit.rgbAvg,
                axeCount: audit.axeSeriousOrCritical.length,
              });
              console.log(
                `  [PNG] ${filename} (${(buf.byteLength / 1024).toFixed(1)} KB, sw=${audit.scrollWidth}, rgb=${audit.rgbAvg}, axe=${audit.axeSeriousOrCritical.length})`,
              );
            } else {
              console.log(
                `  [AUD] ${screen.slug}@${vp.width} (sw=${audit.scrollWidth}, rgb=${audit.rgbAvg}, axe=${audit.axeSeriousOrCritical.length})`,
              );
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const snippet = await page
              .locator("body")
              .innerText()
              .then((t) => t.replace(/\s+/g, " ").slice(0, 260))
              .catch(() => "");
            console.error(`  [ERR] ${screen.slug}@${vp.width}: ${msg}\n    body: ${snippet}`);
            failures.push(`[ERR] ${screen.slug}@${vp.width}: ${msg}`);
          }
        }

        await context.close();
      }
    }

    const summary = {
      generatedAt: new Date().toISOString(),
      viewports: ALL_VIEWPORTS.map((v) => v.width),
      totalAudits: auditRows.length,
      totalScreenshots: screenshots.length,
      totalOverflowFailures: auditRows.filter((r) => r.overflow).length,
      totalDarkBgFailures: auditRows.filter((r) => r.darkBg).length,
      totalAxeSeriousOrCritical: auditRows.reduce(
        (sum, r) => sum + r.axeSeriousOrCritical.length,
        0,
      ),
      failures,
      screenshots,
      auditRows,
    };
    writeFileSync(
      join(OUT_DIR, "audit-summary.json"),
      JSON.stringify(summary, null, 2) + "\n",
      "utf8",
    );

    if (failures.length > 0) {
      console.error(`\n[v9-audit] ${failures.length} failure(s) detected:`);
      for (const f of failures) console.error(" -", f);
      process.exitCode = 1;
    } else {
      console.log(
        `\n[v9-done] ALL ${summary.totalAudits} audits PASSED (0 overflow, 0 darkBg, 0 axe critical/serious) and ${summary.totalScreenshots} PNGs written to docs/v9/screens/`,
      );
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    for (const srv of servers) srv.close();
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
