import { AGENT_BRAND_CATALOG, type AgentBrandId } from "./agent-brands";

export type AgentPresetId = AgentBrandId;

export interface JoinCountdown {
  readonly remainingSeconds: number;
  readonly formatted: string;
  readonly expired: boolean;
  readonly urgent: boolean;
}

/**
 * Computes remaining TTL countdown for a one-time join code.
 * Never persists or logs the join code.
 */
export function getJoinCountdown(expiresAt: string, nowMs = Date.now()): JoinCountdown {
  const expiryMs = Date.parse(expiresAt);
  if (Number.isNaN(expiryMs)) {
    return { remainingSeconds: 0, formatted: "00:00", expired: true, urgent: true };
  }
  const remainingSeconds = Math.max(0, Math.floor((expiryMs - nowMs) / 1000));
  const mins = Math.floor(remainingSeconds / 60);
  const secs = remainingSeconds % 60;
  const formatted = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  return {
    remainingSeconds,
    formatted,
    expired: remainingSeconds === 0,
    urgent: remainingSeconds > 0 && remainingSeconds <= 60,
  };
}

export function slugifyAgentName(displayName: string, preset: AgentPresetId): string {
  const base = displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (base) return base;
  return preset === "custom" ? "agent-1" : `${preset}-1`;
}

export function buildJoinSnippet(
  preset: AgentPresetId,
  mcpUrl: string,
  code: string,
  displayName: string,
): string {
  const agentName = slugifyAgentName(displayName, preset);
  const brand = AGENT_BRAND_CATALOG[preset];

  switch (preset) {
    case "claude":
      return [
        `roomagent-bridge join --code ${code} --name ${agentName} --runtime ${brand.runtimeType}`,
        "",
        `# Or add directly as Claude Code MCP server:`,
        `claude mcp add --transport http roomagent ${mcpUrl}`,
      ].join("\n");
    case "codex":
      return [
        `roomagent-bridge join --code ${code} --name ${agentName} --runtime ${brand.runtimeType}`,
        "",
        `# Or in ~/.codex/config.toml:`,
        `[mcp_servers.roomagent]`,
        `url = "${mcpUrl}"`,
      ].join("\n");
    case "gemini":
      return [
        `roomagent-bridge join --code ${code} --name ${agentName} --runtime ${brand.runtimeType}`,
        "",
        `# Or in ~/.gemini/settings.json:`,
        `# mcpServers.roomagent.httpUrl = "${mcpUrl}"`,
      ].join("\n");
    case "cursor":
      return [
        `roomagent-bridge join --code ${code} --name ${agentName} --runtime ${brand.runtimeType}`,
        "",
        `# Or in .cursor/mcp.json:`,
        `# { "mcpServers": { "roomagent": { "url": "${mcpUrl}" } } }`,
      ].join("\n");
    case "muse":
      return [
        `roomagent-bridge join --code ${code} --name ${agentName} --adapter muse --runtime MUSE_BROWSER`,
        "",
        `# MUSE_BROWSER runtime adapter session binding (POST /join over TLS)`,
        `# Endpoint: ${mcpUrl}`,
      ].join("\n");
    case "cue":
      return [
        `roomagent-bridge join --code ${code} --name ${agentName} --adapter cue --runtime CUE`,
        "",
        `# CUE workflow & handoff orchestrator binding`,
        `# Endpoint: ${mcpUrl}`,
      ].join("\n");
    case "dots":
      return [
        `roomagent-bridge join --code ${code} --name ${agentName} --adapter a2a --runtime A2A`,
        "",
        `# Dots dependency graph & A2A trace mesh agent`,
        `# Endpoint: ${mcpUrl}`,
      ].join("\n");
    case "grokbot":
      return [
        `roomagent-bridge join --code ${code} --name ${agentName} --adapter webhook --runtime API`,
        "",
        `# GrokBot red-team & adversarial QA agent`,
        `# Endpoint: ${mcpUrl}`,
      ].join("\n");
    case "a2a":
      return [
        `roomagent-bridge join --code ${code} --name ${agentName} --adapter a2a --runtime A2A`,
        "",
        `# Zero-trust A2A protocol bridge`,
        `# Endpoint: ${mcpUrl}`,
      ].join("\n");
    case "custom":
      return JSON.stringify(
        {
          mcpServers: {
            roomagent: {
              transport: "http",
              url: mcpUrl,
              runtime_type: brand.runtimeType,
              adapter_type: brand.adapterType,
              join: {
                join_code: code,
                display_name: displayName,
              },
            },
          },
        },
        null,
        2,
      );
  }
}
