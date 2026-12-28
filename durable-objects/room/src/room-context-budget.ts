/** V14 P2: context window budget for agent wake context (behind KUMIRO_V14_CONTEXT_BUDGET). Pure, deterministic, no I/O. */

export const CONTEXT_BUDGET_DEFAULT_TOKENS = 4000;
export const CONTEXT_BUDGET_MIN_TOKENS = 256;
export const CONTEXT_BUDGET_MAX_TOKENS = 64000;

export interface ContextMessage {
  seq: number;
  actorId: string;
  body: string;
}

export interface ContextBudgetInput {
  summary?: string | null;
  messages: readonly ContextMessage[];
  budgetTokens?: number | null;
}

export interface ContextBudgetResult {
  summary: string;
  messages: ContextMessage[];
  droppedCount: number;
  usedTokens: number;
  budgetTokens: number;
}

export function isContextBudgetEnabled(flag: string | undefined | null): boolean {
  return flag === "1" || flag === "true";
}

/** Rough token estimate: ~4 chars per token, plus a small per-message overhead. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function clampBudget(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return CONTEXT_BUDGET_DEFAULT_TOKENS;
  return Math.min(
    CONTEXT_BUDGET_MAX_TOKENS,
    Math.max(CONTEXT_BUDGET_MIN_TOKENS, Math.floor(value)),
  );
}

function messageCost(m: ContextMessage): number {
  return estimateTokens(m.body) + estimateTokens(m.actorId) + 4;
}

/**
 * Keep the newest messages that fit. The summary (if any) is reserved first, truncated to at most
 * half the budget. The newest message is always kept (truncated if it alone exceeds the remainder).
 */
export function applyContextBudget(input: ContextBudgetInput): ContextBudgetResult {
  const budget = clampBudget(input.budgetTokens);
  let summary = (input.summary ?? "").trim();
  const summaryCap = Math.floor(budget / 2);
  if (estimateTokens(summary) > summaryCap) summary = summary.slice(0, summaryCap * 4);
  let remaining = budget - estimateTokens(summary);
  const kept: ContextMessage[] = [];
  const all = input.messages;
  for (let i = all.length - 1; i >= 0; i--) {
    const m = all[i];
    if (!m) continue;
    const cost = messageCost(m);
    if (cost > remaining) {
      if (kept.length === 0) {
        const room = Math.max(1, remaining - estimateTokens(m.actorId) - 4);
        kept.push({ ...m, body: m.body.slice(0, room * 4) });
        remaining = 0;
      }
      break;
    }
    kept.push(m);
    remaining -= cost;
  }
  kept.reverse();
  return {
    summary,
    messages: kept,
    droppedCount: all.length - kept.length,
    usedTokens: budget - remaining,
    budgetTokens: budget,
  };
}

/** Wire shape attached to a hosted-runner wake job when the budget flag is on. */
export function buildWakeContextPayload(input: ContextBudgetInput): {
  summary: string;
  messages: ContextMessage[];
  dropped_count: number;
  budget_tokens: number;
} {
  const r = applyContextBudget(input);
  return {
    summary: r.summary,
    messages: r.messages,
    dropped_count: r.droppedCount,
    budget_tokens: r.budgetTokens,
  };
}
