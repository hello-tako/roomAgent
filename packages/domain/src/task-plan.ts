export const workKinds = ["coding", "media", "support"] as const;
export type WorkKind = (typeof workKinds)[number];
export const artifactExpectations = {
  coding: "reviewed_code",
  media: "approved_media_file",
  support: "support_draft_only",
} as const;
export interface HandoffRef {
  artifact_id: string;
  version: number;
  sha256: string;
}
export function isHandoffRef(value: unknown): value is HandoffRef {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.artifact_id === "string" &&
    /^art_[a-f0-9]{32}$/.test(v.artifact_id) &&
    typeof v.version === "number" &&
    Number.isSafeInteger(v.version) &&
    v.version > 0 &&
    v.version <= 1_000_000 &&
    typeof v.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(v.sha256)
  );
}
export interface PlanNode {
  work_kind?: WorkKind;
  key: string;
  title: string;
  objective: string;
  depends_on: string[];
  suggested_paths: string[];
}
export type PlanValidation =
  | { ok: true; sorted: PlanNode[] }
  | { ok: false; reason: "DAG_INVALID" | "DAG_CYCLE"; keys: string[] };
export function validateTaskPlan(nodes: PlanNode[]): PlanValidation {
  const invalid = (keys: string[] = []): PlanValidation => ({
    ok: false,
    reason: "DAG_INVALID",
    keys,
  });
  if (!Array.isArray(nodes) || !nodes.length || nodes.length > 50) return invalid();
  const byKey = new Map<string, PlanNode>();
  for (const n of nodes) {
    if (
      !n ||
      (n.work_kind !== undefined && !workKinds.includes(n.work_kind)) ||
      !/^[\w.-]{1,60}$/.test(n.key) ||
      byKey.has(n.key) ||
      !n.title?.trim() ||
      n.title.length > 120 ||
      !n.objective?.trim() ||
      n.objective.length > 2000 ||
      !Array.isArray(n.depends_on) ||
      n.depends_on.length > 49 ||
      new Set(n.depends_on).size !== n.depends_on.length ||
      !Array.isArray(n.suggested_paths) ||
      n.suggested_paths.length > 20 ||
      n.suggested_paths.some((p) => typeof p !== "string" || !p.trim() || p.length > 200)
    )
      return invalid([n?.key ?? ""]);
    byKey.set(n.key, n);
  }
  const sorted: PlanNode[] = [],
    depth = new Map<string, number>(),
    trail: string[] = [];
  function visit(key: string): PlanValidation | null {
    if (depth.has(key)) return null;
    const n = byKey.get(key);
    if (!n) return invalid([key]);
    const repeat = trail.indexOf(key);
    if (repeat >= 0) return { ok: false, reason: "DAG_CYCLE", keys: trail.slice(repeat) };
    trail.push(key);
    let d = 1;
    for (const dep of n.depends_on) {
      const err = visit(dep);
      if (err) return err;
      d = Math.max(d, 1 + (depth.get(dep) ?? 0));
    }
    trail.pop();
    if (d > 10) return invalid([key]);
    depth.set(key, d);
    sorted.push(n);
    return null;
  }
  for (const n of nodes) {
    const err = visit(n.key);
    if (err) return err;
  }
  return { ok: true, sorted };
}
