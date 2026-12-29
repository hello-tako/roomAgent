/**
 * V14 P3: match a task's requirements to Agent Cards, behind KUMIRO_V14_AGENT_MATCH (default off).
 *
 * Pure: scores candidates, never assigns. The caller (TaskDO / Lead) picks from the ranking.
 */

export interface AgentCardLite {
  agentId: string;
  capabilities?: readonly string[] | null;
  tools?: readonly string[] | null;
  /** Relative cost per turn; lower is cheaper. */
  costPerTurn?: number | null;
  /** Agents already running this many tasks. */
  activeTasks?: number | null;
  available?: boolean | null;
}

export interface TaskRequirements {
  requiredCapabilities?: readonly string[] | null;
  preferredCapabilities?: readonly string[] | null;
  requiredTools?: readonly string[] | null;
  maxCostPerTurn?: number | null;
  excludeAgentIds?: readonly string[] | null;
}

export interface AgentMatch {
  agentId: string;
  score: number;
}

export function agentMatchEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

function norm(list: readonly string[] | null | undefined): Set<string> {
  return new Set((list ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));
}

/** Eligible agents ranked best first; ties break on agentId for determinism. */
export function rankAgents(cards: readonly AgentCardLite[], req: TaskRequirements): AgentMatch[] {
  const reqCaps = norm(req.requiredCapabilities);
  const prefCaps = norm(req.preferredCapabilities);
  const reqTools = norm(req.requiredTools);
  const excluded = new Set(req.excludeAgentIds ?? []);
  const out: AgentMatch[] = [];
  for (const c of cards) {
    if (excluded.has(c.agentId) || c.available === false) continue;
    const caps = norm(c.capabilities);
    const tools = norm(c.tools);
    if ([...reqCaps].some((x) => !caps.has(x))) continue;
    if ([...reqTools].some((x) => !tools.has(x))) continue;
    const cost = typeof c.costPerTurn === "number" && c.costPerTurn >= 0 ? c.costPerTurn : null;
    if (typeof req.maxCostPerTurn === "number" && cost !== null && cost > req.maxCostPerTurn) {
      continue;
    }
    let score = 100;
    for (const p of prefCaps) if (caps.has(p)) score += 10;
    score -= Math.min(50, Math.max(0, c.activeTasks ?? 0) * 5);
    if (cost !== null) score -= Math.min(30, cost);
    out.push({ agentId: c.agentId, score });
  }
  return out.sort((a, b) => b.score - a.score || a.agentId.localeCompare(b.agentId));
}

export function bestAgent(cards: readonly AgentCardLite[], req: TaskRequirements): string | null {
  return rankAgents(cards, req)[0]?.agentId ?? null;
}
