import {
  siAnthropic,
  siClaude,
  siClaudecode,
  siCursor,
  siGithub,
  siGithubcopilot,
  siGoogle,
  siGooglegemini,
  siModelcontextprotocol,
  siWindsurf,
  type SimpleIcon,
} from "simple-icons";
import { agentPalette, themes } from "../../../../packages/brand/src/tokens";
import { MCP_URL } from "./constants";

/** Second step for every client: redeem the one-time code with the `room_join` tool. */
const joinStep = (code: string) => `# Then ask the agent: "Call room_join with join_code ${code}"`;

export type AgentBrandId =
  "claude" | "codex" | "gemini" | "cursor" | "copilot" | "windsurf" | "mcp";

export interface ConnectCliCommandOptions {
  roomId?: string;
  joinCode?: string;
}

export interface AgentBrandMeta {
  id: AgentBrandId;
  name: string;
  vendor: string;
  accent: string;
  accentSoft: string;
  mcpSnippet: (joinCode: string, roomName?: string) => string;
  connectCliCommand: (options?: ConnectCliCommandOptions) => string;
  oneClickDeepLink?: (roomId?: string) => string;
}

const SAFE_ROOM_PARAM_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SAFE_JOIN_CODE_RE = /^[A-Za-z0-9_-]{4,128}$/;

function sanitizeRoomIdParam(roomId?: string): string | undefined {
  const trimmed = roomId?.trim();
  return trimmed && SAFE_ROOM_PARAM_RE.test(trimmed) ? trimmed : undefined;
}

function sanitizeJoinCodeParam(joinCode?: string): string | undefined {
  const trimmed = joinCode?.trim();
  return trimmed && SAFE_JOIN_CODE_RE.test(trimmed) ? trimmed : undefined;
}

function buildRoomScopedMcpUrl(roomId?: string): string {
  const cleanRoomId = sanitizeRoomIdParam(roomId);
  if (!cleanRoomId) return MCP_URL;
  try {
    const parsed = new URL(MCP_URL);
    parsed.searchParams.set("room_id", cleanRoomId);
    return parsed.toString();
  } catch {
    const joiner = MCP_URL.includes("?") ? "&" : "?";
    return `${MCP_URL}${joiner}room_id=${encodeURIComponent(cleanRoomId)}`;
  }
}

function encodeBase64Utf8(payload: string): string {
  if (typeof btoa === "function") {
    const bytes = new TextEncoder().encode(payload);
    let binary = "";
    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }
    return btoa(binary);
  }
  return Buffer.from(payload, "utf8").toString("base64");
}

export function buildCursorDeepLink(roomId?: string): string {
  const url = buildRoomScopedMcpUrl(roomId);
  const payload = JSON.stringify({ url });
  const encoded = encodeBase64Utf8(payload);
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=kumiro&config=${encodeURIComponent(encoded)}`;
}

export function buildVscodeDeepLink(roomId?: string): string {
  const url = buildRoomScopedMcpUrl(roomId);
  const payload = JSON.stringify({ name: "kumiro", type: "http", url });
  return `vscode:mcp/install?${encodeURIComponent(payload)}`;
}

export function buildOneClickConnectCommand(
  brandId: AgentBrandId,
  options?: ConnectCliCommandOptions,
): string {
  const clientFlag =
    brandId === "copilot" ? "--client vscode" : brandId === "mcp" ? "--all" : `--client ${brandId}`;
  const parts = ["npx @kumiro/connect", clientFlag];
  const cleanRoomId = sanitizeRoomIdParam(options?.roomId);
  if (cleanRoomId) {
    parts.push("--room", cleanRoomId);
  }
  const cleanJoinCode = sanitizeJoinCodeParam(options?.joinCode);
  if (cleanJoinCode) {
    parts.push("--join-code", cleanJoinCode);
  }
  return parts.join(" ");
}

export const AGENT_BRANDS: Record<AgentBrandId, AgentBrandMeta> = {
  claude: {
    id: "claude",
    name: "Claude Code",
    vendor: "Anthropic",
    accent: agentPalette.claude.accent,
    accentSoft: agentPalette.claude.soft,
    mcpSnippet: (code) => `claude mcp add --transport http kumiro ${MCP_URL}\n${joinStep(code)}`,
    connectCliCommand: (options) => buildOneClickConnectCommand("claude", options),
  },
  codex: {
    id: "codex",
    name: "Codex",
    vendor: "OpenAI",
    accent: agentPalette.codex.accent,
    accentSoft: agentPalette.codex.soft,
    mcpSnippet: (code) =>
      `# ~/.codex/config.toml\n[mcp_servers.kumiro]\nurl = "${MCP_URL}"\n${joinStep(code)}`,
    connectCliCommand: (options) => buildOneClickConnectCommand("codex", options),
  },
  gemini: {
    id: "gemini",
    name: "Gemini CLI",
    vendor: "Google",
    accent: agentPalette.gemini.accent,
    accentSoft: agentPalette.gemini.soft,
    mcpSnippet: (code) => `gemini mcp add --transport http kumiro ${MCP_URL}\n${joinStep(code)}`,
    connectCliCommand: (options) => buildOneClickConnectCommand("gemini", options),
  },
  cursor: {
    id: "cursor",
    name: "Cursor",
    vendor: "Cursor",
    accent: agentPalette.cursor.accent,
    accentSoft: agentPalette.cursor.soft,
    mcpSnippet: (code) =>
      `// .cursor/mcp.json\n{ "mcpServers": { "kumiro": { "url": "${MCP_URL}" } } }\n${joinStep(code)}`,
    connectCliCommand: (options) => buildOneClickConnectCommand("cursor", options),
    oneClickDeepLink: buildCursorDeepLink,
  },
  copilot: {
    id: "copilot",
    name: "GitHub Copilot",
    vendor: "GitHub",
    accent: agentPalette.grok.accent,
    accentSoft: agentPalette.grok.soft,
    mcpSnippet: (code) =>
      `// .vscode/mcp.json\n{ "servers": { "kumiro": { "type": "http", "url": "${MCP_URL}" } } }\n${joinStep(code)}`,
    connectCliCommand: (options) => buildOneClickConnectCommand("copilot", options),
    oneClickDeepLink: buildVscodeDeepLink,
  },
  windsurf: {
    id: "windsurf",
    name: "Windsurf",
    vendor: "Codeium",
    accent: agentPalette.kimi.accent,
    accentSoft: agentPalette.kimi.soft,
    mcpSnippet: (code) =>
      `// ~/.codeium/windsurf/mcp_config.json\n{ "mcpServers": { "kumiro": { "serverUrl": "${MCP_URL}" } } }\n${joinStep(code)}`,
    connectCliCommand: (options) => buildOneClickConnectCommand("windsurf", options),
  },
  mcp: {
    id: "mcp",
    name: "Custom MCP",
    vendor: "MCP Standard",
    accent: agentPalette.custom.accent,
    accentSoft: agentPalette.custom.soft,
    mcpSnippet: (code) => `# Any MCP client (Streamable HTTP)\nURL: ${MCP_URL}\n${joinStep(code)}`,
    connectCliCommand: (options) => buildOneClickConnectCommand("mcp", options),
  },
};

export const AGENT_BRAND_LIST: readonly AgentBrandMeta[] = [
  AGENT_BRANDS.claude,
  AGENT_BRANDS.codex,
  AGENT_BRANDS.gemini,
  AGENT_BRANDS.cursor,
  AGENT_BRANDS.copilot,
  AGENT_BRANDS.windsurf,
  AGENT_BRANDS.mcp,
];

export function resolveAgentBrandId(nameOrId: string): AgentBrandId {
  const s = nameOrId.toLowerCase();
  if (s.includes("claude") || s.includes("anthropic")) return "claude";
  if (s.includes("codex") || s.includes("openai")) return "codex";
  if (s.includes("gemini")) return "gemini";
  if (s.includes("cursor")) return "cursor";
  if (s.includes("copilot")) return "copilot";
  if (s.includes("windsurf")) return "windsurf";
  return "mcp";
}

function SimpleIconSvg({
  icon,
  size,
  className,
}: {
  icon: SimpleIcon;
  size: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      role="img"
      aria-label={icon.title}
      className={className}
    >
      <path d={icon.path} />
    </svg>
  );
}

/**
 * Monochrome OpenAI Blossom mark (6 interlocking hexagonal petals) per specification.
 */
export function OpenAiBlossomMark({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      role="img"
      aria-label="OpenAI Codex"
      className={className}
    >
      <path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.896zm16.597 3.855-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365 2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z" />
    </svg>
  );
}

export function AgentLogo({
  id,
  size = 20,
  className,
}: {
  id: AgentBrandId | "github" | "google" | "anthropic" | "claudecode";
  size?: number;
  className?: string;
}) {
  switch (id) {
    case "claude":
      return <SimpleIconSvg icon={siClaude} size={size} className={className} />;
    case "claudecode":
      return <SimpleIconSvg icon={siClaudecode} size={size} className={className} />;
    case "anthropic":
      return <SimpleIconSvg icon={siAnthropic} size={size} className={className} />;
    case "codex":
      return <OpenAiBlossomMark size={size} className={className} />;
    case "gemini":
      return <SimpleIconSvg icon={siGooglegemini} size={size} className={className} />;
    case "cursor":
      return <SimpleIconSvg icon={siCursor} size={size} className={className} />;
    case "copilot":
      return <SimpleIconSvg icon={siGithubcopilot} size={size} className={className} />;
    case "windsurf":
      return <SimpleIconSvg icon={siWindsurf} size={size} className={className} />;
    case "github":
      return <SimpleIconSvg icon={siGithub} size={size} className={className} />;
    case "google":
      return <SimpleIconSvg icon={siGoogle} size={size} className={className} />;
    case "mcp":
    default:
      return <SimpleIconSvg icon={siModelcontextprotocol} size={size} className={className} />;
  }
}

export function AgentBadgeAvatar({
  brandId,
  size = 32,
  status,
}: {
  brandId: AgentBrandId;
  size?: number;
  status?: "online" | "working" | "idle" | "tripped";
}) {
  const meta = AGENT_BRANDS[brandId];
  const dotColor =
    status === "online"
      ? themes.light.success
      : status === "working"
        ? themes.light.accent
        : status === "tripped"
          ? themes.light.danger
          : themes.light.textMuted;

  return (
    <span
      style={{
        width: size,
        height: size,
        backgroundColor: meta.accentSoft,
        borderColor: `color-mix(in srgb, ${meta.accent} 28%, ${themes.light.border})`,
        color: meta.accent,
      }}
      className="relative inline-flex shrink-0 items-center justify-center rounded-[10px] border shadow-[var(--k-shadow-xs)]"
    >
      <AgentLogo id={brandId} size={Math.round(size * 0.56)} />
      {status && (
        <span
          title={status}
          style={{ backgroundColor: dotColor }}
          className="absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[var(--k-surface)]"
        />
      )}
    </span>
  );
}
