/**
 * V14 P3 (S13): per-task budget policy, behind KUMIRO_V14_TASK_BUDGET (default off).
 *
 * A task may carry a budget (turns, tokens, cost in micro-USD). Usage is accumulated per task
 * and compared with the budget: under 80% is ok, 80%+ warns, 100%+ is exceeded (the task
 * should be BLOCKED for a human decision). This module is pure: it decides, the TaskDO applies.
 */

export const TASK_BUDGET_WARN_RATIO = 0.8;

export interface TaskBudget {
  maxTurns?: number | null;
  maxTokens?: number | null;
  maxCostMicroUsd?: number | null;
}

export interface TaskUsage {
  turns: number;
  tokens: number;
  costMicroUsd: number;
}

export type BudgetDimension = "turns" | "tokens" | "cost";

export type TaskBudgetDecision =
  | { status: "unlimited" }
  | { status: "ok"; ratio: number }
  | { status: "warn"; ratio: number; dimension: BudgetDimension }
  | { status: "exceeded"; ratio: number; dimension: BudgetDimension };

export function taskBudgetEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

export const EMPTY_TASK_USAGE: TaskUsage = { turns: 0, tokens: 0, costMicroUsd: 0 };

function cleanLimit(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

function cleanAmount(v: number | null | undefined): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/** Add a delta to usage; invalid or negative numbers count as zero. */
export function addTaskUsage(usage: TaskUsage, delta: Partial<TaskUsage>): TaskUsage {
  return {
    turns: usage.turns + cleanAmount(delta.turns),
    tokens: usage.tokens + cleanAmount(delta.tokens),
    costMicroUsd: usage.costMicroUsd + cleanAmount(delta.costMicroUsd),
  };
}

export function decideTaskBudget(
  budget: TaskBudget | null | undefined,
  usage: TaskUsage,
): TaskBudgetDecision {
  const dims: Array<[BudgetDimension, number | null, number]> = [
    ["turns", cleanLimit(budget?.maxTurns), usage.turns],
    ["tokens", cleanLimit(budget?.maxTokens), usage.tokens],
    ["cost", cleanLimit(budget?.maxCostMicroUsd), usage.costMicroUsd],
  ];
  let worst: { dimension: BudgetDimension; ratio: number } | null = null;
  for (const [dimension, limit, used] of dims) {
    if (limit === null) continue;
    const ratio = used / limit;
    if (!worst || ratio > worst.ratio) worst = { dimension, ratio };
  }
  if (!worst) return { status: "unlimited" };
  if (worst.ratio >= 1) return { status: "exceeded", ...worst };
  if (worst.ratio >= TASK_BUDGET_WARN_RATIO) return { status: "warn", ...worst };
  return { status: "ok", ratio: worst.ratio };
}
