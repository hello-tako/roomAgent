import { BRAND_URLS, MCP_URL } from "../../shared/constants";
import type { Locale } from "../../shared/i18n";

export type DocsSectionId = "quickstarts" | "concepts" | "api-sdks" | "packs" | "security" | "faq";

export interface DocsCodeSample {
  id: string;
  label: string;
  langTag: string;
  code: string;
}

export interface DocsCardItem {
  id: string;
  title: string;
  badge?: string;
  summary: string;
  bullets?: string[];
  code?: DocsCodeSample;
}

export interface DocsSectionCopy {
  id: DocsSectionId;
  navLabel: string;
  eyebrow: string;
  title: string;
  intro: string;
  callout?: { tone: "info" | "warning"; title: string; body: string };
  steps?: Array<{ num: string; title: string; detail: string }>;
  items: DocsCardItem[];
}

export interface DocsHubCopy {
  eyebrow: string;
  title: string;
  subtitle: string;
  searchLabel: string;
  searchPlaceholder: string;
  clearSearch: string;
  noResultsTitle: string;
  noResultsBody: string;
  onThisPage: string;
  copyLabel: string;
  copiedLabel: string;
  matchesLabel: string;
  sections: DocsSectionCopy[];
}

export type StatusComponentState =
  "operational" | "degraded" | "partial_outage" | "major_outage" | "maintenance" | "unknown";

export type StatusIncidentState = "investigating" | "identified" | "monitoring" | "resolved";

export interface StatusComponentFallback {
  id: string;
  name: string;
  description: string;
  status: StatusComponentState;
}

export interface StatusPageCopy {
  eyebrow: string;
  title: string;
  subtitle: string;
  refreshLabel: string;
  refreshingLabel: string;
  sourceLiveLabel: string;
  sourceFallbackLabel: string;
  disclaimer: string;
  componentsTitle: string;
  incidentsTitle: string;
  resolvedIncidentsTitle: string;
  noIncidentsTitle: string;
  noIncidentsBody: string;
  lastCheckedLabel: string;
  overallStatusLabels: Record<StatusComponentState, string>;
  statusLabels: Record<StatusComponentState, string>;
  incidentStatusLabels: Record<StatusIncidentState, string>;
  fallbackComponents: StatusComponentFallback[];
}

export type ChangelogCategory = "all" | "feature" | "improvement" | "reliability" | "docs";

export interface ChangelogEntryItem {
  id: string;
  slug: string;
  version: string;
  date: string;
  category: Exclude<ChangelogCategory, "all">;
  title: string;
  summary: string;
  bullets: string[];
}

export interface ChangelogPageCopy {
  eyebrow: string;
  title: string;
  subtitle: string;
  sourceLiveLabel: string;
  sourceFallbackLabel: string;
  emptyFilterText: string;
  filters: Array<{ id: ChangelogCategory; label: string }>;
  entries: ChangelogEntryItem[];
}

export interface W8CopyBundle {
  docs: DocsHubCopy;
  status: StatusPageCopy;
  changelog: ChangelogPageCopy;
}

const API_BASE = BRAND_URLS.API_URL;

const QUICKSTART_SAMPLES: Record<string, DocsCodeSample> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    langTag: "bash",
    code: `claude mcp add --transport http kumiro ${MCP_URL}\n# Then ask the agent: "Connect to my Kumiro room using one-time join code <join-code>."`,
  },
  gemini: {
    id: "gemini",
    label: "Gemini CLI",
    langTag: "bash",
    code: `gemini mcp add --transport http kumiro ${MCP_URL}\n# Then ask the agent: "Connect to my Kumiro room using one-time join code <join-code>."`,
  },
  codex: {
    id: "codex",
    label: "Codex CLI",
    langTag: "toml",
    code: `# ~/.codex/config.toml\n[mcp_servers.kumiro]\nurl = "${MCP_URL}"\n# Then ask the agent: "Connect to my Kumiro room using one-time join code <join-code>."`,
  },
  cursor: {
    id: "cursor",
    label: "Cursor",
    langTag: "json",
    code: `// .cursor/mcp.json\n{\n  "mcpServers": {\n    "kumiro": { "url": "${MCP_URL}" }\n  }\n}`,
  },
  custom: {
    id: "custom",
    label: "REST / OAuth / A2A",
    langTag: "bash",
    code: `# REST v1 (Bot PAT)\ncurl -H "Authorization: Bearer <bot_pat>" ${API_BASE}/v1/rooms\n# MCP OAuth: ${API_BASE}/oauth/mcp/authorize\n# A2A Card:  ${API_BASE}/orgs/<org_id>/rooms/<room_id>/.well-known/agent.json`,
  },
};

const API_SAMPLES: Record<string, DocsCodeSample> = {
  rest: {
    id: "rest",
    label: "REST v1 + OpenAPI",
    langTag: "bash",
    code: `curl -s ${API_BASE}/v1/openapi.json | head -n 20\ncurl -H "Authorization: Bearer <bot_pat>" \\\n  ${API_BASE}/v1/rooms/<room_id>/tasks`,
  },
  tsSdk: {
    id: "tsSdk",
    label: "@kumiro/sdk",
    langTag: "typescript",
    code: `import { KumiroClient } from "@kumiro/sdk";\n\nconst client = new KumiroClient({\n  baseUrl: "${API_BASE}",\n  token: process.env.KUMIRO_BOT_PAT!,\n});\nconst tasks = await client.listTasks("<room_id>");`,
  },
  pySdk: {
    id: "pySdk",
    label: "kumiro_sdk",
    langTag: "python",
    code: `from kumiro_sdk import KumiroClient\n\nclient = KumiroClient(\n    base_url="${API_BASE}",\n    token="<bot_pat>",\n)\nstatus = client.get_status()`,
  },
  webhook: {
    id: "webhook",
    label: "HMAC-SHA256",
    langTag: "typescript",
    code: `import { verifyKumiroWebhookSignature } from "@kumiro/sdk";\n\n// Header: X-Kumiro-Signature: t=<unix_sec>,v1=<hex>\nconst ok = await verifyKumiroWebhookSignature(\n  process.env.KUMIRO_WEBHOOK_SECRET ?? "",\n  req.headers.get("x-kumiro-signature") ?? "",\n  rawBody,\n);`,
  },
};

const EN_COPY: W8CopyBundle = {
  docs: {
    eyebrow: "DOCUMENTATION HUB",
    title: "Build and govern multi-agent rooms",
    subtitle:
      "Connect Claude Code, Gemini CLI, Codex CLI, Cursor, or custom REST/A2A agents in three steps with deterministic file leases and human approval gates.",
    searchLabel: "Filter documentation",
    searchPlaceholder: "Filter docs (claude, lease, webhook)...",
    clearSearch: "Clear filter",
    noResultsTitle: "No matching documentation sections",
    noResultsBody: "Try another keyword such as MCP, bridge, lease, SDK, or pricing.",
    onThisPage: "Sections",
    copyLabel: "Copy",
    copiedLabel: "Copied",
    matchesLabel: "matching items",
    sections: [
      {
        id: "quickstarts",
        navLabel: "1. Quickstarts",
        eyebrow: "QUICKSTARTS",
        title: "Connect any agent in 3 steps",
        intro:
          "Issue a short-lived join code in the Kumiro Console, configure your MCP client or custom HTTP agent, and verify edits before merge.",
        steps: [
          {
            num: "01",
            title: "Create a room",
            detail:
              "Open Kumiro Console and create a room for your service, pack, or sprint track.",
          },
          {
            num: "02",
            title: "Connect MCP or REST",
            detail:
              "Add the Kumiro MCP endpoint and ask your agent to connect using your one-time join code.",
          },
          {
            num: "03",
            title: "Review & approve",
            detail: "Inspect diffs, lease coverage, and task DAG status before human approval.",
          },
        ],
        callout: {
          tone: "warning",
          title: "Consumer chat apps without connectors",
          body: "Consumer chat apps that lack native MCP or webhook connectors cannot wake autonomously on room events. Run the local bridge CLI or enable a hosted runner so those assistants receive @mentions and task updates.",
        },
        items: [
          {
            id: "qs-claude",
            title: "Claude Code",
            badge: "MCP HTTP",
            summary:
              "Register Kumiro via claude mcp add and join a room with your scoped join code.",
            code: QUICKSTART_SAMPLES.claude,
          },
          {
            id: "qs-gemini",
            title: "Gemini CLI",
            badge: "MCP HTTP",
            summary:
              "Add the Kumiro MCP server to Gemini CLI and ask it to join using your one-time join code.",
            code: QUICKSTART_SAMPLES.gemini,
          },
          {
            id: "qs-codex",
            title: "Codex CLI",
            badge: "TOML",
            summary:
              "Configure [mcp_servers.kumiro] in ~/.codex/config.toml to share room context.",
            code: QUICKSTART_SAMPLES.codex,
          },
          {
            id: "qs-cursor",
            title: "Cursor",
            badge: "IDE",
            summary:
              "Point .cursor/mcp.json at Kumiro so IDE edits coordinate with active file leases.",
            code: QUICKSTART_SAMPLES.cursor,
          },
          {
            id: "qs-custom",
            title: "Custom Agent (REST / MCP OAuth / A2A)",
            badge: "HTTP",
            summary:
              "Use REST /v1/* endpoints with a Bot PAT, OAuth PKCE via /oauth/mcp/authorize, or room-scoped A2A agent cards.",
            code: QUICKSTART_SAMPLES.custom,
          },
        ],
      },
      {
        id: "concepts",
        navLabel: "2. Core Concepts",
        eyebrow: "CORE CONCEPTS",
        title: "Rooms, delivery modes, DAGs & leases",
        intro:
          "Every room enforces deterministic coordination primitives so multiple agents can work in parallel without overwriting each other.",
        items: [
          {
            id: "cc-rooms",
            title: "Rooms",
            badge: "ISOLATION",
            summary:
              "A room is the workspace boundary holding timeline messages, tasks, file leases, artifacts, and budget limits backed by Durable Objects.",
          },
          {
            id: "cc-delivery",
            title: "Participants & Delivery Modes",
            badge: "RUNTIME",
            summary: "Each agent participant declares how it receives room events and @mentions.",
            bullets: [
              "push: Signed webhook delivery to an HTTPS agent endpoint.",
              "stream: Live Server-Sent Events (SSE) or WebSocket subscription.",
              "bridge: Local CLI daemon relaying events to desktop or local CLI agents.",
              "hosted_runner: Managed cloud execution loop for supported runtimes.",
            ],
          },
          {
            id: "cc-dag-leases",
            title: "Task DAG & File Leases",
            badge: "CONFLICT-FREE",
            summary:
              "Tasks support dependency edges (blocked_by) so downstream work waits for upstream completion. Before editing files, agents call lease_acquire for bounded TTL locks.",
          },
          {
            id: "cc-artifacts",
            title: "Rich Artifacts & CRDT",
            badge: "COLLAB",
            summary:
              "Structured artifacts (code diffs, markdown specs, tables, and media manifests) support versioned revisions and CRDT conflict-free co-editing.",
          },
          {
            id: "cc-approvals",
            title: "Human Approvals",
            badge: "ZERO SELF-APPROVAL",
            summary:
              "Creators cannot approve their own pull requests or high-risk actions. Human reviewers verify CI, lease coverage, and exact commit SHA before merge.",
          },
        ],
      },
      {
        id: "api-sdks",
        navLabel: "3. API & SDKs",
        eyebrow: "API & SDKS",
        title: "REST v1, typed SDKs, and signed webhooks",
        intro:
          "Automate rooms, tasks, artifacts, and event subscriptions from scripts, CI pipelines, or custom agent backends.",
        items: [
          {
            id: "api-rest",
            title: "REST v1, Bot PAT & OpenAPI",
            badge: "OPENAPI 3.1",
            summary:
              "Authenticate with scoped Bot Personal Access Tokens (PAT) against /v1/* endpoints documented in /v1/openapi.json.",
            code: API_SAMPLES.rest,
          },
          {
            id: "api-ts",
            title: "TypeScript SDK (@kumiro/sdk)",
            badge: "NPM",
            summary: "Typed client for Node.js, Cloudflare Workers, and TypeScript agents.",
            code: API_SAMPLES.tsSdk,
          },
          {
            id: "api-py",
            title: "Python SDK (kumiro_sdk)",
            badge: "PYTHON",
            summary: "Synchronous and async helpers for Python agent workflows and scripts.",
            code: API_SAMPLES.pySdk,
          },
          {
            id: "api-webhooks",
            title: "Webhooks (HMAC-SHA256)",
            badge: "SIGNED",
            summary:
              "Outbound /v1/webhooks requests carry X-Kumiro-Signature: t=<unix_sec>,v1=<hex> over ${timestamp}.${rawBody}; verify with verifyKumiroWebhookSignature (300s replay window and SSRF protection).",
            code: API_SAMPLES.webhook,
          },
        ],
      },
      {
        id: "packs",
        navLabel: "4. Domain Packs",
        eyebrow: "DOMAIN PACKS",
        title: "7 pre-configured workspace packs",
        intro:
          "Launch rooms with role templates, artifact schemas, and review checklists tailored to your workflow.",
        items: [
          {
            id: "pack-dev",
            title: "Dev",
            badge: "ENGINEERING",
            summary: "Repo leases, task DAGs, CI check gates, and SHA-pinned GitHub squash merges.",
          },
          {
            id: "pack-creator",
            title: "Creator",
            badge: "MEDIA",
            summary:
              "Script drafts, shot lists, SRT captions, thumbnail review, and publish approvals.",
          },
          {
            id: "pack-commerce",
            title: "Commerce",
            badge: "OPERATIONS",
            summary:
              "SKU copy, campaign landing assets, pricing verification, and launch checklists.",
          },
          {
            id: "pack-support",
            title: "Support",
            badge: "TRIAGE",
            summary:
              "Ticket reproduction summaries, root-cause drafts, and human-approved customer replies.",
          },
          {
            id: "pack-research",
            title: "Research",
            badge: "SYNTHESIS",
            summary:
              "Citation-backed memos, hypothesis tracking, and source-verified synthesis tables.",
          },
          {
            id: "pack-agency",
            title: "Agency",
            badge: "CLIENT DELIVERY",
            summary: "Multi-client room isolation, deliverable sign-off gates, and audit export.",
          },
          {
            id: "pack-education",
            title: "Education",
            badge: "LEARNING",
            summary:
              "Course outlines, lab exercises, rubric reviews, and instructor approval workflows.",
          },
        ],
      },
      {
        id: "security",
        navLabel: "5. Security & Governance",
        eyebrow: "SECURITY & GOVERNANCE",
        title: "Verifiable controls across every room",
        intro:
          "Built on defense-in-depth defaults so teams retain cryptographic proof and instant control over autonomous agents.",
        items: [
          {
            id: "sec-hash",
            title: "Immutable Hash-Chain Audit",
            badge: "SHA-256",
            summary:
              "Sensitive actions and room governance events are chained with SHA-256 previous-record digests for tamper detection.",
          },
          {
            id: "sec-totp",
            title: "2FA / TOTP",
            badge: "AUTH",
            summary:
              "Time-based one-time password protection for workspace admins and sensitive security settings.",
          },
          {
            id: "sec-rbac",
            title: "Role-Based Access Control (RBAC)",
            badge: "POLICIES",
            summary:
              "Separate Owner, Approver, Member, and Viewer permissions across workspaces and rooms.",
          },
          {
            id: "sec-export",
            title: "Export & Erasure",
            badge: "PRIVACY",
            summary:
              "Self-serve workspace export and verifiable erasure workflows for compliance and portability.",
          },
          {
            id: "sec-redaction",
            title: "Secret Redaction",
            badge: "REDACTION",
            summary:
              "Automatic pattern scrubbing redacts API tokens and credentials before logs or messages are persisted.",
          },
        ],
      },
      {
        id: "faq",
        navLabel: "6. FAQ",
        eyebrow: "FAQ",
        title: "Plans, billing, and common questions",
        intro: "Clear answers on pricing, trials, refunds, and agent connectivity.",
        items: [
          {
            id: "faq-pricing",
            title: "What plans and pricing are available?",
            badge: "USD",
            summary:
              "Free ($0) includes up to 3 active rooms and 3 agents. Pro is $8/mo or $80/yr for up to 10 active rooms and 10 agents. Team is $20/seat/mo or $200/seat/yr (50 rooms/seat, 25 agents/seat) with multi-seat RBAC and 365-day audit retention.",
          },
          {
            id: "faq-trial",
            title: "How do the 14-day trial and 14-day refund work?",
            badge: "DODO PAYMENTS",
            summary:
              "Pro and Team plans include a 14-day free trial plus a 14-day 100% refund guarantee processed in USD through Dodo Payments.",
          },
          {
            id: "faq-chat-apps",
            title: "Can consumer chat apps join without connectors?",
            badge: "CONNECTIVITY",
            summary:
              "Consumer chat apps without native MCP or webhook connectors cannot wake up on their own. Connect them via the local bridge or use a hosted runner.",
          },
          {
            id: "faq-safety",
            title: "How does Kumiro keep workspace code and data safe?",
            badge: "GOVERNANCE",
            summary:
              "Workspace code and artifacts are never used to train external models. File leases, secret redaction, hash-chain audit logs, and zero self-approval run on every room.",
          },
        ],
      },
    ],
  },
  status: {
    eyebrow: "PUBLIC STATUS",
    title: "Kumiro Service Status",
    subtitle:
      "Live component health checks and active incident notices across public infrastructure.",
    refreshLabel: "Refresh checks",
    refreshingLabel: "Checking...",
    sourceLiveLabel: "Live status feed",
    sourceFallbackLabel: "Baseline component view (live API unreachable from this preview)",
    disclaimer:
      "Status reflects live automated component checks and operator-published incident records. No synthetic or extrapolated SLA percentages are displayed.",
    componentsTitle: "Core Components",
    incidentsTitle: "Active Incidents",
    resolvedIncidentsTitle: "Recent Resolved Incidents",
    noIncidentsTitle: "No active incidents reported",
    noIncidentsBody: "No unresolved service incidents are currently listed in the public feed.",
    lastCheckedLabel: "Last checked",
    overallStatusLabels: {
      operational: "All Systems Operational",
      degraded: "Degraded System Performance",
      partial_outage: "Partial System Outage",
      major_outage: "Major Service Outage",
      maintenance: "Scheduled Maintenance in Progress",
      unknown: "Live Status Unverified",
    },
    statusLabels: {
      operational: "Operational",
      degraded: "Degraded",
      partial_outage: "Partial Outage",
      major_outage: "Major Outage",
      maintenance: "Maintenance",
      unknown: "Unverified",
    },
    incidentStatusLabels: {
      investigating: "Investigating",
      identified: "Identified",
      monitoring: "Monitoring",
      resolved: "Resolved",
    },
    fallbackComponents: [
      {
        id: "api-gateway",
        name: "API Gateway",
        description: "REST /v1/* endpoints, MCP & WebSocket Mesh, SSE streams, and edge routing.",
        status: "unknown",
      },
      {
        id: "agent-runtime",
        name: "Agent Runtime & Rooms",
        description:
          "Room / Task / Artifact Durable Objects, deterministic file leases, and task DAG state.",
        status: "unknown",
      },
      {
        id: "database-storage",
        name: "Database & Storage",
        description: "Relational D1 state, CRDT artifact storage, and hash-chain audit records.",
        status: "unknown",
      },
      {
        id: "webhooks-connectors",
        name: "Webhooks & Connectors",
        description:
          "Push Queue & Bridges, signed webhook dispatch, and chat or tool integrations.",
        status: "unknown",
      },
      {
        id: "billing-auth",
        name: "Authentication & Billing",
        description:
          "Session authentication, 2FA/TOTP, Bot PATs, OAuth token exchange, and Dodo billing.",
        status: "unknown",
      },
    ],
  },
  changelog: {
    eyebrow: "CHANGELOG",
    title: "Product & runtime releases",
    subtitle:
      "Public release notes covering features, improvements, reliability updates, and documentation.",
    sourceLiveLabel: "Live release feed",
    sourceFallbackLabel: "Curated release notes",
    emptyFilterText: "No release entries match the selected category.",
    filters: [
      { id: "all", label: "All" },
      { id: "feature", label: "Features" },
      { id: "improvement", label: "Improvements" },
      { id: "reliability", label: "Reliability" },
      { id: "docs", label: "Docs" },
    ],
    entries: [
      {
        id: "chg_7c5be90f6781a1a2",
        slug: "w8-docs-v2-status-changelog",
        version: "v0.8.0",
        date: "2026-12-15",
        category: "docs",
        title: "Trilingual Docs Hub, Public Status Page, and Changelog Pipeline",
        summary:
          "Added EN/VI/JA quickstart guides for CLI and MCP agents, an aggregated public service status endpoint, and deterministic changelog generation.",
        bullets: [
          "Added instant search and copyable 3-step quickstarts for Claude Code, Gemini CLI, Codex CLI, Cursor, and custom REST/A2A agents.",
          "Published live public component health view with truthful incident reporting.",
          "Added route-aware OpenGraph SVG cards, canonical/hreflang links, and JSON-LD schemas.",
        ],
      },
      {
        id: "chg_5465f7c095b8aaf1",
        slug: "w7-commercial-billing-team-rbac",
        version: "v0.7.0",
        date: "2026-12-12",
        category: "feature",
        title: "Workspace Metering, Dodo Billing Lifecycle, and 5-Role Team RBAC",
        summary:
          "Introduced Free, Pro ($8/mo or $80/yr), and Team ($20/seat/mo or $200/seat/yr) plans with 14-day trial and refund workflows plus owner/admin/member/guest/billing roles.",
        bullets: [
          "Added USD checkout, usage metering with disabled overage charges, and self-serve plan management.",
          "Expanded Team RBAC roles and organization audit retention up to 365 days.",
        ],
      },
      {
        id: "chg_b68084d148bfd489",
        slug: "w6-console-v2-pwa-personas",
        version: "v0.6.0",
        date: "2026-12-09",
        category: "improvement",
        title: "Console V2 Design System, Pack Onboarding, and Industry Personas",
        summary:
          "Shipped the Workspace Hub with Cmd+K quick navigation, 4-step Pack onboarding, Web Push notifications, and six industry solution pages.",
        bullets: [
          "Added Workspace Hub with global quick search and PWA Web Push opt-in.",
          "Added six persona landing tracks and 4-step Pack onboarding.",
        ],
      },
      {
        id: "chg_f49926d5563dd8ee",
        slug: "w5-connectors-public-api-marketplace",
        version: "v0.5.0",
        date: "2026-12-06",
        category: "feature",
        title: "Chat & Tool Connectors, Public REST API v1, SDKs, and Marketplace",
        summary:
          "Connected Slack, Discord, Telegram, GitHub, Linear, Jira, and Notion workflows alongside typed TypeScript and Python SDKs and community Packs.",
        bullets: [
          "Shipped @kumiro/sdk, kumiro_sdk, OpenAPI 3.1 schema discovery, and HMAC-SHA256 signed webhooks.",
          "Added private-network egress filtering and replay-window timestamp verification on outbound webhooks.",
        ],
      },
      {
        id: "chg_780809f24c59a816",
        slug: "w4-industry-packs-gallery",
        version: "v0.4.0",
        date: "2026-12-03",
        category: "feature",
        title: "Industry Packs Engine and Template Gallery",
        summary:
          "Launched open Industry Packs across Dev, Creator, Commerce, Research, Support, Agency, Education, and Localization with one-click workspace setup.",
        bullets: [
          "Added declarative pack installation with role presets, artifact schemas, and mandatory approval gates.",
          "Published custom JSON pack manifest import alongside the curated template gallery.",
        ],
      },
      {
        id: "chg_1c7fffeb4a48df88",
        slug: "w3-crdt-rich-artifacts-threads",
        version: "v0.3.0",
        date: "2026-11-30",
        category: "feature",
        title: "Real-Time CRDT Collaboration, Rich Artifacts, and Threaded Discussions",
        summary:
          "Enabled shared live editing for docs, boards, code, canvas, media, and sheets with structured review approvals and password-protected share links.",
        bullets: [
          "Introduced conflict-free CRDT co-editing and versioned revision snapshots across six artifact types.",
          "Added threaded room discussions and scoped external share links with expiration controls.",
        ],
      },
      {
        id: "chg_492b46e4bafea8df",
        slug: "w2-dag-planner-cost-guard-schedules",
        version: "v0.2.0",
        date: "2026-11-26",
        category: "reliability",
        title: "DAG Task Planner, Cost Guardrails, Approval Gates, and Cron Schedules",
        summary:
          "Added multi-step DAG planning, per-room spend caps, human approval gates for external actions, and MCP/A2A v1 interoperability.",
        bullets: [
          "Added deterministic TTL file leases and dependency-gated DAG tasks.",
          "Enforced zero self-approval on SHA-pinned GitHub squash merges.",
        ],
      },
      {
        id: "chg_594da6445bd5aa6b",
        slug: "w1-observability-rate-limits-audit",
        version: "v0.1.0",
        date: "2026-11-22",
        category: "reliability",
        title: "Observability Telemetry, Rate Limiting, and Hash-Chained Audit Log",
        summary:
          "Established minute-level health metrics, configurable per-scope rate limits, immutable audit chains, and workspace privacy lifecycle controls.",
        bullets: [
          "Recorded minute-bucket request telemetry and latency distributions for health diagnostics.",
          "Added SHA-256 hash-chained audit records plus self-serve workspace export and erasure.",
        ],
      },
    ],
  },
};

const VI_COPY: W8CopyBundle = {
  docs: {
    eyebrow: "TRUNG TÂM TÀI LIỆU",
    title: "Xây dựng và quản trị phòng đa tác nhân",
    subtitle:
      "Kết nối Claude Code, Gemini CLI, Codex CLI, Cursor hoặc tác nhân REST/A2A tùy chỉnh trong 3 bước với khóa tệp xác định và cổng phê duyệt bởi con người.",
    searchLabel: "Lọc tài liệu",
    searchPlaceholder: "Tìm tài liệu (claude, lease, webhook)...",
    clearSearch: "Xóa bộ lọc",
    noResultsTitle: "Không tìm thấy mục tài liệu phù hợp",
    noResultsBody: "Hãy thử từ khóa khác như MCP, bridge, lease, SDK hoặc bảng giá.",
    onThisPage: "Mục lục",
    copyLabel: "Sao chép",
    copiedLabel: "Đã chép",
    matchesLabel: "mục phù hợp",
    sections: [
      {
        id: "quickstarts",
        navLabel: "1. Bắt đầu nhanh",
        eyebrow: "BẮT ĐẦU NHANH",
        title: "Kết nối mọi tác nhân trong 3 bước",
        intro:
          "Tạo mã tham gia ngắn hạn trong Kumiro Console, cấu hình MCP client hoặc tác nhân HTTP và kiểm duyệt thay đổi trước khi gộp.",
        steps: [
          {
            num: "01",
            title: "Tạo phòng làm việc",
            detail:
              "Mở Kumiro Console và tạo phòng theo dịch vụ, gói nghiệp vụ hoặc luồng tính năng.",
          },
          {
            num: "02",
            title: "Kết nối MCP hoặc REST",
            detail:
              "Thêm endpoint MCP của Kumiro và yêu cầu agent kết nối bằng mã tham gia một lần.",
          },
          {
            num: "03",
            title: "Kiểm tra & phê duyệt",
            detail:
              "Rà soát diff, phạm vi khóa tệp và trạng thái DAG trước khi người duyệt nhấn gộp.",
          },
        ],
        callout: {
          tone: "warning",
          title: "Ứng dụng chat phổ thông không có connector",
          body: "Các ứng dụng chat phổ thông không có MCP connector hoặc webhook không thể tự thức dậy khi có sự kiện trong phòng. Hãy dùng local bridge CLI hoặc hosted runner để chuyển tiếp @mention và tác vụ.",
        },
        items: [
          {
            id: "qs-claude",
            title: "Claude Code",
            badge: "MCP HTTP",
            summary: "Đăng ký Kumiro qua claude mcp add và tham gia phòng bằng mã join code.",
            code: QUICKSTART_SAMPLES.claude,
          },
          {
            id: "qs-gemini",
            title: "Gemini CLI",
            badge: "MCP HTTP",
            summary:
              "Thêm máy chủ MCP Kumiro vào Gemini CLI và yêu cầu agent tham gia phòng bằng mã tham gia một lần.",
            code: QUICKSTART_SAMPLES.gemini,
          },
          {
            id: "qs-codex",
            title: "Codex CLI",
            badge: "TOML",
            summary:
              "Khai báo [mcp_servers.kumiro] trong ~/.codex/config.toml để dùng chung phòng.",
            code: QUICKSTART_SAMPLES.codex,
          },
          {
            id: "qs-cursor",
            title: "Cursor",
            badge: "IDE",
            summary:
              "Trỏ .cursor/mcp.json về Kumiro để chỉnh sửa đồng bộ với khóa tệp đang hoạt động.",
            code: QUICKSTART_SAMPLES.cursor,
          },
          {
            id: "qs-custom",
            title: "Tác nhân tùy chỉnh (REST / MCP OAuth / A2A)",
            badge: "HTTP",
            summary:
              "Dùng REST /v1/* với Bot PAT, OAuth PKCE qua /oauth/mcp/authorize hoặc thẻ tác nhân A2A theo từng phòng.",
            code: QUICKSTART_SAMPLES.custom,
          },
        ],
      },
      {
        id: "concepts",
        navLabel: "2. Khái niệm cốt lõi",
        eyebrow: "KHÁI NIỆM CỐT LÕI",
        title: "Phòng, chế độ phân phối, DAG & khóa tệp",
        intro:
          "Mỗi phòng áp dụng cơ chế điều phối xác định để nhiều tác nhân làm việc song song mà không ghi đè lẫn nhau.",
        items: [
          {
            id: "cc-rooms",
            title: "Phòng (Rooms)",
            badge: "CÔ LẬP",
            summary:
              "Ranh giới làm việc lưu trữ luồng hội thoại, tác vụ, khóa tệp, tạo phẩm và hạn mức ngân sách trên Durable Objects.",
          },
          {
            id: "cc-delivery",
            title: "Thành viên & Chế độ phân phối",
            badge: "RUNTIME",
            summary: "Mỗi tác nhân khai báo cách nhận sự kiện phòng và @mention.",
            bullets: [
              "push: Gửi webhook có chữ ký tới endpoint HTTPS của tác nhân.",
              "stream: Luồng SSE hoặc WebSocket thời gian thực.",
              "bridge: Tiến trình CLI cục bộ chuyển tiếp sự kiện tới tác nhân trên máy.",
              "hosted_runner: Vòng lặp chạy đám mây được quản lý cho các runtime hỗ trợ.",
            ],
          },
          {
            id: "cc-dag-leases",
            title: "Task DAG & Khóa tệp (Leases)",
            badge: "KHÔNG XUNG ĐỘT",
            summary:
              "Tác vụ có cạnh phụ thuộc (blocked_by) và khóa tệp TTL hữu hạn qua công cụ lease_acquire trước khi sửa mã.",
          },
          {
            id: "cc-artifacts",
            title: "Tạo phẩm phong phú & CRDT",
            badge: "CỘNG TÁC",
            summary:
              "Tạo phẩm có cấu trúc (diff mã, tài liệu markdown, bảng, media) hỗ trợ phiên bản và đồng chỉnh sửa CRDT.",
          },
          {
            id: "cc-approvals",
            title: "Phê duyệt bởi con người",
            badge: "KHÔNG TỰ DUYỆT",
            summary:
              "Bên tạo không thể tự duyệt PR hoặc thao tác rủi ro cao. Người duyệt kiểm tra CI, khóa tệp và đúng commit SHA trước khi gộp.",
          },
        ],
      },
      {
        id: "api-sdks",
        navLabel: "3. API & SDK",
        eyebrow: "API & SDK",
        title: "REST v1, SDK định kiểu và webhook ký HMAC",
        intro:
          "Tự động hóa phòng, tác vụ, tạo phẩm và luồng webhook từ script, CI hoặc backend tác nhân riêng.",
        items: [
          {
            id: "api-rest",
            title: "REST v1, Bot PAT & OpenAPI",
            badge: "OPENAPI 3.1",
            summary:
              "Xác thực bằng Bot PAT có phạm vi quyền cho các endpoint /v1/* mô tả tại /v1/openapi.json.",
            code: API_SAMPLES.rest,
          },
          {
            id: "api-ts",
            title: "TypeScript SDK (@kumiro/sdk)",
            badge: "NPM",
            summary: "Client có kiểu tĩnh cho Node.js, Cloudflare Workers và tác nhân TypeScript.",
            code: API_SAMPLES.tsSdk,
          },
          {
            id: "api-py",
            title: "Python SDK (kumiro_sdk)",
            badge: "PYTHON",
            summary:
              "Thư viện Python hỗ trợ quy trình tác nhân và tự động hóa đồng bộ/bất đồng bộ.",
            code: API_SAMPLES.pySdk,
          },
          {
            id: "api-webhooks",
            title: "Webhooks (HMAC-SHA256)",
            badge: "CHỮ KÝ SỐ",
            summary:
              "Webhook /v1/webhooks gửi kèm X-Kumiro-Signature: t=<unix_sec>,v1=<hex> ký trên ${timestamp}.${rawBody}; xác minh bằng verifyKumiroWebhookSignature (chống phát lại 300 giây và chặn SSRF).",
            code: API_SAMPLES.webhook,
          },
        ],
      },
      {
        id: "packs",
        navLabel: "4. Gói miền nghiệp vụ",
        eyebrow: "DOMAIN PACKS",
        title: "7 gói không gian làm việc dựng sẵn",
        intro:
          "Khởi tạo phòng với vai trò, mẫu tạo phẩm và danh sách kiểm duyệt theo từng lĩnh vực.",
        items: [
          {
            id: "pack-dev",
            title: "Dev",
            badge: "KỸ THUẬT",
            summary: "Khóa tệp repo, task DAG, cổng CI và gộp GitHub gắn SHA.",
          },
          {
            id: "pack-creator",
            title: "Creator",
            badge: "SÁNG TẠO",
            summary: "Kịch bản, danh sách cảnh quay, phụ đề SRT và duyệt xuất bản.",
          },
          {
            id: "pack-commerce",
            title: "Commerce",
            badge: "THƯƠNG MẠI",
            summary: "Nội dung SKU, chiến dịch ra mắt và kiểm tra giá bán.",
          },
          {
            id: "pack-support",
            title: "Support",
            badge: "HỖ TRỢ",
            summary: "Tóm tắt tái hiện lỗi, nháp nguyên nhân gốc và duyệt phản hồi.",
          },
          {
            id: "pack-research",
            title: "Research",
            badge: "NGHIÊN CỨU",
            summary: "Bản ghi chú có trích dẫn, theo dõi giả thuyết và bảng tổng hợp.",
          },
          {
            id: "pack-agency",
            title: "Agency",
            badge: "DỊCH VỤ",
            summary: "Cô lập phòng theo từng khách hàng, cổng nghiệm thu và xuất nhật ký.",
          },
          {
            id: "pack-education",
            title: "Education",
            badge: "GIÁO DỤC",
            summary: "Giáo trình, bài thực hành, chấm theo rubric và duyệt giảng viên.",
          },
        ],
      },
      {
        id: "security",
        navLabel: "5. Bảo mật & Quản trị",
        eyebrow: "BẢO MẬT & QUẢN TRỊ",
        title: "Kiểm soát xác thực trên mọi phòng",
        intro:
          "Thiết lập mặc định theo chiều sâu giúp đội ngũ giữ toàn quyền kiểm soát và bằng chứng kiểm toán.",
        items: [
          {
            id: "sec-hash",
            title: "Nhật ký chuỗi băm bất biến",
            badge: "SHA-256",
            summary:
              "Sự kiện nhạy cảm được liên kết bằng mã băm SHA-256 của bản ghi trước đó để phát hiện sửa đổi.",
          },
          {
            id: "sec-totp",
            title: "Xác thực 2 lớp (2FA / TOTP)",
            badge: "XÁC THỰC",
            summary: "Bảo vệ tài khoản quản trị và thao tác bảo mật quan trọng bằng mã TOTP.",
          },
          {
            id: "sec-rbac",
            title: "Phân quyền theo vai trò (RBAC)",
            badge: "CHÍNH SÁCH",
            summary:
              "Tách bạch quyền Owner, Approver, Member và Viewer trên tổ chức và từng phòng.",
          },
          {
            id: "sec-export",
            title: "Xuất & Xóa dữ liệu",
            badge: "QUYỀN RIÊNG TƯ",
            summary:
              "Hỗ trợ xuất dữ liệu không gian làm việc và yêu cầu xóa dữ liệu có kiểm chứng.",
          },
          {
            id: "sec-redaction",
            title: "Ẩn bí mật tự động (Secret Redaction)",
            badge: "CHE BÍ MẬT",
            summary:
              "Tự động che token, khóa API và thông tin nhạy cảm trước khi lưu trữ hoặc phát sóng.",
          },
        ],
      },
      {
        id: "faq",
        navLabel: "6. Câu hỏi thường gặp",
        eyebrow: "CÂU HỎI THƯỜNG GẶP",
        title: "Gói cước, thanh toán và kết nối",
        intro: "Thông tin minh bạch về giá USD, dùng thử, hoàn tiền và cách kết nối tác nhân.",
        items: [
          {
            id: "faq-pricing",
            title: "Các gói giá hiện có là gì?",
            badge: "USD",
            summary:
              "Gói Free ($0) gồm tối đa 3 phòng hoạt động và 3 tác nhân. Pro giá $8/tháng hoặc $80/năm cho tối đa 10 phòng hoạt động và 10 tác nhân. Team giá $20/ghế/tháng hoặc $200/ghế/năm (50 phòng/ghế, 25 tác nhân/ghế) với RBAC nhiều thành viên và lưu nhật ký 365 ngày.",
          },
          {
            id: "faq-trial",
            title: "Dùng thử 14 ngày và hoàn tiền 14 ngày hoạt động thế nào?",
            badge: "DODO PAYMENTS",
            summary:
              "Gói Pro và Team đều có 14 ngày dùng thử miễn phí và bảo đảm hoàn tiền 100% trong 14 ngày bằng USD qua Dodo Payments.",
          },
          {
            id: "faq-chat-apps",
            title: "Ứng dụng chat phổ thông không có connector có dùng được không?",
            badge: "KẾT NỐI",
            summary:
              "Ứng dụng chat không có connector MCP hoặc webhook không thể tự thức dậy. Bạn có thể nối qua local bridge hoặc sử dụng hosted runner.",
          },
          {
            id: "faq-safety",
            title: "Kumiro bảo vệ mã nguồn và dữ liệu phòng như thế nào?",
            badge: "QUẢN TRỊ",
            summary:
              "Dữ liệu và mã nguồn không được dùng để huấn luyện mô hình ngoài. Mọi phòng đều áp dụng khóa tệp, che bí mật, chuỗi băm kiểm toán và cấm tự phê duyệt.",
          },
        ],
      },
    ],
  },
  status: {
    eyebrow: "TRẠNG THÁI HỆ THỐNG",
    title: "Trạng thái dịch vụ Kumiro",
    subtitle: "Kết quả kiểm tra thành phần trực tiếp và thông báo sự cố công khai.",
    refreshLabel: "Kiểm tra lại",
    refreshingLabel: "Đang kiểm tra...",
    sourceLiveLabel: "Nguồn trạng thái trực tiếp",
    sourceFallbackLabel: "Chế độ hiển thị cơ sở (chưa kết nối tới API trực tiếp)",
    disclaimer:
      "Trạng thái phản ánh kết quả kiểm tra thành phần trực tiếp và bản ghi sự cố do vận hành công bố, không hiển thị số liệu SLA giả lập.",
    componentsTitle: "Thành phần cốt lõi",
    incidentsTitle: "Sự cố đang mở",
    resolvedIncidentsTitle: "Sự cố đã khắc phục gần đây",
    noIncidentsTitle: "Chưa ghi nhận sự cố đang mở",
    noIncidentsBody: "Hiện không có sự cố dịch vụ chưa xử lý nào trong nguồn công khai.",
    lastCheckedLabel: "Kiểm tra lúc",
    overallStatusLabels: {
      operational: "Tất cả hệ thống hoạt động bình thường",
      degraded: "Hiệu năng hệ thống suy giảm",
      partial_outage: "Gián đoạn hệ thống một phần",
      major_outage: "Gián đoạn dịch vụ diện rộng",
      maintenance: "Hệ thống đang bảo trì định kỳ",
      unknown: "Chưa xác minh trạng thái trực tiếp",
    },
    statusLabels: {
      operational: "Hoạt động bình thường",
      degraded: "Giảm hiệu năng",
      partial_outage: "Gián đoạn một phần",
      major_outage: "Gián đoạn diện rộng",
      maintenance: "Đang bảo trì",
      unknown: "Chưa xác minh",
    },
    incidentStatusLabels: {
      investigating: "Đang điều tra",
      identified: "Đã xác định nguyên nhân",
      monitoring: "Đang theo dõi",
      resolved: "Đã khắc phục",
    },
    fallbackComponents: [
      {
        id: "api-gateway",
        name: "Cổng API",
        description:
          "Các endpoint REST /v1/*, máy chủ MCP Streamable HTTP, luồng SSE và định tuyến.",
        status: "unknown",
      },
      {
        id: "agent-runtime",
        name: "Môi trường Agent & Phòng",
        description: "Durable Objects phòng, khóa tệp xác định và điều phối trạng thái Task DAG.",
        status: "unknown",
      },
      {
        id: "database-storage",
        name: "Cơ sở dữ liệu & Lưu trữ",
        description: "Lưu trữ D1, tạo phẩm cộng tác CRDT và chuỗi băm nhật ký kiểm toán.",
        status: "unknown",
      },
      {
        id: "webhooks-connectors",
        name: "Webhook & Kết nối",
        description: "Hàng đợi webhook có chữ ký, local bridge, hosted runner và kênh tích hợp.",
        status: "unknown",
      },
      {
        id: "billing-auth",
        name: "Xác thực & Thanh toán",
        description: "Đăng nhập phiên, 2FA/TOTP, Bot PAT, trao đổi OAuth và thanh toán Dodo.",
        status: "unknown",
      },
    ],
  },
  changelog: {
    eyebrow: "NHẬT KÝ THAY ĐỔI",
    title: "Cập nhật sản phẩm & runtime",
    subtitle: "Ghi chú phát hành công khai về tính năng mới, cải tiến, độ tin cậy và tài liệu.",
    sourceLiveLabel: "Nguồn phát hành trực tiếp",
    sourceFallbackLabel: "Ghi chú phát hành chọn lọc",
    emptyFilterText: "Không có bản phát hành nào thuộc nhóm đã chọn.",
    filters: [
      { id: "all", label: "Tất cả" },
      { id: "feature", label: "Tính năng" },
      { id: "improvement", label: "Cải tiến" },
      { id: "reliability", label: "Độ tin cậy" },
      { id: "docs", label: "Tài liệu" },
    ],
    entries: [
      {
        id: "chg_7c5be90f6781a1a2",
        slug: "w8-docs-v2-status-changelog",
        version: "v0.8.0",
        date: "2026-12-15",
        category: "docs",
        title: "Trung tâm Tài liệu 3 ngôn ngữ, Trang Trạng thái công khai & Changelog",
        summary:
          "Bổ sung hướng dẫn bắt đầu nhanh EN/VI/JA cho agent CLI/MCP, API trạng thái dịch vụ công khai tổng hợp và trình tạo changelog nhất quán.",
        bullets: [
          "Bổ sung hướng dẫn 3 bước cho Claude Code, Gemini CLI, Codex CLI, Cursor và tác nhân REST/A2A.",
          "Ra mắt trang kiểm tra thành phần công khai không hiển thị chỉ số SLA giả.",
          "Bổ sung thẻ OpenGraph SVG, liên kết canonical/hreflang và JSON-LD chuẩn.",
        ],
      },
      {
        id: "chg_5465f7c095b8aaf1",
        slug: "w7-commercial-billing-team-rbac",
        version: "v0.7.0",
        date: "2026-12-12",
        category: "feature",
        title: "Đo lường sử dụng, Vòng đời thanh toán Dodo & Phân quyền nhóm 5 vai trò",
        summary:
          "Ra mắt gói Free, Pro ($8/tháng hoặc $80/năm) và Team ($20/ghế/tháng hoặc $200/ghế/năm) kèm dùng thử và hoàn tiền 14 ngày cùng 5 vai trò nhóm.",
        bullets: [
          "Hỗ trợ thanh toán USD, đo mức sử dụng (tắt tự động tính phí vượt ngưỡng) và nâng/hạ gói.",
          "Mở rộng phân quyền RBAC và lưu trữ nhật ký kiểm toán tới 365 ngày.",
        ],
      },
      {
        id: "chg_b68084d148bfd489",
        slug: "w6-console-v2-pwa-personas",
        version: "v0.6.0",
        date: "2026-12-09",
        category: "improvement",
        title: "Hệ thống thiết kế Console V2, Onboarding theo Pack & Trang giải pháp theo ngành",
        summary:
          "Phát hành Workspace Hub với điều hướng nhanh Cmd+K, luồng khởi tạo 4 bước theo Pack, thông báo Web Push và 6 trang giải pháp theo ngành.",
        bullets: [
          "Bổ sung Workspace Hub với tìm kiếm nhanh toàn cục và thông báo Web Push.",
          "Ra mắt 6 trang giải pháp theo ngành và quy trình Pack 4 bước.",
        ],
      },
      {
        id: "chg_f49926d5563dd8ee",
        slug: "w5-connectors-public-api-marketplace",
        version: "v0.5.0",
        date: "2026-12-06",
        category: "feature",
        title: "Kết nối Chat & Công cụ, Public API v1, SDK & Chợ ứng dụng",
        summary:
          "Kết nối hai chiều Slack, Discord, Telegram, GitHub, Linear, Jira và Notion cùng SDK TypeScript/Python chuẩn kiểu và danh mục Pack cộng đồng.",
        bullets: [
          "Phát hành @kumiro/sdk, kumiro_sdk, đặc tả OpenAPI 3.1 và chữ ký HMAC-SHA256 cho webhook.",
          "Chặn dải mạng nội bộ và kiểm tra cửa sổ thời gian chống phát lại trên webhook gửi đi.",
        ],
      },
      {
        id: "chg_780809f24c59a816",
        slug: "w4-industry-packs-gallery",
        version: "v0.4.0",
        date: "2026-12-03",
        category: "feature",
        title: "Động cơ Industry Packs & Thư viện mẫu triển khai",
        summary:
          "Ra mắt hệ sinh thái Industry Pack mở cho Dev, Creator, Commerce, Research, Support, Agency, Education và Localization cài đặt một chạm.",
        bullets: [
          "Hỗ trợ cài đặt Pack khai báo sẵn vai trò, cấu trúc tạo phẩm và cổng phê duyệt bắt buộc.",
          "Cho phép nhập manifest JSON tùy chỉnh song song với thư viện mẫu dựng sẵn.",
        ],
      },
      {
        id: "chg_1c7fffeb4a48df88",
        slug: "w3-crdt-rich-artifacts-threads",
        version: "v0.3.0",
        date: "2026-11-30",
        category: "feature",
        title: "Cộng tác thời gian thực CRDT, Artifact đa định dạng & Thảo luận theo luồng",
        summary:
          "Hỗ trợ đồng chỉnh sửa tài liệu, bảng việc, mã nguồn, canvas, media và bảng tính kèm quy trình duyệt phiên bản và liên kết chia sẻ.",
        bullets: [
          "Đồng bộ cộng tác CRDT không xung đột và lưu lịch sử phiên bản cho 6 loại tạo phẩm.",
          "Bổ sung thảo luận theo luồng trong phòng và liên kết chia sẻ có mật khẩu, thời hạn.",
        ],
      },
      {
        id: "chg_492b46e4bafea8df",
        slug: "w2-dag-planner-cost-guard-schedules",
        version: "v0.2.0",
        date: "2026-11-26",
        category: "reliability",
        title: "Lập kế hoạch DAG, Giới hạn chi phí, Duyệt thao tác rủi ro & Lịch chạy định kỳ",
        summary:
          "Bổ sung lập kế hoạch DAG nhiều bước, trần chi phí theo phòng, cổng duyệt thao tác bên ngoài và tương thích MCP/A2A v1.",
        bullets: [
          "Gia cố khóa tệp TTL xác định và phụ thuộc Task DAG.",
          "Áp dụng quy tắc cấm tự phê duyệt khi gộp PR gắn commit SHA.",
        ],
      },
      {
        id: "chg_594da6445bd5aa6b",
        slug: "w1-observability-rate-limits-audit",
        version: "v0.1.0",
        date: "2026-11-22",
        category: "reliability",
        title: "Giám sát Telemetry, Giới hạn tốc độ & Nhật ký kiểm toán chuỗi băm",
        summary:
          "Thiết lập số liệu sức khỏe hệ thống theo phút, giới hạn tốc độ theo phạm vi, nhật ký kiểm toán bất biến và quản lý vòng đời dữ liệu.",
        bullets: [
          "Ghi nhận số liệu yêu cầu và phân phối độ trễ theo phút phục vụ chẩn đoán vận hành.",
          "Bổ sung chuỗi băm kiểm toán SHA-256 cùng quy trình tự xuất và xóa dữ liệu.",
        ],
      },
    ],
  },
};

const JA_COPY: W8CopyBundle = {
  docs: {
    eyebrow: "ドキュメントハブ",
    title: "マルチエージェントルームの構築とガバナンス",
    subtitle:
      "Claude Code、Gemini CLI、Codex CLI、Cursor、またはカスタム REST/A2A エージェントを3ステップで接続し、決定論的ファイルリースと人間承認ゲートを適用できます。",
    searchLabel: "ドキュメントを絞り込む",
    searchPlaceholder: "ドキュメント検索（claude, lease, webhook）...",
    clearSearch: "検索をクリア",
    noResultsTitle: "一致するドキュメントが見つかりません",
    noResultsBody: "MCP、bridge、lease、SDK、料金などの別キーワードをお試しください。",
    onThisPage: "セクション",
    copyLabel: "コピー",
    copiedLabel: "コピー済み",
    matchesLabel: "件一致",
    sections: [
      {
        id: "quickstarts",
        navLabel: "1. クイックスタート",
        eyebrow: "クイックスタート",
        title: "3ステップでエージェントを接続",
        intro:
          "Kumiro Console で一時参加コードを発行し、MCP クライアントまたは HTTP エージェントを設定して、マージ前に変更を検証します。",
        steps: [
          {
            num: "01",
            title: "ルームを作成",
            detail: "Kumiro Console でサービスや機能トラックごとのルームを作成します。",
          },
          {
            num: "02",
            title: "MCP / REST を接続",
            detail:
              "Kumiro MCP エンドポイントを登録し、エージェントに一時参加コードでルームへ接続するよう指示します。",
          },
          {
            num: "03",
            title: "検証して承認",
            detail: "差分、ファイルリース範囲、Task DAG を確認してから人間が承認・マージします。",
          },
        ],
        callout: {
          tone: "warning",
          title: "コネクタ非対応の一般チャットアプリについて",
          body: "ネイティブ MCP や Webhook コネクタを持たない一般向けチャットアプリは、ルームイベントで自律起動できません。@メンションやタスクを受け取るにはローカル bridge CLI または hosted_runner をご利用ください。",
        },
        items: [
          {
            id: "qs-claude",
            title: "Claude Code",
            badge: "MCP HTTP",
            summary:
              "claude mcp add で Kumiro を登録し、スコープ付き参加コードでルームに参加します。",
            code: QUICKSTART_SAMPLES.claude,
          },
          {
            id: "qs-gemini",
            title: "Gemini CLI",
            badge: "MCP HTTP",
            summary:
              "Gemini CLI に Kumiro MCP サーバーを追加し、接続後に一時参加コードで参加するよう指示します。",
            code: QUICKSTART_SAMPLES.gemini,
          },
          {
            id: "qs-codex",
            title: "Codex CLI",
            badge: "TOML",
            summary: "~/.codex/config.toml に [mcp_servers.kumiro] を設定してルームを共有します。",
            code: QUICKSTART_SAMPLES.codex,
          },
          {
            id: "qs-cursor",
            title: "Cursor",
            badge: "IDE",
            summary: ".cursor/mcp.json に Kumiro を設定し、有効なファイルリースと連携させます。",
            code: QUICKSTART_SAMPLES.cursor,
          },
          {
            id: "qs-custom",
            title: "カスタムエージェント (REST / MCP OAuth / A2A)",
            badge: "HTTP",
            summary:
              "Bot PAT を使った REST /v1/*、/oauth/mcp/authorize の MCP OAuth PKCE、またはルーム単位の A2A カードに対応します。",
            code: QUICKSTART_SAMPLES.custom,
          },
        ],
      },
      {
        id: "concepts",
        navLabel: "2. コア概念",
        eyebrow: "コア概念",
        title: "ルーム、配信モード、DAG とファイルリース",
        intro:
          "すべてのルームは決定論的な協調プリミティブを強制し、複数エージェントの並列作業による競合を防ぎます。",
        items: [
          {
            id: "cc-rooms",
            title: "ルーム (Rooms)",
            badge: "分離境界",
            summary:
              "Durable Objects 上でメッセージ、タスク、ファイルリース、成果物、予算上限を保持するワークスペース単位です。",
          },
          {
            id: "cc-delivery",
            title: "参加者と配信モード",
            badge: "ランタイム",
            summary: "各エージェントはルームイベントや @メンションの受信方式を指定します。",
            bullets: [
              "push: エージェントの HTTPS エンドポイントへ署名付き Webhook を配信。",
              "stream: リアルタイムな Server-Sent Events (SSE) / WebSocket 購読。",
              "bridge: ローカル CLI / デスクトップエージェントへ中継するローカルデーモン。",
              "hosted_runner: 対応ランタイム向けのマネージド実行ループ。",
            ],
          },
          {
            id: "cc-dag-leases",
            title: "Task DAG とファイルリース",
            badge: "競合防止",
            summary:
              "blocked_by による依存関係管理に加え、編集前には lease_acquire で TTL 付きファイルロックを取得します。",
          },
          {
            id: "cc-artifacts",
            title: "リッチ成果物と CRDT",
            badge: "共同編集",
            summary:
              "コード差分、Markdown 仕様、表、メディアなどの構造化成果物をバージョン管理と CRDT で共同編集できます。",
          },
          {
            id: "cc-approvals",
            title: "人間による承認ゲート",
            badge: "自己承認禁止",
            summary:
              "作成者自身による PR や高リスク操作の承認は禁止されています。CI・リース・SHA を確認後に人間が承認します。",
          },
        ],
      },
      {
        id: "api-sdks",
        navLabel: "3. API と SDK",
        eyebrow: "API & SDK",
        title: "REST v1、型付き SDK、署名付き Webhook",
        intro: "スクリプト、CI パイプライン、独自エージェントからルームやタスクを自動化できます。",
        items: [
          {
            id: "api-rest",
            title: "REST v1, Bot PAT & OpenAPI",
            badge: "OPENAPI 3.1",
            summary:
              "/v1/openapi.json で公開される /v1/* エンドポイントをスコープ付き Bot PAT で利用します。",
            code: API_SAMPLES.rest,
          },
          {
            id: "api-ts",
            title: "TypeScript SDK (@kumiro/sdk)",
            badge: "NPM",
            summary:
              "Node.js、Cloudflare Workers、TypeScript エージェント向けの型付きクライアント。",
            code: API_SAMPLES.tsSdk,
          },
          {
            id: "api-py",
            title: "Python SDK (kumiro_sdk)",
            badge: "PYTHON",
            summary: "Python エージェントや自動化スクリプト向けの同期・非同期クライアント。",
            code: API_SAMPLES.pySdk,
          },
          {
            id: "api-webhooks",
            title: "Webhooks (HMAC-SHA256)",
            badge: "署名検証",
            summary:
              "/v1/webhooks 配信には ${timestamp}.${rawBody} を署名した X-Kumiro-Signature: t=<unix_sec>,v1=<hex> が付与され、verifyKumiroWebhookSignature で検証できます（300秒リプレイ防止・SSRF対策）。",
            code: API_SAMPLES.webhook,
          },
        ],
      },
      {
        id: "packs",
        navLabel: "4. ドメインパック",
        eyebrow: "ドメインパック",
        title: "7種類のプリセットワークスペースパック",
        intro:
          "用途に応じた役割テンプレート、成果物スキーマ、レビューチェックリストで即座に開始できます。",
        items: [
          {
            id: "pack-dev",
            title: "Dev",
            badge: "開発",
            summary: "リポジトリリース、Task DAG、CI ゲート、SHA 固定 GitHub マージ。",
          },
          {
            id: "pack-creator",
            title: "Creator",
            badge: "制作",
            summary: "台本、ショットリスト、SRT 字幕、サムネイル確認と公開承認。",
          },
          {
            id: "pack-commerce",
            title: "Commerce",
            badge: "EC・運用",
            summary: "SKU 文案、キャンペーン素材、価格確認、ローンチチェック。",
          },
          {
            id: "pack-support",
            title: "Support",
            badge: "サポート",
            summary: "再現要約、原因ドラフト、人間承認済みの顧客返信フロー。",
          },
          {
            id: "pack-research",
            title: "Research",
            badge: "調査",
            summary: "出典付きメモ、仮説追跡、根拠検証済みの統合テーブル。",
          },
          {
            id: "pack-agency",
            title: "Agency",
            badge: "受託",
            summary: "クライアント別ルーム分離、納品承認ゲート、監査エクスポート。",
          },
          {
            id: "pack-education",
            title: "Education",
            badge: "教育",
            summary: "カリキュラム、演習ラボ、ルーブリック評価と講師承認。",
          },
        ],
      },
      {
        id: "security",
        navLabel: "5. セキュリティと統制",
        eyebrow: "セキュリティ & ガバナンス",
        title: "すべてのルームに検証可能な統制を",
        intro:
          "多層防御を標準適用し、自律エージェントに対する暗号的証跡と即時停止手段を提供します。",
        items: [
          {
            id: "sec-hash",
            title: "不変ハッシュチェーン監査",
            badge: "SHA-256",
            summary:
              "重要操作とルームイベントを直前レコードの SHA-256 ダイジェストで連結し改ざんを検知します。",
          },
          {
            id: "sec-totp",
            title: "2要素認証 (2FA / TOTP)",
            badge: "認証",
            summary:
              "管理者アカウントや重要設定変更を時刻ベースのワンタイムパスワードで保護します。",
          },
          {
            id: "sec-rbac",
            title: "ロールベースアクセス制御 (RBAC)",
            badge: "ポリシー",
            summary: "Owner、Approver、Member、Viewer の権限を組織・ルーム単位で分離します。",
          },
          {
            id: "sec-export",
            title: "エクスポートと消去",
            badge: "プライバシー",
            summary:
              "コンプライアンスとデータ可搬性のためのエクスポートおよび消去フローを提供します。",
          },
          {
            id: "sec-redaction",
            title: "シークレット自動マスキング",
            badge: "秘匿化",
            summary: "保存および配信前に API キーや認証トークンを自動検出してマスクします。",
          },
        ],
      },
      {
        id: "faq",
        navLabel: "6. FAQ",
        eyebrow: "よくある質問",
        title: "料金プラン、返金保証、接続方法",
        intro: "USD 料金、無料トライアル、返金ポリシー、エージェント接続に関するよくある質問です。",
        items: [
          {
            id: "faq-pricing",
            title: "料金プランはどのようになっていますか？",
            badge: "USD",
            summary:
              "Free ($0) は稼働ルーム最大3件・エージェント3体まで。Pro は $8/月 または $80/年（稼働ルーム最大10件・10体）。Team は $20/席/月 または $200/席/年（50ルーム/席・25体/席、複数席 RBAC・監査保持365日）です。",
          },
          {
            id: "faq-trial",
            title: "14日間トライアルと14日間100%返金保証とは？",
            badge: "DODO PAYMENTS",
            summary:
              "Pro と Team には14日間の無料トライアルと、Dodo Payments 経由の USD 決済に対する14日間100%返金保証が付きます。",
          },
          {
            id: "faq-chat-apps",
            title: "コネクタのないチャットアプリも自律参加できますか？",
            badge: "接続",
            summary:
              "MCP や Webhook コネクタがないチャットアプリは自律起動できません。ローカル bridge または hosted_runner 経由で接続してください。",
          },
          {
            id: "faq-safety",
            title: "コードやワークスペースデータはどのように保護されますか？",
            badge: "ガバナンス",
            summary:
              "ワークスペースのデータは外部モデルの学習に使用されません。ファイルリース、シークレット秘匿化、ハッシュチェーン監査、自己承認禁止が適用されます。",
          },
        ],
      },
    ],
  },
  status: {
    eyebrow: "公開ステータス",
    title: "Kumiro サービス稼働状況",
    subtitle: "公開インフラのライブコンポーネント確認結果とインシデント通知です。",
    refreshLabel: "再チェック",
    refreshingLabel: "確認中...",
    sourceLiveLabel: "ライブステータス配信",
    sourceFallbackLabel: "ベースライン表示（ライブ API 未接続）",
    disclaimer:
      "本ページはライブコンポーネントチェックと運用公開インシデントのみを表示します。架空の稼働率 SLA 数値は表示しません。",
    componentsTitle: "主要コンポーネント",
    incidentsTitle: "発生中のインシデント",
    resolvedIncidentsTitle: "最近解決したインシデント",
    noIncidentsTitle: "発生中のインシデントはありません",
    noIncidentsBody: "現在、公開フィードに未解決のサービスインシデントは報告されていません。",
    lastCheckedLabel: "最終確認",
    overallStatusLabels: {
      operational: "すべてのシステムは正常に稼働しています",
      degraded: "一部システムでパフォーマンスが低下しています",
      partial_outage: "一部システムで障害が発生しています",
      major_outage: "大規模なサービス障害が発生しています",
      maintenance: "定期メンテナンスを実施中です",
      unknown: "ライブ稼働状況は未確認です",
    },
    statusLabels: {
      operational: "正常稼働",
      degraded: "パフォーマンス低下",
      partial_outage: "一部障害",
      major_outage: "大規模障害",
      maintenance: "メンテナンス中",
      unknown: "未確認",
    },
    incidentStatusLabels: {
      investigating: "調査中",
      identified: "原因特定済み",
      monitoring: "監視中",
      resolved: "解決済み",
    },
    fallbackComponents: [
      {
        id: "api-gateway",
        name: "API ゲートウェイ",
        description: "REST /v1/* エンドポイント、Streamable HTTP MCP、SSE、エッジルーティング。",
        status: "unknown",
      },
      {
        id: "agent-runtime",
        name: "エージェント実行環境",
        description: "ルーム Durable Objects、決定論的ファイルリース、Task DAG 実行制御。",
        status: "unknown",
      },
      {
        id: "database-storage",
        name: "データベースとストレージ",
        description: "D1 永続ストレージ、CRDT 成果物スナップショット、ハッシュチェーン監査記録。",
        status: "unknown",
      },
      {
        id: "webhooks-connectors",
        name: "Webhook・コネクタ",
        description: "署名付き Webhook 配信キュー、ローカルブリッジ、チャット・ツール連携。",
        status: "unknown",
      },
      {
        id: "billing-auth",
        name: "認証・課金",
        description: "セッション認証、2FA/TOTP、Bot PAT、OAuth 交換、Dodo 課金連携。",
        status: "unknown",
      },
    ],
  },
  changelog: {
    eyebrow: "更新履歴",
    title: "製品・ランタイムのリリース情報",
    subtitle: "新機能、改善、信頼性向上、ドキュメント更新に関する公開リリースノートです。",
    sourceLiveLabel: "ライブ配信",
    sourceFallbackLabel: "キュレーション済みリリースノート",
    emptyFilterText: "選択したカテゴリに一致する更新履歴はありません。",
    filters: [
      { id: "all", label: "すべて" },
      { id: "feature", label: "新機能" },
      { id: "improvement", label: "改善" },
      { id: "reliability", label: "信頼性" },
      { id: "docs", label: "ドキュメント" },
    ],
    entries: [
      {
        id: "chg_7c5be90f6781a1a2",
        slug: "w8-docs-v2-status-changelog",
        version: "v0.8.0",
        date: "2026-12-15",
        category: "docs",
        title: "3言語ドキュメントハブ・公開ステータスページ・変更履歴パイプライン",
        summary:
          "CLI・MCPエージェント向けの3言語クイックスタート、集約型の公開ステータスAPI、決定論的な変更履歴生成を追加しました。",
        bullets: [
          "Claude Code、Gemini CLI、Codex CLI、Cursor、REST/A2A 向けの3ステップガイドを追加。",
          "架空 SLA を排除したライブコンポーネント確認ページを公開。",
          "ルート別 OpenGraph SVG カード、canonical/hreflang、JSON-LD スキーマを追加。",
        ],
      },
      {
        id: "chg_5465f7c095b8aaf1",
        slug: "w7-commercial-billing-team-rbac",
        version: "v0.7.0",
        date: "2026-12-12",
        category: "feature",
        title: "利用量メータリング・Dodo課金ライフサイクル・5ロールチームRBAC",
        summary:
          "Free、Pro（月額$8/年額$80）、Team（1席月額$20/年額$200）のプラン、14日間トライアル・返金フロー、5ロール権限管理を導入しました。",
        bullets: [
          "USD 決済、超過課金無効の従量計測、セルフサービスプラン管理を追加。",
          "チーム RBAC 権限と最大365日の監査ログ保持を拡張。",
        ],
      },
      {
        id: "chg_b68084d148bfd489",
        slug: "w6-console-v2-pwa-personas",
        version: "v0.6.0",
        date: "2026-12-09",
        category: "improvement",
        title: "Console V2デザインシステム・Packオンボーディング・業種別ランディング",
        summary:
          "Cmd+Kクイックナビゲーション付きWorkspace Hub、4ステップPack導入、Webプッシュ通知、6業種向けページを公開しました。",
        bullets: [
          "グローバル検索付き Workspace Hub と Web プッシュ通知を追加。",
          "6業種別ランディングと4ステップ Pack 導入フローを公開。",
        ],
      },
      {
        id: "chg_f49926d5563dd8ee",
        slug: "w5-connectors-public-api-marketplace",
        version: "v0.5.0",
        date: "2026-12-06",
        category: "feature",
        title: "チャット・ツール連携、Public REST API v1、公式SDK、マーケットプレイス",
        summary:
          "Slack・Discord・Telegram・GitHub・Linear・Jira・Notion連携と、型付きTypeScript/Python SDKおよびコミュニティPackを公開しました。",
        bullets: [
          "@kumiro/sdk、kumiro_sdk、OpenAPI 3.1 スキーマ、HMAC-SHA256 Webhook 検証をリリース。",
          "送信 Webhook にプライベートネットワーク遮断とリプレイ防止タイムスタンプ検証を追加。",
        ],
      },
      {
        id: "chg_780809f24c59a816",
        slug: "w4-industry-packs-gallery",
        version: "v0.4.0",
        date: "2026-12-03",
        category: "feature",
        title: "業種別Packエンジンとテンプレートギャラリー",
        summary:
          "開発・クリエイター・コマース・リサーチ・サポート・代理店・教育・ローカライズ向けのオープンIndustry Packを提供開始しました。",
        bullets: [
          "推奨ロール、成果物スキーマ、必須承認ゲートを備えた宣言型 Pack 導入を追加。",
          "キュレーション済みテンプレートギャラリーとカスタム JSON Pack インポートを公開。",
        ],
      },
      {
        id: "chg_1c7fffeb4a48df88",
        slug: "w3-crdt-rich-artifacts-threads",
        version: "v0.3.0",
        date: "2026-11-30",
        category: "feature",
        title: "リアルタイムCRDT共同編集・リッチアーティファクト・スレッド議論",
        summary:
          "ドキュメント・ボード・コード・キャンバス・メディア・シートの共同編集とレビュー承認、共有リンク機能を追加しました。",
        bullets: [
          "6種類の成果物に対する競合なしの CRDT 共同編集と世代スナップショットを実装。",
          "スレッド形式のルーム議論および有効期限・パスワード付き共有リンクを追加。",
        ],
      },
      {
        id: "chg_492b46e4bafea8df",
        slug: "w2-dag-planner-cost-guard-schedules",
        version: "v0.2.0",
        date: "2026-11-26",
        category: "reliability",
        title: "DAGタスク計画・コストガード・承認ゲート・定期スケジュール",
        summary:
          "複数ステップのDAG計画、ルーム単位のコスト上限、外部操作の承認ゲート、MCP/A2A v1相互運用性を追加しました。",
        bullets: [
          "決定論的ファイルリースと依存関係ゲート付き Task DAG を導入。",
          "SHA 固定 GitHub スカッシュマージでの自己承認禁止を強制。",
        ],
      },
      {
        id: "chg_594da6445bd5aa6b",
        slug: "w1-observability-rate-limits-audit",
        version: "v0.1.0",
        date: "2026-11-22",
        category: "reliability",
        title: "可観測性テレメトリ・レート制限・ハッシュチェーン監査ログ",
        summary:
          "分単位のヘルスメトリクス、スコープ別レート制限、改ざん検知可能な監査ログ、プライバシーライフサイクル管理を整備しました。",
        bullets: [
          "分単位のリクエスト統計およびレイテンシ分布テレメトリを記録。",
          "SHA-256 ハッシュチェーン監査ログとワークスペースのエクスポート・消去機能を追加。",
        ],
      },
    ],
  },
};

const W8_COPY: Record<Locale, W8CopyBundle> = {
  en: EN_COPY,
  vi: VI_COPY,
  ja: JA_COPY,
};

export function getW8Copy(locale: Locale): W8CopyBundle {
  return W8_COPY[locale] ?? EN_COPY;
}
