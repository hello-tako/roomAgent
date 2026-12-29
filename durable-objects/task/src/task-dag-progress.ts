/**
 * V14 P3: DAG progress summary + critical path, behind KUMIRO_V14_TASK_DAG (default off).
 * Pure: the lead/UI uses it to show how far a plan is and what blocks it.
 */
import { readyNodes, unreachableNodes, type DagNode, type DagStatus } from "./task-dag";

export interface DagProgress {
  total: number;
  counts: Record<DagStatus, number>;
  ready: string[];
  unreachable: string[];
  state: "complete" | "stuck" | "in_progress" | "not_started";
  percentDone: number;
}

export function dagProgress(
  nodes: readonly DagNode[],
  status: Readonly<Record<string, DagStatus | undefined>>,
): DagProgress {
  const counts: Record<DagStatus, number> = {
    pending: 0,
    running: 0,
    done: 0,
    failed: 0,
    blocked: 0,
  };
  for (const n of nodes) counts[status[n.id] ?? "pending"] += 1;
  const ready = readyNodes(nodes, status);
  const unreachable = unreachableNodes(nodes, status);
  const total = nodes.length;
  let state: DagProgress["state"];
  if (total > 0 && counts.done === total) state = "complete";
  else if (counts.running === 0 && ready.length === 0) state = "stuck";
  else if (counts.done === 0 && counts.running === 0) state = "not_started";
  else state = "in_progress";
  return {
    total,
    counts,
    ready,
    unreachable,
    state,
    percentDone: total === 0 ? 0 : Math.round((counts.done / total) * 100),
  };
}

/** Longest dependency chain (node ids, root first). Assumes a valid DAG; ties keep input order. */
export function criticalPath(nodes: readonly DagNode[]): string[] {
  const byId = new Map(nodes.map((n) => [n.id, n] as const));
  const memo = new Map<string, string[]>();
  const visiting = new Set<string>();
  const chain = (id: string): string[] => {
    const hit = memo.get(id);
    if (hit) return hit;
    if (visiting.has(id)) return [id];
    visiting.add(id);
    let best: string[] = [];
    for (const d of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(d)) continue;
      const c = chain(d);
      if (c.length > best.length) best = c;
    }
    visiting.delete(id);
    const out = [...best, id];
    memo.set(id, out);
    return out;
  };
  let longest: string[] = [];
  for (const n of nodes) {
    const c = chain(n.id);
    if (c.length > longest.length) longest = c;
  }
  return longest;
}
