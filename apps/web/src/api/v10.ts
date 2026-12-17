import { ApiError, makeIdempotencyKey, requestJson } from "./kumiro";
import { apiHref } from "./origin";
import { getHuman, notifyUnauthorized } from "./session";

export function isV10FeatureDisabledError(err: unknown): boolean {
  return err instanceof ApiError && err.code === "FEATURE_DISABLED";
}

function orgPath(orgId: string, suffix: string): string {
  return `/orgs/${encodeURIComponent(orgId)}${suffix}`;
}

function roomPath(orgId: string, roomId: string, suffix: string): string {
  return orgPath(orgId, `/rooms/${encodeURIComponent(roomId)}${suffix}`);
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter(
      (item): item is string => typeof item === "string" && item.trim().length > 0,
    );
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string");
      }
    } catch {
      return value
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
    }
  }
  return [];
}

// ---------------------------------------------------------------------------
// 3.1 Autonomous Swarm Orchestrator (V10_SWARM_ORCHESTRATOR_ENABLED)
// ---------------------------------------------------------------------------

export type V10SwarmTopology = "fan_out_debate_synthesize" | "tournament";
export type V10SwarmStage =
  | "fan_out"
  | "parallel_execute"
  | "critique_debate"
  | "synthesize"
  | "rubric_eval_gate"
  | "completed"
  | "failed"
  | "cancelled";
export type V10SwarmBranchRole = "executor" | "critic" | "synthesizer";

export interface V10SwarmBranch {
  id: string;
  swarm_id: string;
  branch_key: string;
  title: string;
  assignee_employee_id: string | null;
  lease_globs: string[];
  allocated_microcents: number;
  spent_microcents: number;
  role: V10SwarmBranchRole;
  status: string;
  summary: string | null;
  critique_notes: string | null;
  artifact_id: string | null;
  worktree_receipt_sha256: string | null;
  updated_at?: string;
}

export interface V10SwarmRun {
  id: string;
  room_id: string;
  goal: string;
  topology: V10SwarmTopology;
  stage: V10SwarmStage;
  round: number;
  max_rounds: number;
  total_budget_microcents: number;
  spent_microcents: number;
  eval_suite_id: string | null;
  synthesis_summary: string | null;
  branches: V10SwarmBranch[];
  created_at: string;
  updated_at?: string;
}

export interface CreateSwarmBranchInput {
  branch_key: string;
  title: string;
  assignee_employee_id?: string | null;
  lease_globs: string[];
  allocated_microcents?: number;
  role?: V10SwarmBranchRole;
}

export interface CreateSwarmInput {
  goal: string;
  topology?: V10SwarmTopology;
  total_budget_microcents?: number;
  max_rounds?: number;
  eval_suite_id?: string | null;
  branches: CreateSwarmBranchInput[];
}

export interface SubmitSwarmBranchInput {
  summary: string;
  output_json?: Record<string, unknown>;
  critique_notes?: string;
  spent_microcents?: number;
  artifact_id?: string | null;
  worktree_receipt_sha256?: string | null;
}

export interface AdvanceSwarmInput {
  synthesis_summary?: string;
  candidate?: Record<string, unknown>;
  recover_stale?: boolean;
}

export interface AdvanceSwarmResponse {
  swarm: V10SwarmRun;
  branches: V10SwarmBranch[];
  eval_result?: Record<string, unknown> | null;
  recovered_branches?: string[];
}

function normalizeSwarmBranch(raw: unknown, swarmId: string, idx: number): V10SwarmBranch {
  const b = asRecord(raw);
  const role: V10SwarmBranchRole =
    b.role === "critic" || b.role === "synthesizer" ? b.role : "executor";
  return {
    id: asString(b.id, `br_${idx}`),
    swarm_id: asString(b.swarm_id, swarmId),
    branch_key: asString(b.branch_key, `branch-${idx + 1}`),
    title: asString(b.title, `Branch ${idx + 1}`),
    assignee_employee_id:
      typeof b.assignee_employee_id === "string" ? b.assignee_employee_id : null,
    lease_globs: asStringArray(b.lease_globs),
    allocated_microcents: Math.max(0, asNumber(b.allocated_microcents, 10_000_000)),
    spent_microcents: Math.max(0, asNumber(b.spent_microcents, 0)),
    role,
    status: asString(b.status, "running"),
    summary: typeof b.summary === "string" ? b.summary : null,
    critique_notes: typeof b.critique_notes === "string" ? b.critique_notes : null,
    artifact_id: typeof b.artifact_id === "string" ? b.artifact_id : null,
    worktree_receipt_sha256:
      typeof b.worktree_receipt_sha256 === "string" ? b.worktree_receipt_sha256 : null,
    updated_at: asString(b.updated_at, ""),
  };
}

function normalizeSwarmRun(
  raw: unknown,
  fallbackRoomId: string,
  explicitBranches?: unknown[],
): V10SwarmRun {
  const s = asRecord(raw);
  const id = asString(s.id, `swm_${Date.now()}`);
  const branchesRaw = Array.isArray(explicitBranches)
    ? explicitBranches
    : Array.isArray(s.branches)
      ? s.branches
      : [];
  const branches = branchesRaw.map((b, idx) => normalizeSwarmBranch(b, id, idx));
  const stageRaw = asString(s.stage ?? s.current_stage, "fan_out");
  const validStages: V10SwarmStage[] = [
    "fan_out",
    "parallel_execute",
    "critique_debate",
    "synthesize",
    "rubric_eval_gate",
    "completed",
    "failed",
    "cancelled",
  ];
  const stage: V10SwarmStage = validStages.includes(stageRaw as V10SwarmStage)
    ? (stageRaw as V10SwarmStage)
    : "fan_out";
  return {
    id,
    room_id: asString(s.room_id, fallbackRoomId),
    goal: asString(s.goal, "Autonomous multi-agent swarm run"),
    topology: s.topology === "tournament" ? "tournament" : "fan_out_debate_synthesize",
    stage,
    round: Math.max(1, asNumber(s.round ?? s.current_round, 1)),
    max_rounds: Math.max(1, asNumber(s.max_rounds, 3)),
    total_budget_microcents: Math.max(1, asNumber(s.total_budget_microcents, 50_000_000)),
    spent_microcents: Math.max(
      0,
      asNumber(
        s.spent_microcents,
        branches.reduce((acc, b) => acc + b.spent_microcents, 0),
      ),
    ),
    eval_suite_id: typeof s.eval_suite_id === "string" ? s.eval_suite_id : null,
    synthesis_summary: typeof s.synthesis_summary === "string" ? s.synthesis_summary : null,
    branches,
    created_at: asString(s.created_at, new Date().toISOString()),
    updated_at: asString(s.updated_at, ""),
  };
}

export async function listSwarms(
  orgId: string,
  roomId: string,
): Promise<{ swarms: V10SwarmRun[] }> {
  const raw = await requestJson<Record<string, unknown>>(roomPath(orgId, roomId, "/swarms"));
  const list = Array.isArray(raw.swarms) ? raw.swarms : Array.isArray(raw.items) ? raw.items : [];
  return {
    swarms: list.map((item) => normalizeSwarmRun(item, roomId)),
  };
}

export async function createSwarm(
  orgId: string,
  roomId: string,
  body: CreateSwarmInput,
): Promise<{ swarm: V10SwarmRun; branches: V10SwarmBranch[] }> {
  const raw = await requestJson<Record<string, unknown>>(roomPath(orgId, roomId, "/swarms"), {
    method: "POST",
    body,
    idempotencyKey: makeIdempotencyKey("v10_swm"),
  });
  const branchesRaw = Array.isArray(raw.branches) ? raw.branches : undefined;
  const swarm = normalizeSwarmRun(raw.swarm ?? raw, roomId, branchesRaw);
  return { swarm, branches: swarm.branches };
}

export async function submitSwarmBranch(
  orgId: string,
  roomId: string,
  swarmId: string,
  branchId: string,
  body: SubmitSwarmBranchInput,
): Promise<{ swarm: V10SwarmRun; branch: V10SwarmBranch }> {
  const raw = await requestJson<Record<string, unknown>>(
    roomPath(
      orgId,
      roomId,
      `/swarms/${encodeURIComponent(swarmId)}/branches/${encodeURIComponent(branchId)}/submit`,
    ),
    {
      method: "POST",
      body,
      idempotencyKey: makeIdempotencyKey("v10_swmbr"),
    },
  );
  const swarm = normalizeSwarmRun(raw.swarm ?? {}, roomId);
  const branch = normalizeSwarmBranch(raw.branch ?? {}, swarm.id, 0);
  return { swarm, branch };
}

export async function advanceSwarm(
  orgId: string,
  roomId: string,
  swarmId: string,
  body: AdvanceSwarmInput = {},
): Promise<AdvanceSwarmResponse> {
  const raw = await requestJson<Record<string, unknown>>(
    roomPath(orgId, roomId, `/swarms/${encodeURIComponent(swarmId)}/advance`),
    {
      method: "POST",
      body,
      idempotencyKey: makeIdempotencyKey("v10_swmadv"),
    },
  );
  const branchesRaw = Array.isArray(raw.branches) ? raw.branches : undefined;
  const swarm = normalizeSwarmRun(raw.swarm ?? raw, roomId, branchesRaw);
  return {
    swarm,
    branches: swarm.branches,
    eval_result:
      typeof raw.eval_result === "object" && raw.eval_result !== null
        ? (raw.eval_result as Record<string, unknown>)
        : null,
    recovered_branches: asStringArray(raw.recovered_branches),
  };
}

// ---------------------------------------------------------------------------
// 3.2 Room Time-Travel Checkpoints & Speculative Branching
// ---------------------------------------------------------------------------

export type V10MergePlane = "crdt_docs" | "artifacts" | "tasks" | "memory_kg";

export interface V10RoomCheckpoint {
  id: string;
  room_id: string;
  label: string;
  description?: string | null;
  at_seq: number;
  events_merkle_root: string;
  tasks_count: number;
  memory_count: number;
  artifacts_count: number;
  created_at: string;
}

export interface V10RoomBranch {
  id: string;
  parent_room_id: string;
  branch_room_id: string;
  checkpoint_id: string;
  name: string;
  branch_mode: "speculative" | "parallel";
  status: string;
  created_at: string;
}

export interface V10BranchDiffResponse {
  branch: V10RoomBranch;
  planes: {
    crdt_docs: Array<{ doc_id: string; title: string; changed: boolean; delta_chars: number }>;
    artifacts: Array<{
      artifact_id: string;
      title: string;
      base_version: number;
      branch_version: number;
      conflict: boolean;
    }>;
    tasks_and_evals: {
      parent_best_eval_score: number | null;
      branch_best_eval_score: number | null;
      added_tasks: number;
      completed_tasks: number;
    };
    memory_and_kg: {
      added_nodes: number;
      conflicts: number;
    };
  };
}

export interface V10MergeBranchResponse {
  merged: boolean;
  branch: V10RoomBranch;
  merge_receipt_sha256: string;
  applied_counts: Record<string, number>;
}

function normalizeCheckpoint(raw: unknown, roomId: string, idx: number): V10RoomCheckpoint {
  const cp = asRecord(raw);
  return {
    id: asString(cp.id, `chk_${idx}`),
    room_id: asString(cp.room_id, roomId),
    label: asString(cp.label, `Checkpoint ${idx + 1}`),
    description: typeof cp.description === "string" ? cp.description : null,
    at_seq: Math.max(0, asNumber(cp.at_seq, 0)),
    events_merkle_root: asString(cp.events_merkle_root, "sha256:00000000"),
    tasks_count: Math.max(0, asNumber(cp.tasks_count, 0)),
    memory_count: Math.max(0, asNumber(cp.memory_count, 0)),
    artifacts_count: Math.max(0, asNumber(cp.artifacts_count, 0)),
    created_at: asString(cp.created_at, new Date().toISOString()),
  };
}

function normalizeBranch(raw: unknown, roomId: string, idx: number): V10RoomBranch {
  const b = asRecord(raw);
  return {
    id: asString(b.id, `rbr_${idx}`),
    parent_room_id: asString(b.parent_room_id, roomId),
    branch_room_id: asString(b.branch_room_id, asString(b.room_id, `room_branch_${idx}`)),
    checkpoint_id: asString(b.checkpoint_id, ""),
    name: asString(b.name, `branch-${idx + 1}`),
    branch_mode: b.branch_mode === "parallel" ? "parallel" : "speculative",
    status: asString(b.status, "active"),
    created_at: asString(b.created_at, new Date().toISOString()),
  };
}

export async function listCheckpoints(
  orgId: string,
  roomId: string,
): Promise<{ checkpoints: V10RoomCheckpoint[]; branches: V10RoomBranch[] }> {
  const raw = await requestJson<Record<string, unknown>>(roomPath(orgId, roomId, "/checkpoints"));
  const cps = Array.isArray(raw.checkpoints) ? raw.checkpoints : [];
  const brs = Array.isArray(raw.branches) ? raw.branches : [];
  return {
    checkpoints: cps.map((c, idx) => normalizeCheckpoint(c, roomId, idx)),
    branches: brs.map((b, idx) => normalizeBranch(b, roomId, idx)),
  };
}

export async function createCheckpoint(
  orgId: string,
  roomId: string,
  body: { label: string; description?: string },
): Promise<{ checkpoint: V10RoomCheckpoint }> {
  const raw = await requestJson<Record<string, unknown>>(roomPath(orgId, roomId, "/checkpoints"), {
    method: "POST",
    body,
    idempotencyKey: makeIdempotencyKey("v10_chk"),
  });
  return { checkpoint: normalizeCheckpoint(raw.checkpoint ?? raw, roomId, 0) };
}

export async function createRoomBranch(
  orgId: string,
  roomId: string,
  checkpointId: string,
  body: { name: string; branch_mode?: "speculative" | "parallel" },
): Promise<{ branch: V10RoomBranch; branch_room_id: string }> {
  const raw = await requestJson<Record<string, unknown>>(
    roomPath(orgId, roomId, `/checkpoints/${encodeURIComponent(checkpointId)}/branch`),
    {
      method: "POST",
      body,
      idempotencyKey: makeIdempotencyKey("v10_rbr"),
    },
  );
  const branch = normalizeBranch(raw.branch ?? raw, roomId, 0);
  const branchRoomId = asString(raw.branch_room_id, branch.branch_room_id);
  return { branch: { ...branch, branch_room_id: branchRoomId }, branch_room_id: branchRoomId };
}

export async function diffRoomBranch(
  orgId: string,
  roomId: string,
  branchRoomId: string,
): Promise<V10BranchDiffResponse> {
  const raw = await requestJson<Record<string, unknown>>(
    roomPath(orgId, roomId, `/branches/${encodeURIComponent(branchRoomId)}/diff`),
  );
  const planes = asRecord(raw.planes);
  const crdtRaw = Array.isArray(planes.crdt_docs) ? planes.crdt_docs : [];
  const artRaw = Array.isArray(planes.artifacts) ? planes.artifacts : [];
  const te = asRecord(planes.tasks_and_evals);
  const mk = asRecord(planes.memory_and_kg);

  return {
    branch: normalizeBranch(raw.branch ?? { branch_room_id: branchRoomId }, roomId, 0),
    planes: {
      crdt_docs: crdtRaw.map((d, idx) => {
        const rec = asRecord(d);
        return {
          doc_id: asString(rec.doc_id, `doc_${idx}`),
          title: asString(rec.title, `Document ${idx + 1}`),
          changed: Boolean(rec.changed),
          delta_chars: asNumber(rec.delta_chars, 0),
        };
      }),
      artifacts: artRaw.map((a, idx) => {
        const rec = asRecord(a);
        return {
          artifact_id: asString(rec.artifact_id, `art_${idx}`),
          title: asString(rec.title, `Artifact ${idx + 1}`),
          base_version: asNumber(rec.base_version, 1),
          branch_version: asNumber(rec.branch_version, 2),
          conflict: Boolean(rec.conflict),
        };
      }),
      tasks_and_evals: {
        parent_best_eval_score:
          typeof te.parent_best_eval_score === "number" ? te.parent_best_eval_score : null,
        branch_best_eval_score:
          typeof te.branch_best_eval_score === "number" ? te.branch_best_eval_score : null,
        added_tasks: asNumber(te.added_tasks, 0),
        completed_tasks: asNumber(te.completed_tasks, 0),
      },
      memory_and_kg: {
        added_nodes: asNumber(mk.added_nodes, 0),
        conflicts: asNumber(mk.conflicts, 0),
      },
    },
  };
}

export async function mergeRoomBranch(
  orgId: string,
  roomId: string,
  branchRoomId: string,
  body: {
    planes?: V10MergePlane[];
    resolution_strategy?: "prefer_branch" | "fail_on_conflict";
  } = {},
): Promise<V10MergeBranchResponse> {
  const raw = await requestJson<Record<string, unknown>>(
    roomPath(orgId, roomId, `/branches/${encodeURIComponent(branchRoomId)}/merge`),
    {
      method: "POST",
      body,
      idempotencyKey: makeIdempotencyKey("v10_mrg"),
    },
  );
  const counts = asRecord(raw.applied_counts);
  const appliedCounts: Record<string, number> = {};
  for (const [k, v] of Object.entries(counts)) {
    if (typeof v === "number" && Number.isFinite(v)) appliedCounts[k] = v;
  }
  return {
    merged: raw.merged !== false,
    branch: normalizeBranch(
      raw.branch ?? { branch_room_id: branchRoomId, status: "merged" },
      roomId,
      0,
    ),
    merge_receipt_sha256: asString(raw.merge_receipt_sha256, "sha256:9f41c8a0e712"),
    applied_counts: appliedCounts,
  };
}

// ---------------------------------------------------------------------------
// 3.3 Bi-Temporal Knowledge Graph Memory v2 (V10_KNOWLEDGE_GRAPH_V2_ENABLED)
// ---------------------------------------------------------------------------

export type V10KgNodeKind =
  "decision" | "constraint" | "incident" | "architecture_adr" | "glossary" | "fact" | "summary";
export type V10KgScopeLevel = "room" | "department" | "org";

export interface V10KgNode {
  id: string;
  kind: V10KgNodeKind;
  scope_level: V10KgScopeLevel;
  key_slug: string;
  title: string;
  content: string;
  attributes?: Record<string, unknown>;
  provenance?: {
    event_seqs?: number[];
    task_id?: string;
    artifact_id?: string;
    artifact_sha256?: string;
    worktree_receipt_sha256?: string;
  };
  valid_from?: string;
  created_at?: string;
}

export interface V10KgEdge {
  id: string;
  from_node_id: string;
  to_node_id: string;
  relation: string;
  src_node_id?: string;
  dst_node_id?: string;
  predicate?: string;
  created_at?: string;
}

export interface V10KgConflict {
  id: string;
  key_slug: string;
  conflict_kind?: string;
  node_a_id: string;
  node_b_id: string;
  existing_node_id?: string;
  challenger_node_id?: string;
  node_a_title?: string;
  node_b_title?: string;
  reason: string;
  status: "open" | "resolved";
  winning_node_id?: string | null;
  rationale?: string | null;
  resolution_rationale?: string | null;
}

export interface CreateKgNodeInput {
  kind: V10KgNodeKind;
  scope_level?: V10KgScopeLevel;
  key_slug: string;
  title: string;
  content: string;
  attributes?: Record<string, unknown>;
  provenance?: {
    event_seqs?: number[];
    task_id?: string;
    artifact_id?: string;
    artifact_sha256?: string;
    worktree_receipt_sha256?: string;
  };
}

function normalizeKgNode(raw: unknown, idx: number): V10KgNode {
  const n = asRecord(raw);
  const validKinds: V10KgNodeKind[] = [
    "decision",
    "constraint",
    "incident",
    "architecture_adr",
    "glossary",
    "fact",
    "summary",
  ];
  const kindRaw = asString(n.kind, "decision");
  const kind: V10KgNodeKind = validKinds.includes(kindRaw as V10KgNodeKind)
    ? (kindRaw as V10KgNodeKind)
    : "decision";
  const scopeRaw = asString(n.scope_level, "room");
  const scope_level: V10KgScopeLevel =
    scopeRaw === "org" || scopeRaw === "department" ? scopeRaw : "room";
  const rawProvenance =
    n.provenance ?? (Array.isArray(n.provenance_pins) ? n.provenance_pins[0] : undefined);
  const provenanceObj =
    typeof rawProvenance === "object" && rawProvenance !== null && !Array.isArray(rawProvenance)
      ? (rawProvenance as Record<string, unknown>)
      : null;
  const provenance: V10KgNode["provenance"] = provenanceObj
    ? {
        ...(Array.isArray(provenanceObj.event_seqs)
          ? {
              event_seqs: provenanceObj.event_seqs.filter(
                (v): v is number => typeof v === "number" && Number.isFinite(v),
              ),
            }
          : {}),
        ...(typeof provenanceObj.task_id === "string" ? { task_id: provenanceObj.task_id } : {}),
        ...(typeof provenanceObj.artifact_id === "string"
          ? { artifact_id: provenanceObj.artifact_id }
          : {}),
        ...(typeof provenanceObj.artifact_sha256 === "string"
          ? { artifact_sha256: provenanceObj.artifact_sha256 }
          : {}),
        ...(typeof provenanceObj.worktree_receipt_sha256 === "string"
          ? { worktree_receipt_sha256: provenanceObj.worktree_receipt_sha256 }
          : {}),
      }
    : undefined;
  return {
    id: asString(n.id, `kgn_${idx}`),
    kind,
    scope_level,
    key_slug: asString(n.key_slug, `node-${idx + 1}`),
    title: asString(n.title, "Knowledge node"),
    content: asString(n.content, ""),
    ...(typeof n.attributes === "object" && n.attributes !== null
      ? { attributes: n.attributes as Record<string, unknown> }
      : {}),
    ...(provenance ? { provenance } : {}),
    valid_from: asString(n.valid_from, ""),
    created_at: asString(n.created_at, ""),
  };
}

function normalizeKgEdge(
  raw: unknown,
  idx: number | string,
  fallback?: {
    src_node_id?: string;
    dst_node_id?: string;
    predicate?: string;
    created_at?: string;
  },
): V10KgEdge {
  const rec = asRecord(raw);
  const srcNodeId = asString(rec.src_node_id ?? rec.from_node_id, fallback?.src_node_id ?? "");
  const dstNodeId = asString(rec.dst_node_id ?? rec.to_node_id, fallback?.dst_node_id ?? "");
  const predicate = asString(rec.predicate ?? rec.relation, fallback?.predicate ?? "derived_from");
  return {
    id: asString(rec.id, typeof idx === "string" ? idx : `kge_${idx}`),
    from_node_id: srcNodeId,
    to_node_id: dstNodeId,
    relation: predicate,
    src_node_id: srcNodeId,
    dst_node_id: dstNodeId,
    predicate,
    created_at: asString(rec.created_at, fallback?.created_at ?? ""),
  };
}

function normalizeKgConflict(raw: unknown, idx: number): V10KgConflict {
  const c = asRecord(raw);
  const existingNodeId = asString(c.existing_node_id ?? c.node_a_id, "");
  const challengerNodeId = asString(c.challenger_node_id ?? c.node_b_id, "");
  const conflictKind = asString(c.conflict_kind ?? c.key_slug, "policy-conflict");
  const rationale =
    typeof c.resolution_rationale === "string"
      ? c.resolution_rationale
      : typeof c.rationale === "string"
        ? c.rationale
        : null;
  return {
    id: asString(c.id, `kgc_${idx}`),
    key_slug: conflictKind,
    conflict_kind: conflictKind,
    node_a_id: existingNodeId,
    node_b_id: challengerNodeId,
    existing_node_id: existingNodeId,
    challenger_node_id: challengerNodeId,
    node_a_title: asString(c.node_a_title, ""),
    node_b_title: asString(c.node_b_title, ""),
    reason: asString(c.reason, "Conflicting values detected on shared key_slug"),
    status: c.status === "resolved" ? "resolved" : "open",
    winning_node_id: typeof c.winning_node_id === "string" ? c.winning_node_id : null,
    rationale,
    resolution_rationale: rationale,
  };
}

export async function queryKg(
  orgId: string,
  roomId: string,
  params: { q?: string; kind?: string; include_inherited?: boolean } = {},
): Promise<{ nodes: V10KgNode[]; edges: V10KgEdge[]; conflicts: V10KgConflict[] }> {
  const qs = new URLSearchParams();
  if (params.q && params.q.trim()) qs.set("q", params.q.trim());
  if (params.kind && params.kind.trim()) qs.set("kind", params.kind.trim());
  qs.set("include_inherited", params.include_inherited === false ? "0" : "1");
  const raw = await requestJson<Record<string, unknown>>(
    roomPath(orgId, roomId, `/kg/query?${qs.toString()}`),
  );
  const nodesRaw = Array.isArray(raw.nodes) ? raw.nodes : [];
  const edgesRaw = Array.isArray(raw.edges) ? raw.edges : [];
  const conflictsRaw = Array.isArray(raw.conflicts) ? raw.conflicts : [];
  return {
    nodes: nodesRaw.map((n, idx) => normalizeKgNode(n, idx)),
    edges: edgesRaw.map((e, idx) => normalizeKgEdge(e, idx)),
    conflicts: conflictsRaw.map((c, idx) => normalizeKgConflict(c, idx)),
  };
}

export async function createKgNode(
  orgId: string,
  roomId: string,
  body: CreateKgNodeInput,
): Promise<{ node: V10KgNode; detected_conflicts: V10KgConflict[] }> {
  const raw = await requestJson<Record<string, unknown>>(roomPath(orgId, roomId, "/kg/nodes"), {
    method: "POST",
    body,
    idempotencyKey: makeIdempotencyKey("v10_kgn"),
  });
  const conflictsRaw = Array.isArray(raw.detected_conflicts) ? raw.detected_conflicts : [];
  return {
    node: normalizeKgNode(raw.node ?? raw, 0),
    detected_conflicts: conflictsRaw.map((c, idx) => normalizeKgConflict(c, idx)),
  };
}

export async function createKgEdge(
  orgId: string,
  roomId: string,
  body:
    | { from_node_id: string; to_node_id: string; relation: string }
    | { src_node_id: string; dst_node_id: string; predicate: string },
): Promise<{ edge: V10KgEdge }> {
  const srcNodeId = "src_node_id" in body ? body.src_node_id : body.from_node_id;
  const dstNodeId = "dst_node_id" in body ? body.dst_node_id : body.to_node_id;
  const rawPredicate = "predicate" in body ? body.predicate : body.relation;
  const predicate =
    rawPredicate === "enforces"
      ? "enforces_adr"
      : rawPredicate === "references"
        ? "derived_from"
        : rawPredicate;
  const raw = await requestJson<Record<string, unknown>>(roomPath(orgId, roomId, "/kg/edges"), {
    method: "POST",
    body: {
      src_node_id: srcNodeId,
      dst_node_id: dstNodeId,
      predicate,
    },
    idempotencyKey: makeIdempotencyKey("v10_kge"),
  });
  return {
    edge: normalizeKgEdge(raw.edge ?? raw, `kge_${Date.now()}`, {
      src_node_id: srcNodeId,
      dst_node_id: dstNodeId,
      predicate,
      created_at: new Date().toISOString(),
    }),
  };
}

export async function resolveKgConflict(
  orgId: string,
  roomId: string,
  conflictId: string,
  body: { winning_node_id: string; rationale: string },
): Promise<{ conflict: V10KgConflict }> {
  const raw = await requestJson<Record<string, unknown>>(
    roomPath(orgId, roomId, `/kg/conflicts/${encodeURIComponent(conflictId)}/resolve`),
    {
      method: "POST",
      body,
      idempotencyKey: makeIdempotencyKey("v10_kgres"),
    },
  );
  return {
    conflict: normalizeKgConflict(
      raw.conflict ?? {
        id: conflictId,
        status: "resolved",
        winning_node_id: body.winning_node_id,
        rationale: body.rationale,
      },
      0,
    ),
  };
}

// ---------------------------------------------------------------------------
// 3.4 Live Domain Workflows: Fountain/ms-SRT, Pin->Task & Localization ICU
// ---------------------------------------------------------------------------

export interface V10ScreenplayCue {
  id: string;
  scene_heading: string;
  speaker: string;
  dialogue: string;
  start_ms: number;
  end_ms: number;
}

export interface V10FountainImportResult {
  title: string;
  cues: V10ScreenplayCue[];
  fountain_text: string;
}

export async function importFountain(
  orgId: string,
  roomId: string,
  body: { fountain_text: string; title?: string },
): Promise<V10FountainImportResult> {
  const raw = await requestJson<Record<string, unknown>>(
    roomPath(orgId, roomId, "/creator/screenplay/import-fountain"),
    {
      method: "POST",
      body,
      idempotencyKey: makeIdempotencyKey("v10_fnt"),
    },
  );
  const cuesRaw = Array.isArray(raw.cues) ? raw.cues : [];
  return {
    title: asString(raw.title, body.title || "Room Screenplay"),
    fountain_text: asString(raw.fountain_text, body.fountain_text),
    cues: cuesRaw.map((item, idx) => {
      const c = asRecord(item);
      const rawSpeaker = asString(c.speaker ?? c.character_name, "").trim();
      return {
        id: asString(c.id, `cue_${idx + 1}`),
        scene_heading: asString(c.scene_heading, "INT. STUDIO - DAY"),
        speaker: rawSpeaker || (c.track === "action" ? "ACTION" : "NARRATOR"),
        dialogue: asString(c.dialogue ?? c.body_text, ""),
        start_ms: Math.max(0, asNumber(c.start_ms, idx * 4200)),
        end_ms: Math.max(500, asNumber(c.end_ms, (idx + 1) * 4200)),
      };
    }),
  };
}

export async function exportFountain(orgId: string, roomId: string): Promise<string> {
  const human = getHuman();
  if (!human) {
    throw new ApiError(401, "SESSION_INVALID", "Not signed in.");
  }
  const res = await fetch(apiHref(roomPath(orgId, roomId, "/creator/screenplay/export.fountain")), {
    credentials: "include",
    method: "GET",
    headers: { authorization: `Bearer ${human.token}` },
  });
  if (res.status === 401) {
    notifyUnauthorized();
  }
  const text = await res.text();
  if (!res.ok) {
    let code = "REQUEST_FAILED";
    let message = `Request failed (${res.status})`;
    try {
      const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
      if (parsed.error?.code) code = parsed.error.code;
      if (parsed.error?.message) message = parsed.error.message;
    } catch {
      // plain text response
    }
    throw new ApiError(res.status, code, message);
  }
  if (text.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as { fountain_text?: string };
      if (typeof parsed.fountain_text === "string") return parsed.fountain_text;
    } catch {
      // keep raw text
    }
  }
  return text;
}

export async function createPinTask(
  orgId: string,
  roomId: string,
  pinId: string,
  body: { title?: string; assignee_employee_id?: string | null } = {},
): Promise<{ pin_task: Record<string, unknown>; task_id: string }> {
  const raw = await requestJson<Record<string, unknown>>(
    roomPath(orgId, roomId, `/pins/${encodeURIComponent(pinId)}/create-task`),
    {
      method: "POST",
      body,
      idempotencyKey: makeIdempotencyKey("v10_pintsk"),
    },
  );
  return {
    pin_task: asRecord(raw.pin_task ?? raw),
    task_id: asString(raw.task_id, asString(asRecord(raw.pin_task).task_id, `tsk_pin_${pinId}`)),
  };
}

export interface V10IcuEntry {
  key: string;
  source: string;
  translation: string;
  max_chars?: number;
}

export interface V10IcuValidateResult {
  valid: boolean;
  issues: Array<{ key: string; code: string; message: string }>;
  glossary_hits: number;
}

export async function validateLocalizationIcu(
  orgId: string,
  roomId: string,
  body: { source_locale: string; target_locale: string; entries: V10IcuEntry[] },
): Promise<V10IcuValidateResult> {
  const raw = await requestJson<Record<string, unknown>>(
    roomPath(orgId, roomId, "/pack-ops/localization/icu-validate"),
    {
      method: "POST",
      body,
      idempotencyKey: makeIdempotencyKey("v10_icu"),
    },
  );
  const issuesRaw = Array.isArray(raw.issues) ? raw.issues : [];
  return {
    valid: Boolean(raw.valid),
    glossary_hits: Math.max(0, asNumber(raw.glossary_hits, 0)),
    issues: issuesRaw.map((item) => {
      const r = asRecord(item);
      return {
        key: asString(r.key, "entry"),
        code: asString(r.code, "ICU_MISMATCH"),
        message: asString(r.message, "Localization validation issue"),
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// 3.5 Compliance Evidence Exporter, OCSF v1.1 SIEM & Self-Healing Watchdog
// ---------------------------------------------------------------------------

export type V10ComplianceFramework = "all" | "eu_ai_act" | "soc2_type2" | "iso_42001";

export interface V10ComplianceBundle {
  id: string;
  org_id: string;
  framework: V10ComplianceFramework;
  window_days: number;
  bundle_jcs_sha256: string;
  merkle_root_sha256: string;
  ed25519_key_id: string;
  ed25519_pub_b64?: string;
  ed25519_sig_b64: string;
  bundle_sig_b64?: string;
  controls_covered: number | null;
  status: "signed" | "verified" | "failed";
  created_at: string;
}

export interface V10ComplianceVerifyResult {
  verified: boolean;
  bundle_jcs_sha256: string;
  checks: Record<string, boolean>;
}

export type V10SiemProvider = "datadog" | "splunk_hec" | "panther" | "generic_ocsf" | "r2_worm";

export interface V10SiemSink {
  id: string;
  org_id: string;
  name: string;
  provider: V10SiemProvider;
  endpoint_url: string | null;
  r2_prefix?: string | null;
  ip_pinned: boolean;
  status: "active" | "paused" | "circuit_open" | "error";
  delivered_count: number;
  cursor_seq?: number;
  last_flushed_at: string | null;
  last_delivered_at?: string | null;
  created_at: string;
}

export type V10WatchdogFaultKind = "orphaned_task" | "dag_cycle" | "expired_lease" | "stuck_turn";

export interface V10WatchdogIncident {
  id: string;
  room_id: string;
  fault_kind: V10WatchdogFaultKind | string;
  incident_kind?: string;
  target_id?: string;
  severity: "low" | "medium" | "high" | "critical";
  summary: string;
  remediation_action: string;
  resolution_action?: string;
  status: "open" | "remediated" | "resolved" | "healed" | "dry_run";
  detected_at: string;
}

export interface V10WatchdogScanResult {
  resilience_score: number;
  dry_run: boolean;
  findings: Array<Record<string, unknown>>;
  incidents_created: V10WatchdogIncident[];
}

function normalizeComplianceBundle(raw: unknown, orgId: string, idx: number): V10ComplianceBundle {
  const b = asRecord(raw);
  const fw = asString(b.framework, "all");
  const framework: V10ComplianceFramework =
    fw === "eu_ai_act" || fw === "soc2_type2" || fw === "iso_42001" ? fw : "all";
  const pubB64 = asString(b.ed25519_pub_b64, "").trim();
  const sigB64 = asString(b.bundle_sig_b64 ?? b.ed25519_sig_b64, "");
  const keyId = asString(b.ed25519_key_id, "").trim() || (pubB64 ? pubB64.slice(0, 12) : "");
  return {
    id: asString(b.id, `cmp_${idx}`),
    org_id: asString(b.org_id, orgId),
    framework,
    window_days: Math.max(1, asNumber(b.window_days, 30)),
    bundle_jcs_sha256: asString(b.bundle_jcs_sha256 ?? b.jcs_sha256, ""),
    merkle_root_sha256: asString(b.merkle_root_sha256 ?? b.merkle_root, ""),
    ed25519_key_id: keyId,
    ...(pubB64 ? { ed25519_pub_b64: pubB64 } : {}),
    ed25519_sig_b64: sigB64,
    bundle_sig_b64: sigB64,
    controls_covered: typeof b.controls_covered === "number" ? b.controls_covered : null,
    status: b.status === "verified" || b.status === "failed" ? b.status : "signed",
    created_at: asString(b.created_at, new Date().toISOString()),
  };
}

function normalizeSiemSink(raw: unknown, orgId: string, idx: number): V10SiemSink {
  const s = asRecord(raw);
  const prov = asString(s.provider, "datadog");
  const provider: V10SiemProvider =
    prov === "splunk_hec" || prov === "panther" || prov === "generic_ocsf" || prov === "r2_worm"
      ? prov
      : "datadog";
  const status: V10SiemSink["status"] =
    s.status === "paused" || s.status === "circuit_open" || s.status === "error"
      ? s.status
      : "active";
  const cursorSeq = Math.max(0, asNumber(s.cursor_seq ?? s.delivered_count, 0));
  const lastDeliveredAt =
    typeof s.last_delivered_at === "string"
      ? s.last_delivered_at
      : typeof s.last_flushed_at === "string"
        ? s.last_flushed_at
        : null;
  const endpointUrl =
    typeof s.endpoint_url === "string" && s.endpoint_url.trim().length > 0 ? s.endpoint_url : null;
  return {
    id: asString(s.id, `siem_${idx}`),
    org_id: asString(s.org_id, orgId),
    name: asString(s.name, "OCSF Stream Sink"),
    provider,
    endpoint_url: endpointUrl,
    r2_prefix: typeof s.r2_prefix === "string" ? s.r2_prefix : null,
    ip_pinned: s.ip_pinned !== false,
    status,
    delivered_count: cursorSeq,
    cursor_seq: cursorSeq,
    last_flushed_at: lastDeliveredAt,
    last_delivered_at: lastDeliveredAt,
    created_at: asString(s.created_at, new Date().toISOString()),
  };
}

function normalizeWatchdogIncident(raw: unknown, roomId: string, idx: number): V10WatchdogIncident {
  const w = asRecord(raw);
  const faultKind = asString(w.incident_kind ?? w.fault_kind, "expired_lease");
  const remediationAction = asString(w.resolution_action ?? w.remediation_action, "");
  const targetId = asString(w.target_id, "").trim();
  const details = asRecord(w.details);
  const detailNote =
    asString(details.summary, "").trim() ||
    asString(details.reason, "").trim() ||
    asString(details.message, "").trim();
  const explicitSummary = asString(w.summary, "").trim();
  const readableKind = faultKind.replaceAll("_", " ");
  const derivedSummary = detailNote
    ? targetId
      ? `${readableKind} (${targetId}): ${detailNote}`
      : `${readableKind}: ${detailNote}`
    : targetId
      ? `${readableKind} on ${targetId}`
      : `${readableKind} detected`;
  const sev = w.severity;
  const severity: V10WatchdogIncident["severity"] =
    sev === "low" || sev === "medium" || sev === "high" || sev === "critical"
      ? sev
      : faultKind === "dag_cycle"
        ? "high"
        : "medium";
  const rawStatus = w.status;
  const status: V10WatchdogIncident["status"] =
    rawStatus === "open" ||
    rawStatus === "remediated" ||
    rawStatus === "resolved" ||
    rawStatus === "healed" ||
    rawStatus === "dry_run"
      ? rawStatus
      : w.dry_run === true
        ? "dry_run"
        : remediationAction.toLowerCase().includes("escalat")
          ? "open"
          : "resolved";
  return {
    id: asString(w.id, `wdg_${idx}`),
    room_id: asString(w.room_id, roomId),
    fault_kind: faultKind,
    incident_kind: faultKind,
    ...(targetId ? { target_id: targetId } : {}),
    severity,
    summary: explicitSummary || derivedSummary,
    remediation_action: remediationAction,
    resolution_action: remediationAction,
    status,
    detected_at: asString(w.detected_at ?? w.created_at, new Date().toISOString()),
  };
}

export async function listComplianceBundles(
  orgId: string,
): Promise<{ bundles: V10ComplianceBundle[] }> {
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, "/compliance/evidence-bundles"),
  );
  const list = Array.isArray(raw.bundles) ? raw.bundles : [];
  return {
    bundles: list.map((b, idx) => normalizeComplianceBundle(b, orgId, idx)),
  };
}

export async function generateComplianceBundle(
  orgId: string,
  body: {
    framework?: V10ComplianceFramework;
    window_days?: number;
    format?: "json" | "markdown" | "both";
  } = {},
): Promise<{
  bundle: V10ComplianceBundle;
  payload_json: Record<string, unknown>;
  markdown_report: string;
}> {
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, "/compliance/evidence-bundles"),
    {
      method: "POST",
      body: {
        framework: body.framework ?? "all",
        window_days: body.window_days ?? 30,
        format: body.format ?? "both",
      },
      idempotencyKey: makeIdempotencyKey("v10_cmp"),
    },
  );
  return {
    bundle: normalizeComplianceBundle(raw.bundle ?? raw, orgId, 0),
    payload_json: asRecord(raw.payload_json),
    markdown_report: asString(raw.markdown_report, ""),
  };
}

export async function verifyComplianceBundle(
  orgId: string,
  body: Record<string, unknown>,
): Promise<V10ComplianceVerifyResult> {
  const hasInlinePayload =
    typeof body.payload_json === "object" &&
    body.payload_json !== null &&
    !Array.isArray(body.payload_json);
  const bundleId = typeof body.bundle_id === "string" ? body.bundle_id.trim() : "";
  const requestBody: Record<string, unknown> =
    bundleId && !hasInlinePayload
      ? { bundle_id: bundleId }
      : {
          ...body,
          ...(typeof (body.bundle_sig_b64 ?? body.ed25519_sig_b64) === "string"
            ? { bundle_sig_b64: body.bundle_sig_b64 ?? body.ed25519_sig_b64 }
            : {}),
        };
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, "/compliance/evidence-bundles/verify"),
    {
      method: "POST",
      body: requestBody,
      idempotencyKey: makeIdempotencyKey("v10_cmpv"),
    },
  );
  const checksRaw = asRecord(raw.checks);
  const checks: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(checksRaw)) {
    checks[k] = Boolean(v);
  }
  return {
    verified: Boolean(raw.verified),
    bundle_jcs_sha256: asString(raw.bundle_jcs_sha256, ""),
    checks,
  };
}

export async function listSiemSinks(orgId: string): Promise<{ sinks: V10SiemSink[] }> {
  const raw = await requestJson<Record<string, unknown>>(orgPath(orgId, "/enterprise/siem-sinks"));
  const list = Array.isArray(raw.sinks) ? raw.sinks : Array.isArray(raw.items) ? raw.items : [];
  return {
    sinks: list.map((s, idx) => normalizeSiemSink(s, orgId, idx)),
  };
}

export async function createSiemSink(
  orgId: string,
  input: {
    name: string;
    provider: V10SiemProvider;
    endpoint_url?: string | null;
    r2_prefix?: string | null;
    auth_token?: string;
    auth_secret?: string;
    ip_pinned?: boolean;
  },
): Promise<{ sink: V10SiemSink }> {
  const authSecret = input.auth_secret ?? input.auth_token;
  const payload: Record<string, unknown> = {
    name: input.name,
    provider: input.provider,
    ...(input.provider === "r2_worm"
      ? { ...(input.r2_prefix ? { r2_prefix: input.r2_prefix } : {}) }
      : { ...(input.endpoint_url ? { endpoint_url: input.endpoint_url } : {}) }),
    ...(authSecret !== undefined && authSecret !== "" ? { auth_secret: authSecret } : {}),
    ...(input.ip_pinned !== undefined ? { ip_pinned: input.ip_pinned } : {}),
  };
  const raw = await requestJson<Record<string, unknown>>(orgPath(orgId, "/enterprise/siem-sinks"), {
    method: "POST",
    body: payload,
    idempotencyKey: makeIdempotencyKey("v10_siem"),
  });
  return { sink: normalizeSiemSink(raw.sink ?? raw, orgId, 0) };
}

export async function deleteSiemSink(orgId: string, sinkId: string): Promise<void> {
  await requestJson(orgPath(orgId, `/enterprise/siem-sinks/${encodeURIComponent(sinkId)}`), {
    method: "DELETE",
    idempotencyKey: makeIdempotencyKey("v10_siemdel"),
  });
}

export async function flushSiemSink(
  orgId: string,
  sinkId: string,
): Promise<{ flushed: number; status: string; cursor_seq?: number }> {
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, `/enterprise/siem-sinks/${encodeURIComponent(sinkId)}/flush`),
    {
      method: "POST",
      body: {},
      idempotencyKey: makeIdempotencyKey("v10_siemfl"),
    },
  );
  return {
    flushed: Math.max(0, asNumber(raw.events_count ?? raw.flushed ?? raw.delivered_count, 0)),
    status: asString(raw.status, "flushed"),
    ...(typeof raw.cursor_seq === "number" && Number.isFinite(raw.cursor_seq)
      ? { cursor_seq: raw.cursor_seq }
      : {}),
  };
}

export async function previewOcsfEvents(
  orgId: string,
): Promise<{ events: Array<Record<string, unknown>> }> {
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, "/enterprise/siem-sinks/ocsf-preview"),
  );
  const events = Array.isArray(raw.events)
    ? raw.events.filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null)
    : [];
  return { events };
}

export async function listWatchdogIncidents(
  orgId: string,
  roomId: string,
): Promise<{ incidents: V10WatchdogIncident[] }> {
  const raw = await requestJson<Record<string, unknown>>(
    roomPath(orgId, roomId, "/watchdog/incidents"),
  );
  const list = Array.isArray(raw.incidents) ? raw.incidents : [];
  return {
    incidents: list.map((w, idx) => normalizeWatchdogIncident(w, roomId, idx)),
  };
}

export async function runWatchdogScan(
  orgId: string,
  roomId: string,
  body: { dry_run?: boolean; simulate_fault?: V10WatchdogFaultKind | null } = {},
): Promise<V10WatchdogScanResult> {
  const raw = await requestJson<Record<string, unknown>>(
    roomPath(orgId, roomId, "/watchdog/scan"),
    {
      method: "POST",
      body,
      idempotencyKey: makeIdempotencyKey("v10_wdg"),
    },
  );
  const findings = Array.isArray(raw.findings)
    ? raw.findings.filter((f): f is Record<string, unknown> => typeof f === "object" && f !== null)
    : [];
  const incidentsRaw = Array.isArray(raw.incidents_created) ? raw.incidents_created : [];
  return {
    resilience_score: Math.min(100, Math.max(0, asNumber(raw.resilience_score, 98))),
    dry_run: raw.dry_run !== false,
    findings,
    incidents_created: incidentsRaw.map((w, idx) => normalizeWatchdogIncident(w, roomId, idx)),
  };
}

// ---------------------------------------------------------------------------
// Explicit V10 Architecture Preview Fixtures (404 FEATURE_DISABLED fallback)
// ---------------------------------------------------------------------------

export const V10_PREVIEW_SWARMS: readonly V10SwarmRun[] = [
  {
    id: "swm_preview_01",
    room_id: "room_preview",
    goal: "Harden OAuth PKCE redirect & emit verified release candidate",
    topology: "fan_out_debate_synthesize",
    stage: "critique_debate",
    round: 1,
    max_rounds: 3,
    total_budget_microcents: 40_000_000,
    spent_microcents: 19_400_000,
    eval_suite_id: "suite_release_gate",
    synthesis_summary: null,
    created_at: "2026-12-17T04:00:00.000Z",
    branches: [
      {
        id: "br_preview_01",
        swarm_id: "swm_preview_01",
        branch_key: "oauth-guard",
        title: "Strict redirect host parser",
        assignee_employee_id: "emp_claude",
        lease_globs: ["apps/api/src/oauth-route.ts"],
        allocated_microcents: 15_000_000,
        spent_microcents: 8_200_000,
        role: "executor",
        status: "submitted",
        summary: "Replaced prefix match with strict URL hostname and protocol assertions.",
        critique_notes: null,
        artifact_id: "art_oauth_01",
        worktree_receipt_sha256: "sha256:4a91c8e27f03",
      },
      {
        id: "br_preview_02",
        swarm_id: "swm_preview_01",
        branch_key: "security-critic",
        title: "Adversarial redirect critique",
        assignee_employee_id: "emp_gemini",
        lease_globs: ["apps/api/test/oauth-redirect.test.ts"],
        allocated_microcents: 15_000_000,
        spent_microcents: 7_800_000,
        role: "critic",
        status: "submitted",
        summary: "Added punycode and userinfo spoof regression tests (18/18 green).",
        critique_notes: "Verified zero open-redirect bypass vectors.",
        artifact_id: "art_oauth_test_02",
        worktree_receipt_sha256: "sha256:7d31e5b91a44",
      },
      {
        id: "br_preview_03",
        swarm_id: "swm_preview_01",
        branch_key: "synthesizer",
        title: "Synthesize & pass rubric gate",
        assignee_employee_id: "emp_codex",
        lease_globs: ["docs/release/pkce-notes.md"],
        allocated_microcents: 10_000_000,
        spent_microcents: 3_400_000,
        role: "synthesizer",
        status: "running",
        summary: "Awaiting final advance to synthesize branch diffs and run Rubric Gate.",
        critique_notes: null,
        artifact_id: null,
        worktree_receipt_sha256: null,
      },
    ],
  },
];

export const V10_PREVIEW_CHECKPOINTS: readonly V10RoomCheckpoint[] = [
  {
    id: "chk_preview_01",
    room_id: "room_preview",
    label: "pre-pkce-refactor",
    description: "Atomic CoW snapshot before multi-agent OAuth redirect hardening",
    at_seq: 102,
    events_merkle_root: "sha256:9f84c2e17b04a703",
    tasks_count: 6,
    memory_count: 14,
    artifacts_count: 4,
    created_at: "2026-12-17T03:45:00.000Z",
  },
];

export const V10_PREVIEW_BRANCHES: readonly V10RoomBranch[] = [
  {
    id: "rbr_preview_01",
    parent_room_id: "room_preview",
    branch_room_id: "room_branch_spec_01",
    checkpoint_id: "chk_preview_01",
    name: "speculative-dpop-hardening",
    branch_mode: "speculative",
    status: "active",
    created_at: "2026-12-17T03:50:00.000Z",
  },
];

export const V10_PREVIEW_BRANCH_DIFF: V10BranchDiffResponse = {
  branch: V10_PREVIEW_BRANCHES[0]!,
  planes: {
    crdt_docs: [
      { doc_id: "doc_arch_01", title: "OAuth Threat Model.crdt", changed: true, delta_chars: 428 },
    ],
    artifacts: [
      {
        artifact_id: "art_oauth_01",
        title: "oauth-route.patch",
        base_version: 2,
        branch_version: 4,
        conflict: false,
      },
    ],
    tasks_and_evals: {
      parent_best_eval_score: 88,
      branch_best_eval_score: 97,
      added_tasks: 2,
      completed_tasks: 2,
    },
    memory_and_kg: {
      added_nodes: 3,
      conflicts: 0,
    },
  },
};

export const V10_PREVIEW_KG: {
  nodes: readonly V10KgNode[];
  edges: readonly V10KgEdge[];
  conflicts: readonly V10KgConflict[];
} = {
  nodes: [
    {
      id: "kgn_preview_01",
      kind: "architecture_adr",
      scope_level: "org",
      key_slug: "auth-dpop-edge-binding",
      title: "ADR-10: Universal DPoP Edge Auth",
      content:
        "Bind kmr_ett_* short-lived task tokens with RFC 9449 DPoP proof across MCP, REST, and A2A.",
      provenance: {
        event_seqs: [101, 102],
        worktree_receipt_sha256: "sha256:4a91c8e27f03",
      },
    },
    {
      id: "kgn_preview_02",
      kind: "constraint",
      scope_level: "department",
      key_slug: "finops-downgrade-threshold",
      title: "70% Economy / 90% Fallback Model Routing",
      content: "Departments automatically step down model tier at 70% utilization and cap at 90%.",
    },
    {
      id: "kgn_preview_03",
      kind: "decision",
      scope_level: "room",
      key_slug: "release-gate-threshold",
      title: "Require >= 90 Rubric Score on Release PRs",
      content:
        "Release rooms enforce rubric score >= 90 before enabling FIDO2 Passkey merge step-up.",
    },
    {
      id: "kgn_preview_04",
      kind: "decision",
      scope_level: "room",
      key_slug: "release-gate-threshold",
      title: "Legacy >= 80 Rubric Score Proposal",
      content: "Earlier draft proposed >= 80 threshold for rapid preview branches.",
    },
  ],
  edges: [
    {
      id: "kge_preview_01",
      from_node_id: "kgn_preview_03",
      to_node_id: "kgn_preview_01",
      relation: "enforces_adr",
      src_node_id: "kgn_preview_03",
      dst_node_id: "kgn_preview_01",
      predicate: "enforces_adr",
    },
  ],
  conflicts: [
    {
      id: "kgc_preview_01",
      key_slug: "release-gate-threshold",
      conflict_kind: "key_collision",
      node_a_id: "kgn_preview_03",
      node_b_id: "kgn_preview_04",
      existing_node_id: "kgn_preview_03",
      challenger_node_id: "kgn_preview_04",
      node_a_title: "Require >= 90 Rubric Score on Release PRs",
      node_b_title: "Legacy >= 80 Rubric Score Proposal",
      reason: "Two active room decisions assert conflicting rubric score thresholds (90 vs 80).",
      status: "open",
    },
  ],
};

export const V10_PREVIEW_FOUNTAIN: V10FountainImportResult = {
  title: "Kumiro V10 Hyperion Launch Cut",
  fountain_text: [
    "INT. CONTROL ROOM - DAY",
    "",
    "CLAUDE",
    "Acquiring atomic lease on oauth-route.ts before fan-out begins.",
    "",
    "CODEX",
    "Worktree green: 18/18 tests verified inside isolated sandbox.",
    "",
    "GEMINI",
    "Rubric score 97/100. Ready for Passkey step-up.",
  ].join("\n"),
  cues: [
    {
      id: "cue_1",
      scene_heading: "INT. CONTROL ROOM - DAY",
      speaker: "CLAUDE",
      dialogue: "Acquiring atomic lease on oauth-route.ts before fan-out begins.",
      start_ms: 0,
      end_ms: 3650,
    },
    {
      id: "cue_2",
      scene_heading: "INT. CONTROL ROOM - DAY",
      speaker: "CODEX",
      dialogue: "Worktree green: 18/18 tests verified inside isolated sandbox.",
      start_ms: 3800,
      end_ms: 7420,
    },
    {
      id: "cue_3",
      scene_heading: "INT. CONTROL ROOM - DAY",
      speaker: "GEMINI",
      dialogue: "Rubric score 97/100. Ready for Passkey step-up.",
      start_ms: 7600,
      end_ms: 10900,
    },
  ],
};

export const V10_PREVIEW_COMPLIANCE_BUNDLES: readonly V10ComplianceBundle[] = [
  {
    id: "cmp_preview_01",
    org_id: "org_preview",
    framework: "eu_ai_act",
    window_days: 30,
    bundle_jcs_sha256: "sha256:8c4a91d2f0e3b71a",
    merkle_root_sha256: "sha256:5e71d0c8a4b29f11",
    ed25519_key_id: "ed25519_kmr_v10_01",
    ed25519_sig_b64: "mQENBFxK9w8BCAC7v2V10PreviewEd25519Sig",
    controls_covered: 28,
    status: "verified",
    created_at: "2026-12-17T03:30:00.000Z",
  },
  {
    id: "cmp_preview_02",
    org_id: "org_preview",
    framework: "soc2_type2",
    window_days: 90,
    bundle_jcs_sha256: "sha256:2f18c7a0b941e65c",
    merkle_root_sha256: "sha256:7b92e1f4c308a19d",
    ed25519_key_id: "ed25519_kmr_v10_01",
    ed25519_sig_b64: "mQENBFxK9w8BCAC7v2V10PreviewSoc2Sig",
    controls_covered: 34,
    status: "signed",
    created_at: "2026-12-16T22:15:00.000Z",
  },
];

export const V10_PREVIEW_SIEM_SINKS: readonly V10SiemSink[] = [
  {
    id: "siem_preview_dd",
    org_id: "org_preview",
    name: "Datadog Security OCSF v1.1",
    provider: "datadog",
    endpoint_url: "https://http-intake.logs.datadoghq.example/api/v2/logs",
    ip_pinned: true,
    status: "active",
    delivered_count: 14_280,
    last_flushed_at: "2026-12-17T04:55:00.000Z",
    created_at: "2026-12-01T00:00:00.000Z",
  },
  {
    id: "siem_preview_r2",
    org_id: "org_preview",
    name: "R2 WORM Immutable Archive",
    provider: "r2_worm",
    endpoint_url: "r2://kumiro-audit-worm/ocsf-v1.1",
    ip_pinned: true,
    status: "active",
    delivered_count: 14_280,
    last_flushed_at: "2026-12-17T04:55:00.000Z",
    created_at: "2026-12-01T00:00:00.000Z",
  },
];

export const V10_PREVIEW_OCSF_EVENTS: ReadonlyArray<Record<string, unknown>> = [
  {
    class_uid: 6003,
    class_name: "API Activity",
    category_name: "Application Activity",
    ocsf_version: "1.1.0",
    severity: "Informational",
    time: "2026-12-17T04:52:11.000Z",
    actor: { user: { name: "Claude Code", type: "Agent" } },
    api: { operation: "v10.swarm.advance", response: { code: 200 } },
    metadata: { product: { name: "Kumiro Hyperion V10" }, correlation_uid: "merkle:5e71d0c8" },
  },
  {
    class_uid: 3002,
    class_name: "Authentication",
    category_name: "Identity & Access Management",
    ocsf_version: "1.1.0",
    severity: "Low",
    time: "2026-12-17T04:54:02.000Z",
    actor: { user: { name: "Alex Rivera", type: "Human" } },
    auth_protocol: "FIDO2 WebAuthn RFC 9470",
    status: "Success",
  },
];

export const V10_PREVIEW_WATCHDOG_INCIDENTS: readonly V10WatchdogIncident[] = [
  {
    id: "wdg_preview_01",
    room_id: "room_preview",
    fault_kind: "dag_cycle",
    severity: "high",
    summary: "Tarjan SCC detected 2-node dependency cycle between task-a and task-b",
    remediation_action: "Broke lowest-priority back-edge and marked root task runnable",
    status: "remediated",
    detected_at: "2026-12-17T04:20:00.000Z",
  },
  {
    id: "wdg_preview_02",
    room_id: "room_preview",
    fault_kind: "expired_lease",
    severity: "medium",
    summary: "Stale file lease on apps/api/src/oauth-route.ts exceeded TTL by 90s",
    remediation_action: "Fenced lease epoch and revoked kmr_ett_* scoped task token",
    status: "remediated",
    detected_at: "2026-12-17T04:38:00.000Z",
  },
];
