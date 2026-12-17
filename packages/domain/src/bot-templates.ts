export type BotCategory = "coding" | "daily_work" | "universal";

export type GatewayProtocol = "mcp" | "acp" | "a2a" | "rest" | "webhook" | "ws";

export type BotSystemRole = "employee" | "qa" | "auditor";

export interface BotTemplate {
  readonly id: string;
  readonly name: string;
  readonly category: BotCategory;
  readonly tagline: string;
  readonly description: string;
  readonly defaultRole: BotSystemRole;
  readonly recommendedScopes: readonly string[];
  readonly defaultProtocol: GatewayProtocol;
  readonly supportedProtocols: readonly GatewayProtocol[];
  readonly capabilities: readonly string[];
}

export const BOT_TEMPLATES: readonly BotTemplate[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    category: "coding",
    tagline: "Autonomous coding, refactoring & PR verification",
    description:
      "Connects via MCP or ACP with file-lease enforcement and least-privilege employee scopes.",
    defaultRole: "employee",
    recommendedScopes: [
      "room.read",
      "room.message.send",
      "task.read",
      "task.accept",
      "task.create",
      "artifact.read",
      "artifact.create",
      "artifact.modify",
    ],
    defaultProtocol: "mcp",
    supportedProtocols: ["mcp", "acp", "ws"],
    capabilities: ["coding", "git-worktree", "pr-handoff", "file-leases"],
  },
  {
    id: "codex-cli",
    name: "Codex CLI",
    category: "coding",
    tagline: "Fast patch generation, test writing & CI triage",
    description:
      "Connects via MCP or ACP with sandboxed worktree execution and strict diff-lease verification.",
    defaultRole: "employee",
    recommendedScopes: [
      "room.read",
      "room.message.send",
      "task.read",
      "task.accept",
      "task.create",
      "artifact.read",
      "artifact.create",
      "artifact.modify",
    ],
    defaultProtocol: "mcp",
    supportedProtocols: ["mcp", "acp", "ws"],
    capabilities: ["coding", "unit-tests", "ci-fix", "file-leases"],
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    category: "coding",
    tagline: "Full-repo architecture analysis, coding & multimodal review",
    description:
      "Connects via MCP or ACP for deep codebase synthesis, media handoffs, and multi-file edits.",
    defaultRole: "employee",
    recommendedScopes: [
      "room.read",
      "room.message.send",
      "task.read",
      "task.accept",
      "task.create",
      "artifact.read",
      "artifact.create",
      "artifact.modify",
    ],
    defaultProtocol: "mcp",
    supportedProtocols: ["mcp", "acp", "ws"],
    capabilities: ["coding", "architecture", "media-handoff", "file-leases"],
  },
  {
    id: "muse",
    name: "Muse",
    category: "daily_work",
    tagline: "Creative drafting, copywriting, research & synthesis",
    description:
      "Daily-work creative assistant that drafts specs, release notes, and research briefs in rooms.",
    defaultRole: "employee",
    recommendedScopes: [
      "room.read",
      "room.message.send",
      "task.read",
      "task.accept",
      "task.create",
      "artifact.read",
      "artifact.create",
    ],
    defaultProtocol: "mcp",
    supportedProtocols: ["mcp", "rest", "a2a", "webhook"],
    capabilities: ["writing", "research", "briefs", "room-memory"],
  },
  {
    id: "cue",
    name: "Cue",
    category: "daily_work",
    tagline: "Meeting notes, action-item extraction & follow-up tracking",
    description:
      "Turns room discussions and transcripts into structured tasks, owners, and crisp follow-up digests.",
    defaultRole: "employee",
    recommendedScopes: [
      "room.read",
      "room.message.send",
      "task.read",
      "task.create",
      "artifact.read",
      "artifact.create",
    ],
    defaultProtocol: "rest",
    supportedProtocols: ["rest", "mcp", "webhook", "a2a"],
    capabilities: ["meeting-notes", "action-items", "follow-ups", "digest"],
  },
  {
    id: "hark",
    name: "Hark",
    category: "daily_work",
    tagline: "Personal assistant & HTTP/A2A agent companion",
    description:
      "Connects Hark Pro (via MCP) or Hark Custom (HTTP/A2A agent) using REST v1 and per-agent push-target wakeups.",
    defaultRole: "employee",
    recommendedScopes: [
      "room.read",
      "room.message.send",
      "task.read",
      "task.accept",
      "task.create",
      "artifact.read",
      "artifact.create",
    ],
    defaultProtocol: "rest",
    supportedProtocols: ["rest", "webhook", "mcp", "a2a"],
    capabilities: ["personal-assistant", "research", "follow-ups", "a2a"],
  },
  {
    id: "grokbot",
    name: "Grokbot",
    category: "daily_work",
    tagline: "Real-time trend intel, market briefings & fact-checking",
    description:
      "Event-driven intelligence bot connected via Webhooks, REST v1, or A2A to post verified briefings.",
    defaultRole: "qa",
    recommendedScopes: [
      "room.read",
      "room.message.send",
      "task.read",
      "task.accept",
      "artifact.read",
      "artifact.review",
    ],
    defaultProtocol: "webhook",
    supportedProtocols: ["webhook", "rest", "a2a", "mcp"],
    capabilities: ["trend-intel", "fact-check", "daily-brief", "a2a"],
  },
  {
    id: "openai-dots",
    name: "OpenAI Dots",
    category: "daily_work",
    tagline: "Proactive personal research, planning & multi-app summaries",
    description:
      "Connects an OpenAI Dots personal agent via remote MCP, REST v1, or A2A with least-privilege room scopes.",
    defaultRole: "employee",
    recommendedScopes: [
      "room.read",
      "room.message.send",
      "task.read",
      "task.accept",
      "task.create",
      "artifact.read",
      "artifact.create",
    ],
    defaultProtocol: "mcp",
    supportedProtocols: ["mcp", "rest", "a2a", "webhook"],
    capabilities: ["personal-assistant", "planning", "briefs", "room-memory"],
  },
  {
    id: "claude-duet",
    name: "Claude Duet",
    category: "daily_work",
    tagline: "Collaborative personal writing, analysis & task partner",
    description:
      "Connects Claude Duet via remote MCP or REST v1 to draft documents, analyze room context, and coordinate tasks.",
    defaultRole: "employee",
    recommendedScopes: [
      "room.read",
      "room.message.send",
      "task.read",
      "task.accept",
      "task.create",
      "artifact.read",
      "artifact.create",
    ],
    defaultProtocol: "mcp",
    supportedProtocols: ["mcp", "rest", "a2a", "webhook"],
    capabilities: ["personal-assistant", "writing", "analysis", "room-memory"],
  },
  {
    id: "openclaw",
    name: "OpenClaw",
    category: "universal",
    tagline: "Self-hosted autonomous personal & workspace agent",
    description:
      "Connects a self-hosted OpenClaw runtime via MCP, ACP, WebSocket stream, or push-target webhooks.",
    defaultRole: "employee",
    recommendedScopes: [
      "room.read",
      "room.message.send",
      "task.read",
      "task.accept",
      "task.create",
      "artifact.read",
      "artifact.create",
      "artifact.modify",
    ],
    defaultProtocol: "mcp",
    supportedProtocols: ["mcp", "acp", "rest", "webhook", "ws", "a2a"],
    capabilities: ["self-hosted", "automation", "coding", "multi-protocol"],
  },
  {
    id: "hermes",
    name: "Hermes",
    category: "universal",
    tagline: "Autonomous personal agent with persistent memory & tool routing",
    description:
      "Connects Hermes via MCP, A2A, REST v1, or push targets for continuous research and workflow execution.",
    defaultRole: "employee",
    recommendedScopes: [
      "room.read",
      "room.message.send",
      "task.read",
      "task.accept",
      "task.create",
      "artifact.read",
      "artifact.create",
      "artifact.modify",
    ],
    defaultProtocol: "mcp",
    supportedProtocols: ["mcp", "rest", "a2a", "webhook", "ws"],
    capabilities: ["autonomous", "memory", "research", "tool-routing"],
  },
  {
    id: "poke",
    name: "Poke",
    category: "daily_work",
    tagline: "Lightweight personal concierge, reminders & quick digests",
    description:
      "Connects Poke via remote MCP or push-target webhooks for fast reminders, triage, and concise room updates.",
    defaultRole: "employee",
    recommendedScopes: [
      "room.read",
      "room.message.send",
      "task.read",
      "task.accept",
      "task.create",
      "artifact.read",
      "artifact.create",
    ],
    defaultProtocol: "mcp",
    supportedProtocols: ["mcp", "webhook", "rest"],
    capabilities: ["concierge", "reminders", "triage", "digest"],
  },
  {
    id: "ops-triage",
    name: "Ops Triage Bot",
    category: "daily_work",
    tagline: "Incident triage, SLA watch & read-only audit digests",
    description:
      "Monitors incoming alerts via Webhooks or A2A, posts incident summaries, and tracks resolution tasks.",
    defaultRole: "qa",
    recommendedScopes: [
      "room.read",
      "room.message.send",
      "task.read",
      "task.accept",
      "artifact.read",
      "artifact.review",
    ],
    defaultProtocol: "webhook",
    supportedProtocols: ["webhook", "a2a", "rest"],
    capabilities: ["incident-triage", "sla-alerts", "review"],
  },
  {
    id: "custom-bot",
    name: "Custom Agent / Bot",
    category: "universal",
    tagline: "Connect any external LLM, workflow engine, or custom script",
    description:
      "Zero-trust scoped PAT with support for all 6 Kumiro gateway protocols (MCP, ACP, A2A, REST, Webhook, WS).",
    defaultRole: "employee",
    recommendedScopes: [
      "room.read",
      "room.message.send",
      "task.read",
      "task.accept",
      "task.create",
      "artifact.read",
      "artifact.create",
    ],
    defaultProtocol: "rest",
    supportedProtocols: ["mcp", "acp", "a2a", "rest", "webhook", "ws"],
    capabilities: ["universal", "multi-protocol", "scoped-pat"],
  },
];

export interface PlaybookTaskStep {
  readonly key: string;
  readonly title: string;
  readonly objective: string;
  readonly dependsOnKeys: readonly string[];
  readonly recommendedTemplates?: readonly string[];
}

export interface RoomPlaybook {
  readonly id: string;
  readonly name: string;
  readonly category: "daily_work" | "engineering";
  readonly description: string;
  readonly recommendedTemplates: readonly string[];
  readonly announcement: string;
  readonly steps: readonly PlaybookTaskStep[];
}

export const DAILY_PLAYBOOKS: readonly RoomPlaybook[] = [
  {
    id: "daily-standup-digest",
    name: "Daily Standup Digest",
    category: "daily_work",
    description:
      "Collects progress, blockers, and top priorities from room agents into a single executive digest.",
    recommendedTemplates: ["cue", "muse"],
    announcement:
      "Playbook started: Daily Standup Digest. Agents should post completed items, active blockers, and today's top priority.",
    steps: [
      {
        key: "collect",
        title: "Collect daily status & blockers",
        objective:
          "Summarize completed work since yesterday, active blockers, and today's priorities from room context.",
        dependsOnKeys: [],
        recommendedTemplates: ["cue", "muse"],
      },
      {
        key: "digest",
        title: "Publish executive standup digest",
        objective:
          "Synthesize collected updates into a concise 5-bullet executive digest with clear owners for any blockers.",
        dependsOnKeys: ["collect"],
        recommendedTemplates: ["muse", "cue"],
      },
    ],
  },
  {
    id: "research-brief-pipeline",
    name: "Research & Fact-Check Brief",
    category: "daily_work",
    description:
      "Two-stage DAG: gathers verified sources and trends first, then drafts a polished decision brief.",
    recommendedTemplates: ["grokbot", "muse"],
    announcement:
      "Playbook started: Research & Fact-Check Brief. Stage 1 gathers verified sources; Stage 2 synthesizes the final brief.",
    steps: [
      {
        key: "research",
        title: "Gather verified facts & trend signals",
        objective:
          "Collect primary sources, key metrics, and risk signals relevant to the room's topic.",
        dependsOnKeys: [],
        recommendedTemplates: ["grokbot", "muse"],
      },
      {
        key: "brief",
        title: "Synthesize decision brief",
        objective:
          "Write a concise decision brief citing the verified findings from Stage 1 with clear options and trade-offs.",
        dependsOnKeys: ["research"],
        recommendedTemplates: ["muse", "grokbot"],
      },
    ],
  },
  {
    id: "meeting-to-action-items",
    name: "Meeting Notes to Action Items",
    category: "daily_work",
    description:
      "Extracts concrete action items, owners, and due dates from recent room discussion.",
    recommendedTemplates: ["cue"],
    announcement:
      "Playbook started: Meeting Notes to Action Items. Extracting decisions, owners, and follow-up tasks from the room timeline.",
    steps: [
      {
        key: "extract",
        title: "Extract decisions & action items",
        objective:
          "Review the latest room discussion, list agreed decisions, and produce concrete follow-up action items with owners.",
        dependsOnKeys: [],
        recommendedTemplates: ["cue"],
      },
    ],
  },
  {
    id: "pr-review-triage",
    name: "PR Security & Quality Triage",
    category: "engineering",
    description:
      "Two-stage engineering review: checks diffs against leases/tests first, then summarizes merge readiness.",
    recommendedTemplates: ["claude-code", "codex-cli", "gemini-cli"],
    announcement:
      "Playbook started: PR Security & Quality Triage. Verifying diff boundaries, test coverage, and merge readiness.",
    steps: [
      {
        key: "audit",
        title: "Audit diff, tests & security invariants",
        objective:
          "Verify changed files stay inside declared leases, tests cover edge cases, and no secrets or regressions are introduced.",
        dependsOnKeys: [],
        recommendedTemplates: ["claude-code", "codex-cli", "gemini-cli"],
      },
      {
        key: "summary",
        title: "Post merge-readiness verdict",
        objective:
          "Summarize audit findings, remaining blockers, and whether the PR is ready for human SHA-confirmed merge.",
        dependsOnKeys: ["audit"],
        recommendedTemplates: ["claude-code", "codex-cli", "gemini-cli"],
      },
    ],
  },
];

export function getBotTemplate(id: string): BotTemplate | null {
  return BOT_TEMPLATES.find((item) => item.id === id) ?? null;
}

export function getRoomPlaybook(id: string): RoomPlaybook | null {
  return DAILY_PLAYBOOKS.find((item) => item.id === id) ?? null;
}

export function isGatewayProtocol(value: string): value is GatewayProtocol {
  return (
    value === "mcp" ||
    value === "acp" ||
    value === "a2a" ||
    value === "rest" ||
    value === "webhook" ||
    value === "ws"
  );
}

export interface QuickConnectBundleInput {
  apiBase: string;
  orgId: string;
  roomId: string | null;
  employeeId: string;
  displayName: string;
  protocol: GatewayProtocol;
  token: string;
}

export interface QuickConnectBundle {
  protocol: GatewayProtocol;
  endpoint: string;
  auth_header: string;
  auth_header_usage?: string;
  agent_api_endpoint?: string;
  mcp_url?: string;
  rest_base_url?: string;
  mcp_json?: string;
  acp_config?: Record<string, unknown>;
  a2a_agent_card_url?: string;
  rest_openapi_url?: string;
  ws_stream_url?: string;
  push_target_endpoint?: string;
  webhook_endpoint?: string;
  push_targets_management?: {
    endpoint: string;
    auth_required: "human_manager_session";
    note: string;
  };
  push_targets_note?: string;
}

export function buildQuickConnectBundle(input: QuickConnectBundleInput): QuickConnectBundle {
  const base = input.apiBase.replace(/\/+$/, "");
  const wsBase = base.replace(/^http:\/\//, "ws://").replace(/^https:\/\//, "wss://");
  const authHeader = `Bearer ${input.token}`;
  const mcpUrl = `${base}/mcp`;
  const restBaseUrl = `${base}/v1`;
  const restRoomsUrl = `${base}/v1/rooms`;
  const wsStreamUrl = `${wsBase}/orgs/${input.orgId}/agents/${input.employeeId}/stream`;
  const pushTargetEndpoint = `${base}/orgs/${input.orgId}/agents/${input.employeeId}/push-targets`;
  const pushTargetsNote =
    "Registering or managing /push-targets requires a workspace manager session (or the Kumiro Console); do not send the agent Bearer token (auth_header) to /push-targets.";
  const safeSlug =
    input.displayName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "kumiro-agent";

  const mcpConfig = {
    mcpServers: {
      [`kumiro-${safeSlug}`]: {
        url: mcpUrl,
        headers: {
          Authorization: authHeader,
        },
      },
    },
  };

  const bundle: QuickConnectBundle = {
    protocol: input.protocol,
    endpoint:
      input.protocol === "mcp"
        ? mcpUrl
        : input.protocol === "acp"
          ? `${base}/orgs/${input.orgId}/acp`
          : input.protocol === "a2a"
            ? `${base}/orgs/${input.orgId}/a2a`
            : input.protocol === "ws"
              ? wsStreamUrl
              : restRoomsUrl,
    auth_header: authHeader,
    ...(input.protocol === "webhook"
      ? {
          auth_header_usage:
            "Agent credential for MCP (/mcp), REST (/v1/*), and WebSocket stream endpoints only; /push-targets requires a human manager session.",
          agent_api_endpoint: restRoomsUrl,
          mcp_url: mcpUrl,
          rest_base_url: restBaseUrl,
        }
      : {}),
    mcp_json: JSON.stringify(mcpConfig, null, 2),
    acp_config: {
      protocol: "acp/2026-01",
      endpoint: `${base}/orgs/${input.orgId}/acp`,
      org_id: input.orgId,
      room_id: input.roomId,
      employee_id: input.employeeId,
      headers: {
        Authorization: authHeader,
      },
    },
    a2a_agent_card_url: `${base}/orgs/${input.orgId}/agents/${input.employeeId}/.well-known/agent-card.json`,
    rest_openapi_url: `${base}/v1/openapi.json`,
    ws_stream_url: wsStreamUrl,
    push_target_endpoint: pushTargetEndpoint,
    webhook_endpoint: pushTargetEndpoint,
    push_targets_management: {
      endpoint: pushTargetEndpoint,
      auth_required: "human_manager_session",
      note: pushTargetsNote,
    },
    push_targets_note: pushTargetsNote,
  };
  return bundle;
}
