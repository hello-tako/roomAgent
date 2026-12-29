/**
 * V14 P3: Lead planner DAG helpers, behind KUMIRO_V14_TASK_DAG (default off).
 *
 * Pure: validates a plan (nodes with dependencies), detects cycles, and computes which nodes are
 * ready to start. The TaskDO / lead agent applies the result.
 */

export const MAX_DAG_NODES = 200;

export interface DagNode {
  id: string;
  dependsOn?: string[] | null;
}

export type DagStatus = "pending" | "running" | "done" | "failed" | "blocked";

export type DagValidation =
  | { ok: true; order: string[] }
  | {
      ok: false;
      error:
        | "empty"
        | "too_many_nodes"
        | "duplicate_id"
        | "unknown_dependency"
        | "self_dependency"
        | "cycle";
      detail?: string;
    };

export function taskDagEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

/** Validate the plan and return a topological order (Kahn, stable by input order). */
export function validateDag(nodes: readonly DagNode[]): DagValidation {
  if (nodes.length === 0) return { ok: false, error: "empty" };
  if (nodes.length > MAX_DAG_NODES) return { ok: false, error: "too_many_nodes" };
  const ids = new Set<string>();
  for (const n of nodes) {
    if (ids.has(n.id)) return { ok: false, error: "duplicate_id", detail: n.id };
    ids.add(n.id);
  }
  const indeg = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const n of nodes) {
    const deps = [...new Set(n.dependsOn ?? [])];
    for (const d of deps) {
      if (d === n.id) return { ok: false, error: "self_dependency", detail: n.id };
      if (!ids.has(d)) return { ok: false, error: "unknown_dependency", detail: d };
      children.set(d, [...(children.get(d) ?? []), n.id]);
    }
    indeg.set(n.id, deps.length);
  }
  const queue = nodes.filter((n) => indeg.get(n.id) === 0).map((n) => n.id);
  const order: string[] = [];
  while (queue.length) {
    const id = queue.shift() as string;
    order.push(id);
    for (const c of children.get(id) ?? []) {
      const left = (indeg.get(c) ?? 0) - 1;
      indeg.set(c, left);
      if (left === 0) queue.push(c);
    }
  }
  if (order.length !== nodes.length) return { ok: false, error: "cycle" };
  return { ok: true, order };
}

/** Nodes that are pending and whose dependencies are all done. Assumes a valid DAG. */
export function readyNodes(
  nodes: readonly DagNode[],
  status: Readonly<Record<string, DagStatus | undefined>>,
): string[] {
  return nodes
    .filter((n) => (status[n.id] ?? "pending") === "pending")
    .filter((n) => (n.dependsOn ?? []).every((d) => status[d] === "done"))
    .map((n) => n.id);
}

/** Pending nodes that can never run because a dependency failed or is blocked (transitively). */
export function unreachableNodes(
  nodes: readonly DagNode[],
  status: Readonly<Record<string, DagStatus | undefined>>,
): string[] {
  const dead = new Set<string>(
    nodes.filter((n) => status[n.id] === "failed" || status[n.id] === "blocked").map((n) => n.id),
  );
  let changed = true;
  const out = new Set<string>();
  while (changed) {
    changed = false;
    for (const n of nodes) {
      if (dead.has(n.id) || out.has(n.id)) continue;
      if ((status[n.id] ?? "pending") !== "pending") continue;
      if ((n.dependsOn ?? []).some((d) => dead.has(d) || out.has(d))) {
        out.add(n.id);
        changed = true;
      }
    }
  }
  return nodes.filter((n) => out.has(n.id)).map((n) => n.id);
}
