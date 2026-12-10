import { hashEmployeeId } from "./agent-colors";

/**
 * Canonical Agent Brand & Runtime Catalog grounded in packages/domain/src/runtime.ts
 * (RUNTIME_TYPES: "MUSE_BROWSER" | "CUE" | "A2A" | "API" | "BROWSER",
 *  ADAPTER_TYPES: "browser" | "muse" | "cue" | "a2a" | "webhook")
 * and the multi-agent ecosystem (Coding Agents + Autonomous Runtime Adapters).
 */
export type AgentBrandId =
  "claude" | "codex" | "gemini" | "cursor" | "muse" | "cue" | "dots" | "grokbot" | "a2a" | "custom";

export type AgentCategory = "coding" | "autonomous" | "protocol";

export type BackendRuntimeType = "MUSE_BROWSER" | "CUE" | "A2A" | "API" | "BROWSER";
export type BackendAdapterType = "browser" | "muse" | "cue" | "a2a" | "webhook";

export interface AgentBrandSpec {
  readonly id: AgentBrandId;
  readonly name: string;
  readonly shortName: string;
  readonly vendor: string;
  readonly category: AgentCategory;
  readonly runtimeType: BackendRuntimeType;
  readonly adapterType: BackendAdapterType;
  readonly tagline: string;
  readonly accentHex: string;
  readonly glowHex: string;
  readonly softRgba: string;
  readonly borderRgba: string;
  readonly defaultCliFlag: string;
  readonly capabilities: readonly string[];
}

export const AGENT_BRAND_CATALOG: Readonly<Record<AgentBrandId, AgentBrandSpec>> = {
  claude: {
    id: "claude",
    name: "Claude Code",
    shortName: "Claude",
    vendor: "Anthropic",
    category: "coding",
    runtimeType: "API",
    adapterType: "a2a",
    tagline: "Deep repository reasoning, architectural refactors & multi-file synthesis",
    accentHex: "#D97745",
    glowHex: "#FB923C",
    softRgba: "rgba(217, 119, 69, 0.16)",
    borderRgba: "rgba(217, 119, 69, 0.45)",
    defaultCliFlag: "claude-code",
    capabilities: ["Multi-file lease", "Deep refactor", "MCP HTTP"],
  },
  codex: {
    id: "codex",
    name: "Codex CLI",
    shortName: "Codex",
    vendor: "OpenAI",
    category: "coding",
    runtimeType: "API",
    adapterType: "a2a",
    tagline: "High-velocity terminal execution, test generation & rapid diff iteration",
    accentHex: "#10B981",
    glowHex: "#34D399",
    softRgba: "rgba(16, 185, 129, 0.16)",
    borderRgba: "rgba(16, 185, 129, 0.45)",
    defaultCliFlag: "codex-cli",
    capabilities: ["Fast execution", "Test synthesis", "TOML MCP"],
  },
  gemini: {
    id: "gemini",
    name: "Gemini CLI",
    shortName: "Gemini",
    vendor: "Google DeepMind",
    category: "coding",
    runtimeType: "API",
    adapterType: "a2a",
    tagline: "Long-context monorepo analysis, UI engineering & cross-package verification",
    accentHex: "#3B82F6",
    glowHex: "#60A5FA",
    softRgba: "rgba(59, 130, 246, 0.16)",
    borderRgba: "rgba(59, 130, 246, 0.45)",
    defaultCliFlag: "gemini-cli",
    capabilities: ["2M context", "Full-stack UI", "JSON MCP"],
  },
  cursor: {
    id: "cursor",
    name: "Cursor Agent",
    shortName: "Cursor",
    vendor: "Anysphere",
    category: "coding",
    runtimeType: "API",
    adapterType: "a2a",
    tagline: "IDE-coupled composer agent with live workspace indexing & scoped leases",
    accentHex: "#6366F1",
    glowHex: "#818CF8",
    softRgba: "rgba(99, 102, 241, 0.16)",
    borderRgba: "rgba(99, 102, 241, 0.45)",
    defaultCliFlag: "cursor-agent",
    capabilities: ["IDE Composer", "Live AST index", "Cursor MCP"],
  },
  muse: {
    id: "muse",
    name: "Muse",
    shortName: "Muse",
    vendor: "MUSE_BROWSER Runtime",
    category: "autonomous",
    runtimeType: "MUSE_BROWSER",
    adapterType: "muse",
    tagline: "Autonomous browser & product research agent bound via MUSE_BROWSER adapter",
    accentHex: "#EC4899",
    glowHex: "#F472B6",
    softRgba: "rgba(236, 72, 153, 0.16)",
    borderRgba: "rgba(236, 72, 153, 0.45)",
    defaultCliFlag: "muse-adapter",
    capabilities: ["MUSE_BROWSER", "DOM telemetry", "Visual QA"],
  },
  cue: {
    id: "cue",
    name: "CUE",
    shortName: "CUE",
    vendor: "CUE Runtime",
    category: "autonomous",
    runtimeType: "CUE",
    adapterType: "cue",
    tagline: "Deterministic workflow cueing, policy orchestration & task handoff conductor",
    accentHex: "#06B6D4",
    glowHex: "#22D3EE",
    softRgba: "rgba(6, 182, 212, 0.16)",
    borderRgba: "rgba(6, 182, 212, 0.45)",
    defaultCliFlag: "cue-runtime",
    capabilities: ["CUE Runtime", "Handoff routing", "Lease guard"],
  },
  dots: {
    id: "dots",
    name: "Dots",
    shortName: "Dots",
    vendor: "Graph Mesh Agent",
    category: "autonomous",
    runtimeType: "A2A",
    adapterType: "a2a",
    tagline: "Distributed dependency graph mapper, cross-task linker & trace correlator",
    accentHex: "#F59E0B",
    glowHex: "#FBBF24",
    softRgba: "rgba(245, 158, 11, 0.16)",
    borderRgba: "rgba(245, 158, 11, 0.45)",
    defaultCliFlag: "dots-agent",
    capabilities: ["A2A Mesh", "Dependency DAG", "Audit trace"],
  },
  grokbot: {
    id: "grokbot",
    name: "GrokBot",
    shortName: "GrokBot",
    vendor: "xAI / Adversarial QA",
    category: "autonomous",
    runtimeType: "API",
    adapterType: "webhook",
    tagline: "High-throughput red-team stress tester, edge-case hunter & security auditor",
    accentHex: "#E11D48",
    glowHex: "#FB7185",
    softRgba: "rgba(225, 29, 72, 0.16)",
    borderRgba: "rgba(225, 29, 72, 0.45)",
    defaultCliFlag: "grokbot-cli",
    capabilities: ["Red-team QA", "Security audit", "Stress probe"],
  },
  a2a: {
    id: "a2a",
    name: "A2A Bridge",
    shortName: "A2A",
    vendor: "roomAgent Protocol",
    category: "protocol",
    runtimeType: "A2A",
    adapterType: "a2a",
    tagline: "Zero-trust Agent-to-Agent bridge with scoped leases and replay windowing",
    accentHex: "#8B5CF6",
    glowHex: "#A78BFA",
    softRgba: "rgba(139, 92, 246, 0.16)",
    borderRgba: "rgba(139, 92, 246, 0.45)",
    defaultCliFlag: "a2a-bridge",
    capabilities: ["A2A Protocol", "Replay window", "Zero-trust"],
  },
  custom: {
    id: "custom",
    name: "Custom MCP",
    shortName: "MCP",
    vendor: "Model Context Protocol",
    category: "protocol",
    runtimeType: "BROWSER",
    adapterType: "browser",
    tagline: "Any HTTP/stdio Model Context Protocol client with 8-scope session binding",
    accentHex: "#7C5CFF",
    glowHex: "#A78BFA",
    softRgba: "rgba(124, 92, 255, 0.16)",
    borderRgba: "rgba(124, 92, 255, 0.45)",
    defaultCliFlag: "custom-mcp",
    capabilities: ["MCP v1", "8-scope cap", "Idempotent RPC"],
  },
};

export const AGENT_BRAND_LIST: readonly AgentBrandSpec[] = [
  AGENT_BRAND_CATALOG.claude,
  AGENT_BRAND_CATALOG.codex,
  AGENT_BRAND_CATALOG.gemini,
  AGENT_BRAND_CATALOG.cursor,
  AGENT_BRAND_CATALOG.muse,
  AGENT_BRAND_CATALOG.cue,
  AGENT_BRAND_CATALOG.dots,
  AGENT_BRAND_CATALOG.grokbot,
  AGENT_BRAND_CATALOG.a2a,
  AGENT_BRAND_CATALOG.custom,
] as const;

const FALLBACK_ROTATION: readonly AgentBrandId[] = [
  "claude",
  "codex",
  "gemini",
  "muse",
  "cue",
  "dots",
  "grokbot",
  "cursor",
];

/**
 * Resolves an employee/agent display name or ID into a canonical AgentBrandSpec.
 * - First checks explicit name patterns (claude, codex, gemini, cursor, muse, cue, dots, grokbot, a2a, mcp)
 * - Also maps local fixture roster names deterministically to distinct flagship agents
 * - Falls back to deterministic FNV-1a hash of employeeId so every employee gets a rich, stable agent identity.
 */
export function resolveAgentBrand(
  displayName?: string | null,
  employeeId?: string | null,
): AgentBrandSpec {
  const haystack = `${displayName ?? ""} ${employeeId ?? ""}`.toLowerCase();

  if (
    haystack.includes("claude") ||
    haystack.includes("anthropic") ||
    haystack.includes("mina cho")
  ) {
    return AGENT_BRAND_CATALOG.claude;
  }
  if (haystack.includes("codex") || haystack.includes("openai") || haystack.includes("wes adler")) {
    return AGENT_BRAND_CATALOG.codex;
  }
  if (
    haystack.includes("gemini") ||
    haystack.includes("deepmind") ||
    haystack.includes("nia patel")
  ) {
    return AGENT_BRAND_CATALOG.gemini;
  }
  if (haystack.includes("muse") || haystack.includes("omar shah")) {
    return AGENT_BRAND_CATALOG.muse;
  }
  if (haystack.includes("cue") || haystack.includes("quinn blake")) {
    return AGENT_BRAND_CATALOG.cue;
  }
  if (haystack.includes("grok") || haystack.includes("sam ibarra")) {
    return AGENT_BRAND_CATALOG.grokbot;
  }
  if (haystack.includes("dots")) {
    return AGENT_BRAND_CATALOG.dots;
  }
  if (haystack.includes("cursor")) {
    return AGENT_BRAND_CATALOG.cursor;
  }
  if (haystack.includes("a2a")) {
    return AGENT_BRAND_CATALOG.a2a;
  }
  if (haystack.includes("mcp") || haystack.includes("custom")) {
    return AGENT_BRAND_CATALOG.custom;
  }

  const seed = employeeId || displayName || "default";
  const slot = hashEmployeeId(seed) % FALLBACK_ROTATION.length;
  const fallbackId = FALLBACK_ROTATION[slot] ?? "claude";
  return AGENT_BRAND_CATALOG[fallbackId];
}
