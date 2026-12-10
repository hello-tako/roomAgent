export interface AgentColorToken {
  readonly index: number;
  readonly name: string;
  readonly solidVar: string;
  readonly softVar: string;
  readonly fgVar: string;
}

export const AGENT_PALETTE: readonly AgentColorToken[] = [
  {
    index: 0,
    name: "terracotta",
    solidVar: "var(--agent-0-solid)",
    softVar: "var(--agent-0-soft)",
    fgVar: "var(--agent-0-fg)",
  },
  {
    index: 1,
    name: "teal",
    solidVar: "var(--agent-1-solid)",
    softVar: "var(--agent-1-soft)",
    fgVar: "var(--agent-1-fg)",
  },
  {
    index: 2,
    name: "sky",
    solidVar: "var(--agent-2-solid)",
    softVar: "var(--agent-2-soft)",
    fgVar: "var(--agent-2-fg)",
  },
  {
    index: 3,
    name: "violet",
    solidVar: "var(--agent-3-solid)",
    softVar: "var(--agent-3-soft)",
    fgVar: "var(--agent-3-fg)",
  },
  {
    index: 4,
    name: "amber",
    solidVar: "var(--agent-4-solid)",
    softVar: "var(--agent-4-soft)",
    fgVar: "var(--agent-4-fg)",
  },
  {
    index: 5,
    name: "rose",
    solidVar: "var(--agent-5-solid)",
    softVar: "var(--agent-5-soft)",
    fgVar: "var(--agent-5-fg)",
  },
  {
    index: 6,
    name: "emerald",
    solidVar: "var(--agent-6-solid)",
    softVar: "var(--agent-6-soft)",
    fgVar: "var(--agent-6-fg)",
  },
  {
    index: 7,
    name: "indigo",
    solidVar: "var(--agent-7-solid)",
    softVar: "var(--agent-7-soft)",
    fgVar: "var(--agent-7-fg)",
  },
] as const;

/**
 * Deterministic FNV-1a 32-bit hash of employee_id mapped to one of 8 palette slots.
 * Guarantees consistent colors across avatars, timeline, Kanban cards, and File Leases.
 */
export function hashEmployeeId(employeeId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < employeeId.length; i += 1) {
    hash ^= employeeId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % AGENT_PALETTE.length;
}

export function getAgentColor(employeeId: string): AgentColorToken {
  if (!employeeId) {
    return AGENT_PALETTE[0]!;
  }
  return AGENT_PALETTE[hashEmployeeId(employeeId)]!;
}

export function getInitials(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return "?";
  const parts = cleaned.split(/[\s_-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}
