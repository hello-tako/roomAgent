import { createId, isId, redactSecrets, sha256Hex } from "@ai-company/domain";
import type { Context } from "hono";
import { randomHex } from "./gateway-auth";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity, type ApiApp, type RoomActor } from "./room-access";
import { requireUltraFlag } from "./ultra-flags";
import { canonicalizeJcs } from "./v9-agent-firewall";
import { computeMerkleTreeHeadHex } from "./v9-dpop-merkle-admin2";
import { appendImmutableAuditEvent, resolveAuditChainKey } from "./w1-audit-log";
import { w2RoomAccess } from "./w2-room-access";
import { isOrgAbuseLocked, resolveW7HumanRole } from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;
type DbReader = Pick<D1Database, "prepare">;

const CHECKPOINT_ID_RE = /^chk_[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const TERMINAL_TASK_STATES = new Set(["COMPLETED", "CANCELLED", "FAILED", "EXPIRED"]);
const VALID_BRANCH_MODES = new Set<V10BranchMode>(["speculative", "parallel"]);
const VALID_MERGE_PLANES = new Set<V10MergePlane>(["crdt_docs", "artifacts", "tasks", "memory_kg"]);
const VALID_RESOLUTION_STRATEGIES = new Set<V10MergeResolutionStrategy>([
  "prefer_branch",
  "fail_on_conflict",
]);
const MAX_LABEL_CHARS = 160;
const MAX_DESC_CHARS = 1000;
const MAX_BRANCH_NAME_CHARS = 120;
const MAX_SHADOW_OUTBOUND_ENTRIES = 200;
const MAX_JSON_REDACT_DEPTH = 6;
const MAX_BRANCH_NESTING_DEPTH = 16;

export type V10BranchMode = "speculative" | "parallel";
export type V10BranchStatus = "active" | "merged" | "abandoned";
export type V10MergePlane = "crdt_docs" | "artifacts" | "tasks" | "memory_kg";
export type V10MergeResolutionStrategy = "prefer_branch" | "fail_on_conflict";

export interface SpeculativeShadowOutboundEntry {
  connector: string;
  action: string;
  target?: string | null;
  payload?: Record<string, unknown>;
  actor_id?: string | null;
  timestamp?: string;
}

export interface RecordedShadowOutboundEntry {
  id: string;
  captured_at: string;
  connector: string;
  action: string;
  target: string | null;
  actor_id: string | null;
  payload: Record<string, unknown>;
}

interface CheckpointRow {
  id: string;
  org_id: string;
  room_id: string;
  label: string;
  description: string;
  at_seq: number;
  events_merkle_root: string;
  tasks_snapshot_json: string;
  memory_snapshot_json: string;
  crdt_snapshot_json: string;
  artifacts_snapshot_json: string;
  worktrees_snapshot_json: string;
  tasks_count: number;
  memory_count: number;
  artifacts_count: number;
  created_by: string;
  created_at: string;
}

interface RoomBranchRow {
  id: string;
  org_id: string;
  parent_room_id: string;
  branch_room_id: string;
  checkpoint_id: string;
  forked_at_seq: number;
  name: string;
  branch_mode: V10BranchMode;
  status: V10BranchStatus;
  shadow_outbound_log_json: string;
  merge_receipt_sha256: string | null;
  merged_by: string | null;
  merged_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface TaskSnapshotRow {
  id: string;
  title: string;
  objective: string;
  state: string;
  creator_type: "human" | "employee";
  creator_id: string;
  assignee_id: string | null;
  handoff_count: number;
  human_review_required: number;
  pause_reason: string | null;
  version: number;
  completion_policy: string;
  correlation_id: string;
  created_at: string;
  updated_at: string;
}

interface RoomMemorySnapshotItem {
  source: "room_memory";
  id: string;
  kind: "summary" | "decision" | "fact";
  body: string;
  source_event_from: number | null;
  source_event_to: number | null;
  created_by: string;
  created_at: string;
}

interface KgNodeSnapshotItem {
  source: "kg_node";
  id: string;
  department_id: string | null;
  room_id: string | null;
  scope_level: "room" | "department" | "org";
  kind: string;
  key_slug: string;
  title: string;
  content: string;
  attributes_json: string;
  data_classification: string;
  agency_client_id: string | null;
  status: string;
  valid_from: string;
  created_by_type: "human" | "employee" | "system";
  created_by_id: string;
  created_at: string;
}

type MemorySnapshotEntry = RoomMemorySnapshotItem | KgNodeSnapshotItem;

interface CrdtDocRow {
  id: string;
  title: string;
  yjs_state_b64: string;
  yjs_sv_b64: string;
  plain_text: string;
  version: number;
  r2_snapshot_key: string | null;
  yjs_byte_length: number;
  yjs_sha256: string | null;
  updated_by_type: "human" | "employee";
  updated_by_id: string;
  created_at: string;
  updated_at: string;
}

interface CrdtSnapshotEntry {
  id: string;
  title: string;
  version: number;
  r2_key: string | null;
  r2_snapshot_key: string | null;
  yjs_state_b64: string;
  yjs_sv_b64: string;
  yjs_byte_length: number;
  yjs_sha256: string | null;
  plain_text: string;
  plain_text_sha256: string;
  updated_by_type: "human" | "employee";
  updated_by_id: string;
  created_at: string;
  updated_at: string;
}

interface RichArtifactRow {
  id: string;
  kind: string;
  title: string;
  doc_id: string | null;
  content_json: string;
  r2_key: string | null;
  mime_type: string | null;
  byte_size: number | null;
  sha256: string | null;
  linked_pr_url: string | null;
  review_status: string;
  current_version: number;
  created_by_type: "human" | "employee";
  created_by_id: string;
  created_at: string;
  updated_at: string;
}

interface ArtifactSnapshotEntry {
  id: string;
  kind: string;
  title: string;
  doc_id: string | null;
  content_json: string;
  content_sha256: string;
  r2_key: string | null;
  mime_type: string | null;
  byte_size: number | null;
  sha256: string | null;
  linked_pr_url: string | null;
  review_status: string;
  current_version: number;
  created_by_type: "human" | "employee";
  created_by_id: string;
  created_at: string;
  updated_at: string;
}

interface WorktreeReceiptRow {
  id: string;
  task_id: string | null;
  artifact_id: string | null;
  employee_id: string;
  repo_slug: string;
  branch_name: string;
  base_sha: string | null;
  status: string;
  exit_code: number;
  verified_receipt_sha256: string | null;
  created_at: string;
}

interface BranchKgNodeRow {
  id: string;
  department_id: string | null;
  room_id: string | null;
  scope_level: "room" | "department" | "org";
  kind: string;
  key_slug: string;
  title: string;
  content: string;
  attributes_json: string;
  data_classification: string;
  agency_client_id: string | null;
  status: string;
  valid_from: string;
  created_by_type: "human" | "employee" | "system";
  created_by_id: string;
  created_at: string;
}

export interface V10RoomCheckpoint {
  id: string;
  org_id: string;
  room_id: string;
  label: string;
  description: string;
  at_seq: number;
  events_merkle_root: string;
  tasks_count: number;
  memory_count: number;
  artifacts_count: number;
  created_by: string;
  created_at: string;
}

export interface V10RoomBranch {
  id: string;
  org_id: string;
  parent_room_id: string;
  branch_room_id: string;
  checkpoint_id: string;
  forked_at_seq: number;
  name: string;
  branch_mode: V10BranchMode;
  status: V10BranchStatus;
  shadow_outbound_log: RecordedShadowOutboundEntry[];
  merge_receipt_sha256: string | null;
  merged_by: string | null;
  merged_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface V10BranchCrdtDiffEntry {
  doc_id: string;
  branch_doc_id: string | null;
  title: string;
  changed: boolean;
  delta_chars: number;
}

export interface V10BranchArtifactDiffEntry {
  artifact_id: string;
  branch_artifact_id: string | null;
  title: string;
  base_version: number;
  branch_version: number;
  parent_version: number;
  changed: boolean;
  conflict: boolean;
}

export interface V10BranchDiffPlanes {
  crdt_docs: V10BranchCrdtDiffEntry[];
  artifacts: V10BranchArtifactDiffEntry[];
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
}

interface ComputedBranchDiff {
  planes: V10BranchDiffPlanes;
  baseDocs: CrdtSnapshotEntry[];
  branchDocsById: Map<string, CrdtDocRow>;
  clonedDocIdToBaseId: Map<string, string>;
  baseIdToClonedDocId: Map<string, string>;
  baseArtifacts: ArtifactSnapshotEntry[];
  branchArtifactsById: Map<string, RichArtifactRow>;
  parentArtifactsById: Map<string, RichArtifactRow>;
  clonedArtIdToBaseId: Map<string, string>;
  baseIdToClonedArtId: Map<string, string>;
  baseTasks: TaskSnapshotRow[];
  branchTasks: TaskSnapshotRow[];
  clonedTaskIdToBaseId: Map<string, string>;
  branchKgNodes: BranchKgNodeRow[];
  clonedKgNodeIds: Set<string>;
}

function jsonErr(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 409,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): Response {
  return c.json(
    {
      ...(extra ?? {}),
      error: { code, message, request_id: c.get("requestId") },
    },
    status,
  );
}

function safeParseArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function redactUnknownValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_JSON_REDACT_DEPTH) {
    return "[REDACTED_MAX_DEPTH]";
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknownValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[redactSecrets(key)] = redactUnknownValue(entry, depth + 1);
  }
  return out;
}

function serializeCheckpoint(row: CheckpointRow): V10RoomCheckpoint {
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    label: row.label,
    description: row.description,
    at_seq: row.at_seq,
    events_merkle_root: row.events_merkle_root,
    tasks_count: row.tasks_count,
    memory_count: row.memory_count,
    artifacts_count: row.artifacts_count,
    created_by: row.created_by,
    created_at: row.created_at,
  };
}

function serializeBranch(row: RoomBranchRow): V10RoomBranch {
  return {
    id: row.id,
    org_id: row.org_id,
    parent_room_id: row.parent_room_id,
    branch_room_id: row.branch_room_id,
    checkpoint_id: row.checkpoint_id,
    forked_at_seq: row.forked_at_seq,
    name: row.name,
    branch_mode: row.branch_mode,
    status: row.status,
    shadow_outbound_log: safeParseArray<RecordedShadowOutboundEntry>(row.shadow_outbound_log_json),
    merge_receipt_sha256: row.merge_receipt_sha256,
    merged_by: row.merged_by,
    merged_at: row.merged_at,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Deterministic RFC 9162 Section 2.1 leaf hash `SHA-256(0x00 || UTF8(payload))`. */
async function computeRfc9162LeafHex(payload: string): Promise<string> {
  const encoded = new TextEncoder().encode(payload);
  const buf = new Uint8Array(1 + encoded.byteLength);
  buf[0] = 0x00;
  buf.set(encoded, 1);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  let hex = "";
  for (const byte of digest) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/** Computes a deterministic content SHA-256 digest for a `w3_rich_artifacts` row. */
export async function computeRichArtifactContentSha256(artifact: {
  content_json: string;
  sha256?: string | null;
}): Promise<string> {
  if (typeof artifact.sha256 === "string" && HEX64_RE.test(artifact.sha256.trim())) {
    return artifact.sha256.trim().toLowerCase();
  }
  return sha256Hex(artifact.content_json);
}

/** Derives a deterministic, schema-valid Copy-on-Write ID for a cloned entity inside a branch room. */
async function deriveCowEntityId(
  prefix: "doc" | "art" | "task" | "kgn" | "rmem",
  branchRoomId: string,
  sourceId: string,
): Promise<string> {
  const digest = await sha256Hex(`v10:cow:${prefix}:${branchRoomId}:${sourceId}`);
  return `${prefix}_${digest.slice(0, 32)}`;
}

/** Derives a deterministic merged entity ID when promoting newly created branch rows into parent. */
async function deriveMergedEntityId(
  prefix: "doc" | "art" | "task" | "kgn",
  branchRoomId: string,
  branchEntityId: string,
): Promise<string> {
  const digest = await sha256Hex(`v10:merge:${prefix}:${branchRoomId}:${branchEntityId}`);
  return `${prefix}_${digest.slice(0, 32)}`;
}

/**
 * Returns true when `roomId` is an active speculative CoW branch room in `orgId`,
 * or is nested beneath an active speculative ancestor branch room.
 */
export async function isSpeculativeBranchRoom(
  db: DbReader,
  orgId: string,
  roomId: string,
): Promise<boolean> {
  if (!isId(orgId, "org") || !isId(roomId, "room")) {
    return false;
  }
  const row = await db
    .prepare(
      `WITH RECURSIVE branch_chain(room_id, parent_room_id, branch_mode, status, depth) AS (
         SELECT b.branch_room_id, b.parent_room_id, b.branch_mode, b.status, 0 AS depth
         FROM v10_room_branches b
         WHERE b.org_id = ? AND b.branch_room_id = ?
         UNION ALL
         SELECT b.branch_room_id, b.parent_room_id, b.branch_mode, b.status, c.depth + 1
         FROM v10_room_branches b
         JOIN branch_chain c ON b.branch_room_id = c.parent_room_id
         WHERE b.org_id = ? AND c.depth < ${MAX_BRANCH_NESTING_DEPTH}
       )
       SELECT 1 AS ok
       FROM branch_chain
       WHERE branch_mode = 'speculative' AND status = 'active'
       LIMIT 1`,
    )
    .bind(orgId, roomId, orgId)
    .first<{ ok: number }>();
  return row?.ok === 1;
}

/**
 * Safely shadow-captures outbound connector side effects for active speculative branch rooms
 * instead of mutating external SaaS targets.
 */
export async function recordSpeculativeShadowOutbound(
  db: DbReader,
  orgId: string,
  roomId: string,
  entry: SpeculativeShadowOutboundEntry,
): Promise<{
  recorded: boolean;
  branch_id: string | null;
  count: number;
  entry: RecordedShadowOutboundEntry | null;
}> {
  if (!isId(orgId, "org") || !isId(roomId, "room")) {
    return { recorded: false, branch_id: null, count: 0, entry: null };
  }
  const branch = await db
    .prepare(
      `WITH RECURSIVE branch_chain(id, parent_room_id, branch_mode, status, shadow_outbound_log_json, depth) AS (
         SELECT b.id, b.parent_room_id, b.branch_mode, b.status, b.shadow_outbound_log_json, 0 AS depth
         FROM v10_room_branches b
         WHERE b.org_id = ? AND b.branch_room_id = ?
         UNION ALL
         SELECT b.id, b.parent_room_id, b.branch_mode, b.status, b.shadow_outbound_log_json, c.depth + 1
         FROM v10_room_branches b
         JOIN branch_chain c ON b.branch_room_id = c.parent_room_id
         WHERE b.org_id = ? AND c.depth < ${MAX_BRANCH_NESTING_DEPTH}
       )
       SELECT id, shadow_outbound_log_json
       FROM branch_chain
       WHERE branch_mode = 'speculative' AND status = 'active'
       ORDER BY depth ASC
       LIMIT 1`,
    )
    .bind(orgId, roomId, orgId)
    .first<{ id: string; shadow_outbound_log_json: string }>();

  if (!branch) {
    return { recorded: false, branch_id: null, count: 0, entry: null };
  }

  const nowIso = new Date().toISOString();
  const existing = safeParseArray<RecordedShadowOutboundEntry>(branch.shadow_outbound_log_json);
  const recordedEntry: RecordedShadowOutboundEntry = {
    id: `shd_${randomHex(12)}`,
    captured_at:
      typeof entry.timestamp === "string" && entry.timestamp.trim().length > 0
        ? entry.timestamp.trim()
        : nowIso,
    connector: redactSecrets(String(entry.connector || "unknown").slice(0, 80)),
    action: redactSecrets(String(entry.action || "invoke").slice(0, 120)),
    target:
      typeof entry.target === "string" && entry.target.trim().length > 0
        ? redactSecrets(entry.target.trim().slice(0, 240))
        : null,
    actor_id:
      typeof entry.actor_id === "string" && entry.actor_id.trim().length > 0
        ? entry.actor_id.trim().slice(0, 128)
        : null,
    payload:
      entry.payload && typeof entry.payload === "object" && !Array.isArray(entry.payload)
        ? (redactUnknownValue(entry.payload) as Record<string, unknown>)
        : {},
  };

  const nextLog = [...existing, recordedEntry].slice(-MAX_SHADOW_OUTBOUND_ENTRIES);

  await db
    .prepare(
      `UPDATE v10_room_branches
       SET shadow_outbound_log_json = ?, updated_at = ?
       WHERE id = ? AND org_id = ?`,
    )
    .bind(JSON.stringify(nextLog), nowIso, branch.id, orgId)
    .run();

  return {
    recorded: true,
    branch_id: branch.id,
    count: nextLog.length,
    entry: recordedEntry,
  };
}

async function canHumanMergeBranch(env: Env, actor: RoomActor): Promise<boolean> {
  if (actor.actorType !== "human") {
    return false;
  }
  if (actor.role === "owner" || actor.role === "approver") {
    return true;
  }
  const w7 = await resolveW7HumanRole(env, actor.orgId, actor.actorId);
  return w7.active && (w7.role === "owner" || w7.role === "admin");
}

async function computeFourPlaneBranchDiff(
  db: D1Database,
  orgId: string,
  branch: RoomBranchRow,
  checkpoint: CheckpointRow,
): Promise<ComputedBranchDiff> {
  const baseDocs = safeParseArray<CrdtSnapshotEntry>(checkpoint.crdt_snapshot_json);
  const baseArtifacts = safeParseArray<ArtifactSnapshotEntry>(checkpoint.artifacts_snapshot_json);
  const baseTasks = safeParseArray<TaskSnapshotRow>(checkpoint.tasks_snapshot_json);
  const baseMemory = safeParseArray<MemorySnapshotEntry>(checkpoint.memory_snapshot_json);
  const baseKgNodes = baseMemory.filter(
    (item): item is KgNodeSnapshotItem => item.source === "kg_node",
  );

  const [
    branchDocsRes,
    branchArtsRes,
    parentArtsRes,
    branchTasksRes,
    parentBestEvalRow,
    branchBestEvalRow,
    branchKgNodesRes,
    branchOpenConflictsRow,
    parentKgNodesRes,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT id, title, yjs_state_b64, yjs_sv_b64, plain_text, version,
                r2_snapshot_key, yjs_byte_length, yjs_sha256,
                updated_by_type, updated_by_id, created_at, updated_at
         FROM w3_collab_documents
         WHERE org_id = ? AND room_id = ?
         ORDER BY id ASC LIMIT 200`,
      )
      .bind(orgId, branch.branch_room_id)
      .all<CrdtDocRow>(),
    db
      .prepare(
        `SELECT id, kind, title, doc_id, content_json, r2_key, mime_type, byte_size, sha256,
                linked_pr_url, review_status, current_version, created_by_type, created_by_id,
                created_at, updated_at
         FROM w3_rich_artifacts
         WHERE org_id = ? AND room_id = ?
         ORDER BY id ASC LIMIT 200`,
      )
      .bind(orgId, branch.branch_room_id)
      .all<RichArtifactRow>(),
    db
      .prepare(
        `SELECT id, kind, title, doc_id, content_json, r2_key, mime_type, byte_size, sha256,
                linked_pr_url, review_status, current_version, created_by_type, created_by_id,
                created_at, updated_at
         FROM w3_rich_artifacts
         WHERE org_id = ? AND room_id = ?
         ORDER BY id ASC LIMIT 200`,
      )
      .bind(orgId, branch.parent_room_id)
      .all<RichArtifactRow>(),
    db
      .prepare(
        `SELECT id, title, objective, state, creator_type, creator_id, assignee_id,
                handoff_count, human_review_required, pause_reason, version,
                completion_policy, correlation_id, created_at, updated_at
         FROM tasks
         WHERE org_id = ? AND room_id = ?
         ORDER BY id ASC LIMIT 500`,
      )
      .bind(orgId, branch.branch_room_id)
      .all<TaskSnapshotRow>(),
    db
      .prepare(
        `SELECT MAX(score) AS best_score
         FROM v9_rubric_eval_runs
         WHERE org_id = ? AND room_id = ?`,
      )
      .bind(orgId, branch.parent_room_id)
      .first<{ best_score: number | null }>(),
    db
      .prepare(
        `SELECT MAX(score) AS best_score
         FROM v9_rubric_eval_runs
         WHERE org_id = ? AND room_id = ?`,
      )
      .bind(orgId, branch.branch_room_id)
      .first<{ best_score: number | null }>(),
    db
      .prepare(
        `SELECT id, department_id, room_id, scope_level, kind, key_slug, title, content,
                attributes_json, data_classification, agency_client_id, status, valid_from,
                created_by_type, created_by_id, created_at
         FROM v10_kg_nodes
         WHERE org_id = ? AND room_id = ? AND scope_level = 'room' AND status = 'active'
         ORDER BY id ASC LIMIT 500`,
      )
      .bind(orgId, branch.branch_room_id)
      .all<BranchKgNodeRow>(),
    db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM v10_kg_conflicts
         WHERE org_id = ? AND room_id = ? AND status = 'open'`,
      )
      .bind(orgId, branch.branch_room_id)
      .first<{ cnt: number }>(),
    db
      .prepare(
        `SELECT kind, key_slug, content
         FROM v10_kg_nodes
         WHERE org_id = ? AND room_id = ? AND scope_level = 'room' AND status = 'active'
         LIMIT 500`,
      )
      .bind(orgId, branch.parent_room_id)
      .all<{ kind: string; key_slug: string; content: string }>(),
  ]);

  const branchDocs = branchDocsRes.results ?? [];
  const branchDocsById = new Map(branchDocs.map((d) => [d.id, d]));
  const clonedDocIdToBaseId = new Map<string, string>();
  const baseIdToClonedDocId = new Map<string, string>();
  const crdtDiff: V10BranchCrdtDiffEntry[] = [];

  for (const baseDoc of baseDocs) {
    const clonedDocId = await deriveCowEntityId("doc", branch.branch_room_id, baseDoc.id);
    clonedDocIdToBaseId.set(clonedDocId, baseDoc.id);
    baseIdToClonedDocId.set(baseDoc.id, clonedDocId);
    const branchDoc = branchDocsById.get(clonedDocId);
    if (!branchDoc) {
      crdtDiff.push({
        doc_id: baseDoc.id,
        branch_doc_id: null,
        title: baseDoc.title,
        changed: true,
        delta_chars: -baseDoc.plain_text.length,
      });
    } else {
      const deltaChars = branchDoc.plain_text.length - baseDoc.plain_text.length;
      const changed =
        branchDoc.version !== baseDoc.version ||
        branchDoc.plain_text !== baseDoc.plain_text ||
        branchDoc.title !== baseDoc.title ||
        (branchDoc.yjs_sha256 ?? null) !== (baseDoc.yjs_sha256 ?? null);
      crdtDiff.push({
        doc_id: baseDoc.id,
        branch_doc_id: branchDoc.id,
        title: branchDoc.title,
        changed,
        delta_chars: deltaChars,
      });
    }
  }
  for (const branchDoc of branchDocs) {
    if (!clonedDocIdToBaseId.has(branchDoc.id)) {
      crdtDiff.push({
        doc_id: branchDoc.id,
        branch_doc_id: branchDoc.id,
        title: branchDoc.title,
        changed: true,
        delta_chars: branchDoc.plain_text.length,
      });
    }
  }

  const branchArts = branchArtsRes.results ?? [];
  const parentArts = parentArtsRes.results ?? [];
  const branchArtifactsById = new Map(branchArts.map((a) => [a.id, a]));
  const parentArtifactsById = new Map(parentArts.map((a) => [a.id, a]));
  const clonedArtIdToBaseId = new Map<string, string>();
  const baseIdToClonedArtId = new Map<string, string>();
  const artifactDiff: V10BranchArtifactDiffEntry[] = [];

  for (const baseArt of baseArtifacts) {
    const clonedArtId = await deriveCowEntityId("art", branch.branch_room_id, baseArt.id);
    clonedArtIdToBaseId.set(clonedArtId, baseArt.id);
    baseIdToClonedArtId.set(baseArt.id, clonedArtId);
    const branchArt = branchArtifactsById.get(clonedArtId);
    const parentArt = parentArtifactsById.get(baseArt.id);

    const branchSha = branchArt ? await computeRichArtifactContentSha256(branchArt) : null;
    const parentSha = parentArt ? await computeRichArtifactContentSha256(parentArt) : null;

    const branchMutated =
      !branchArt ||
      branchArt.current_version > baseArt.current_version ||
      branchSha !== baseArt.content_sha256 ||
      branchArt.title !== baseArt.title;
    const parentMutated =
      !parentArt ||
      parentArt.current_version > baseArt.current_version ||
      parentSha !== baseArt.content_sha256 ||
      parentArt.title !== baseArt.title;
    const conflict = Boolean(parentMutated && branchMutated);

    artifactDiff.push({
      artifact_id: baseArt.id,
      branch_artifact_id: branchArt?.id ?? null,
      title: branchArt?.title ?? baseArt.title,
      base_version: baseArt.current_version,
      branch_version: branchArt?.current_version ?? 0,
      parent_version: parentArt?.current_version ?? 0,
      changed: branchMutated,
      conflict,
    });
  }
  for (const branchArt of branchArts) {
    if (!clonedArtIdToBaseId.has(branchArt.id)) {
      artifactDiff.push({
        artifact_id: branchArt.id,
        branch_artifact_id: branchArt.id,
        title: branchArt.title,
        base_version: 0,
        branch_version: branchArt.current_version,
        parent_version: 0,
        changed: true,
        conflict: false,
      });
    }
  }

  const branchTasks = branchTasksRes.results ?? [];
  const clonedTaskIdToBaseId = new Map<string, string>();
  for (const baseTask of baseTasks) {
    if (!TERMINAL_TASK_STATES.has(baseTask.state)) {
      const clonedTaskId = await deriveCowEntityId("task", branch.branch_room_id, baseTask.id);
      clonedTaskIdToBaseId.set(clonedTaskId, baseTask.id);
    }
  }
  let addedTasks = 0;
  let completedTasks = 0;
  for (const task of branchTasks) {
    if (!clonedTaskIdToBaseId.has(task.id)) {
      addedTasks += 1;
    }
    if (task.state === "COMPLETED") {
      completedTasks += 1;
    }
  }

  const branchKgNodes = branchKgNodesRes.results ?? [];
  const clonedKgNodeIds = new Set<string>();
  for (const baseNode of baseKgNodes) {
    const clonedNodeId = await deriveCowEntityId("kgn", branch.branch_room_id, baseNode.id);
    clonedKgNodeIds.add(clonedNodeId);
  }
  const addedBranchNodes = branchKgNodes.filter((n) => !clonedKgNodeIds.has(n.id));
  const parentKgByKey = new Map<string, string>();
  for (const pNode of parentKgNodesRes.results ?? []) {
    parentKgByKey.set(`${pNode.kind}:${pNode.key_slug}`, pNode.content.trim().toLowerCase());
  }
  let crossRoomKeyConflicts = 0;
  for (const bNode of addedBranchNodes) {
    const parentContent = parentKgByKey.get(`${bNode.kind}:${bNode.key_slug}`);
    if (parentContent !== undefined && parentContent !== bNode.content.trim().toLowerCase()) {
      crossRoomKeyConflicts += 1;
    }
  }
  const openConflictsCount = (branchOpenConflictsRow?.cnt ?? 0) + crossRoomKeyConflicts;

  return {
    planes: {
      crdt_docs: crdtDiff,
      artifacts: artifactDiff,
      tasks_and_evals: {
        parent_best_eval_score:
          typeof parentBestEvalRow?.best_score === "number" ? parentBestEvalRow.best_score : null,
        branch_best_eval_score:
          typeof branchBestEvalRow?.best_score === "number" ? branchBestEvalRow.best_score : null,
        added_tasks: addedTasks,
        completed_tasks: completedTasks,
      },
      memory_and_kg: {
        added_nodes: addedBranchNodes.length,
        conflicts: openConflictsCount,
      },
    },
    baseDocs,
    branchDocsById,
    clonedDocIdToBaseId,
    baseIdToClonedDocId,
    baseArtifacts,
    branchArtifactsById,
    parentArtifactsById,
    clonedArtIdToBaseId,
    baseIdToClonedArtId,
    baseTasks,
    branchTasks,
    clonedTaskIdToBaseId,
    branchKgNodes,
    clonedKgNodeIds,
  };
}

/** Registers V10 Room Time-Travel Checkpoints and CoW Speculative Branch Room routes. */
export function registerV10TimeTravelBranchingRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("V10_TIME_TRAVEL_BRANCHING_ENABLED");

  app.get("/orgs/:orgId/rooms/:roomId/checkpoints", flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const [checkpointsRes, branchesRes] = await Promise.all([
      c.env.DB.prepare(
        `SELECT id, org_id, room_id, label, description, at_seq, events_merkle_root,
                tasks_snapshot_json, memory_snapshot_json, crdt_snapshot_json,
                artifacts_snapshot_json, worktrees_snapshot_json,
                tasks_count, memory_count, artifacts_count, created_by, created_at
         FROM v10_room_checkpoints
         WHERE org_id = ? AND room_id = ?
         ORDER BY at_seq DESC, created_at DESC
         LIMIT 100`,
      )
        .bind(actor.orgId, actor.roomId)
        .all<CheckpointRow>(),
      c.env.DB.prepare(
        `SELECT id, org_id, parent_room_id, branch_room_id, checkpoint_id, forked_at_seq,
                name, branch_mode, status, shadow_outbound_log_json, merge_receipt_sha256,
                merged_by, merged_at, created_by, created_at, updated_at
         FROM v10_room_branches
         WHERE org_id = ? AND parent_room_id = ?
         ORDER BY created_at DESC
         LIMIT 100`,
      )
        .bind(actor.orgId, actor.roomId)
        .all<RoomBranchRow>(),
    ]);

    return c.json({
      checkpoints: (checkpointsRes.results ?? []).map(serializeCheckpoint),
      branches: (branchesRes.results ?? []).map(serializeBranch),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/checkpoints", flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return jsonErr(c, 400, "INVALID_INPUT", "JSON object body is required.");
    }
    const label = typeof body.label === "string" ? body.label.trim() : "";
    if (!label || label.length > MAX_LABEL_CHARS) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `label must be between 1 and ${MAX_LABEL_CHARS} characters.`,
      );
    }
    const description = typeof body.description === "string" ? body.description.trim() : "";
    if (description.length > MAX_DESC_CHARS) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `description must be at most ${MAX_DESC_CHARS} characters.`,
      );
    }
    if (redactSecrets(label) !== label || redactSecrets(description) !== description) {
      return jsonErr(
        c,
        400,
        "SECRET_DETECTED",
        "Checkpoint label/description must not contain secrets.",
      );
    }

    let headSeq = 0;
    try {
      const snap = await c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`).snapshot({
        orgId: actor.orgId,
        roomId: actor.roomId,
        actorType: actor.actorType,
        actorId: actor.actorId,
      });
      if (snap.decision === "ALLOW" && Number.isSafeInteger(snap.headSeq) && snap.headSeq >= 0) {
        headSeq = snap.headSeq;
      }
    } catch {
      headSeq = 0;
    }

    const [tasksRes, roomMemRes, kgNodesRes, docsRes, artsRes, worktreesRes] = await Promise.all([
      c.env.DB.prepare(
        `SELECT id, title, objective, state, creator_type, creator_id, assignee_id,
                handoff_count, human_review_required, pause_reason, version,
                completion_policy, correlation_id, created_at, updated_at
         FROM tasks
         WHERE org_id = ? AND room_id = ?
         ORDER BY id ASC LIMIT 500`,
      )
        .bind(actor.orgId, actor.roomId)
        .all<TaskSnapshotRow>(),
      c.env.DB.prepare(
        `SELECT id, kind, body, source_event_from, source_event_to, created_by, created_at
         FROM room_memory
         WHERE org_id = ? AND room_id = ? AND superseded_by IS NULL
         ORDER BY id ASC LIMIT 500`,
      )
        .bind(actor.orgId, actor.roomId)
        .all<{
          id: string;
          kind: "summary" | "decision" | "fact";
          body: string;
          source_event_from: number | null;
          source_event_to: number | null;
          created_by: string;
          created_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT id, department_id, room_id, scope_level, kind, key_slug, title, content,
                attributes_json, data_classification, agency_client_id, status, valid_from,
                created_by_type, created_by_id, created_at
         FROM v10_kg_nodes
         WHERE org_id = ? AND room_id = ? AND scope_level = 'room' AND status = 'active'
         ORDER BY id ASC LIMIT 500`,
      )
        .bind(actor.orgId, actor.roomId)
        .all<BranchKgNodeRow>(),
      c.env.DB.prepare(
        `SELECT id, title, yjs_state_b64, yjs_sv_b64, plain_text, version,
                r2_snapshot_key, yjs_byte_length, yjs_sha256,
                updated_by_type, updated_by_id, created_at, updated_at
         FROM w3_collab_documents
         WHERE org_id = ? AND room_id = ?
         ORDER BY id ASC LIMIT 200`,
      )
        .bind(actor.orgId, actor.roomId)
        .all<CrdtDocRow>(),
      c.env.DB.prepare(
        `SELECT id, kind, title, doc_id, content_json, r2_key, mime_type, byte_size, sha256,
                linked_pr_url, review_status, current_version, created_by_type, created_by_id,
                created_at, updated_at
         FROM w3_rich_artifacts
         WHERE org_id = ? AND room_id = ?
         ORDER BY id ASC LIMIT 200`,
      )
        .bind(actor.orgId, actor.roomId)
        .all<RichArtifactRow>(),
      c.env.DB.prepare(
        `SELECT id, task_id, artifact_id, employee_id, repo_slug, branch_name, base_sha,
                status, exit_code, verified_receipt_sha256, created_at
         FROM v9_cloud_worktrees
         WHERE org_id = ? AND room_id = ?
         ORDER BY id ASC LIMIT 200`,
      )
        .bind(actor.orgId, actor.roomId)
        .all<WorktreeReceiptRow>(),
    ]);

    const tasks = tasksRes.results ?? [];
    const memoryEntries: MemorySnapshotEntry[] = [
      ...(roomMemRes.results ?? []).map((m): RoomMemorySnapshotItem => ({
        source: "room_memory",
        ...m,
      })),
      ...(kgNodesRes.results ?? []).map((n): KgNodeSnapshotItem => ({
        source: "kg_node",
        ...n,
      })),
    ];

    const crdtEntries: CrdtSnapshotEntry[] = await Promise.all(
      (docsRes.results ?? []).map(async (doc) => ({
        id: doc.id,
        title: doc.title,
        version: doc.version,
        r2_key: doc.r2_snapshot_key ?? null,
        r2_snapshot_key: doc.r2_snapshot_key ?? null,
        yjs_state_b64: doc.yjs_state_b64,
        yjs_sv_b64: doc.yjs_sv_b64,
        yjs_byte_length: doc.yjs_byte_length ?? 0,
        yjs_sha256: doc.yjs_sha256 ?? null,
        plain_text: doc.plain_text,
        plain_text_sha256: await sha256Hex(doc.plain_text),
        updated_by_type: doc.updated_by_type,
        updated_by_id: doc.updated_by_id,
        created_at: doc.created_at,
        updated_at: doc.updated_at,
      })),
    );

    const artifactEntries: ArtifactSnapshotEntry[] = await Promise.all(
      (artsRes.results ?? []).map(async (art) => ({
        ...art,
        content_sha256: await computeRichArtifactContentSha256(art),
      })),
    );

    const worktreeEntries = worktreesRes.results ?? [];

    const leafPayloads: string[] = [
      canonicalizeJcs({
        plane: "room_meta",
        org_id: actor.orgId,
        room_id: actor.roomId,
        at_seq: headSeq,
        tasks_count: tasks.length,
        memory_count: memoryEntries.length,
        crdt_count: crdtEntries.length,
        artifacts_count: artifactEntries.length,
        worktrees_count: worktreeEntries.length,
      }),
      ...tasks.map((t) =>
        canonicalizeJcs({
          plane: "task",
          id: t.id,
          state: t.state,
          version: t.version,
          title: t.title,
          updated_at: t.updated_at,
        }),
      ),
      ...memoryEntries.map((m) =>
        canonicalizeJcs({
          plane: "memory",
          source: m.source,
          id: m.id,
          digest_text: m.source === "room_memory" ? m.body : `${m.kind}:${m.key_slug}:${m.content}`,
        }),
      ),
      ...crdtEntries.map((d) =>
        canonicalizeJcs({
          plane: "crdt_doc",
          id: d.id,
          version: d.version,
          r2_snapshot_key: d.r2_snapshot_key,
          yjs_sha256: d.yjs_sha256,
          plain_text_sha256: d.plain_text_sha256,
        }),
      ),
      ...artifactEntries.map((a) =>
        canonicalizeJcs({
          plane: "artifact",
          id: a.id,
          version: a.current_version,
          kind: a.kind,
          title: a.title,
          content_sha256: a.content_sha256,
          r2_key: a.r2_key,
        }),
      ),
      ...worktreeEntries.map((w) =>
        canonicalizeJcs({
          plane: "worktree",
          id: w.id,
          status: w.status,
          verified_receipt_sha256: w.verified_receipt_sha256,
        }),
      ),
    ];

    const leafHashes = await Promise.all(leafPayloads.map((p) => computeRfc9162LeafHex(p)));
    const eventsMerkleRoot = await computeMerkleTreeHeadHex(leafHashes);

    const checkpointId = `chk_${randomHex(16)}`;
    const nowIso = new Date().toISOString();

    const statements: D1PreparedStatement[] = [];
    for (const art of artifactEntries) {
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO v10_rich_artifact_versions (
             id, org_id, room_id, artifact_id, version, title, kind, content_json,
             r2_key, content_sha256, created_by, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(org_id, artifact_id, version) DO NOTHING`,
        ).bind(
          `arv_${randomHex(16)}`,
          actor.orgId,
          actor.roomId,
          art.id,
          art.current_version,
          art.title,
          art.kind,
          art.content_json,
          art.r2_key,
          art.content_sha256,
          actor.actorId,
          nowIso,
        ),
      );
    }

    statements.push(
      c.env.DB.prepare(
        `INSERT INTO v10_room_checkpoints (
           id, org_id, room_id, label, description, at_seq, events_merkle_root,
           tasks_snapshot_json, memory_snapshot_json, crdt_snapshot_json,
           artifacts_snapshot_json, worktrees_snapshot_json,
           tasks_count, memory_count, artifacts_count, created_by, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        checkpointId,
        actor.orgId,
        actor.roomId,
        label,
        description,
        headSeq,
        eventsMerkleRoot,
        JSON.stringify(tasks),
        JSON.stringify(memoryEntries),
        JSON.stringify(crdtEntries),
        JSON.stringify(artifactEntries),
        JSON.stringify(worktreeEntries),
        tasks.length,
        memoryEntries.length,
        artifactEntries.length,
        actor.actorId,
        nowIso,
      ),
    );

    await c.env.DB.batch(statements);
    await recordRoomActivity(c.env.DB, actor, "checkpoint.created", checkpointId);

    const checkpoint: V10RoomCheckpoint = {
      id: checkpointId,
      org_id: actor.orgId,
      room_id: actor.roomId,
      label,
      description,
      at_seq: headSeq,
      events_merkle_root: eventsMerkleRoot,
      tasks_count: tasks.length,
      memory_count: memoryEntries.length,
      artifacts_count: artifactEntries.length,
      created_by: actor.actorId,
      created_at: nowIso,
    };

    return c.json({ checkpoint }, 201);
  });

  app.post("/orgs/:orgId/rooms/:roomId/checkpoints/:checkpointId/branch", flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const checkpointId = c.req.param("checkpointId");
    if (!CHECKPOINT_ID_RE.test(checkpointId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Checkpoint was not found.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return jsonErr(c, 400, "INVALID_INPUT", "JSON object body is required.");
    }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > MAX_BRANCH_NAME_CHARS) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `name must be between 1 and ${MAX_BRANCH_NAME_CHARS} characters.`,
      );
    }
    if (redactSecrets(name) !== name) {
      return jsonErr(c, 400, "SECRET_DETECTED", "Branch name must not contain secrets.");
    }
    const branchModeRaw =
      body.branch_mode === undefined ? "speculative" : String(body.branch_mode).trim();
    if (!VALID_BRANCH_MODES.has(branchModeRaw as V10BranchMode)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "branch_mode must be either 'speculative' or 'parallel'.",
      );
    }
    const branchMode = branchModeRaw as V10BranchMode;

    if (
      branchMode === "parallel" &&
      (await isSpeculativeBranchRoom(c.env.DB, actor.orgId, actor.roomId))
    ) {
      return jsonErr(
        c,
        403,
        "SPECULATIVE_SANDBOX_ESCAPE_DENIED",
        "Cannot create a 'parallel' branch from an active speculative branch room; only 'speculative' nested branches are permitted.",
      );
    }

    const [checkpoint, parentRoom, parentMembersRes, parentRolesRes, depthRow] = await Promise.all([
      c.env.DB.prepare(
        `SELECT id, org_id, room_id, label, description, at_seq, events_merkle_root,
                tasks_snapshot_json, memory_snapshot_json, crdt_snapshot_json,
                artifacts_snapshot_json, worktrees_snapshot_json,
                tasks_count, memory_count, artifacts_count, created_by, created_at
         FROM v10_room_checkpoints
         WHERE org_id = ? AND room_id = ? AND id = ?
         LIMIT 1`,
      )
        .bind(actor.orgId, actor.roomId, checkpointId)
        .first<CheckpointRow>(),
      c.env.DB.prepare(
        `SELECT id, name, department_id FROM rooms WHERE org_id = ? AND id = ? AND status = 'active' LIMIT 1`,
      )
        .bind(actor.orgId, actor.roomId)
        .first<{ id: string; name: string; department_id: string | null }>(),
      c.env.DB.prepare(
        `SELECT employee_id FROM room_memberships WHERE org_id = ? AND room_id = ? AND status = 'active' LIMIT 200`,
      )
        .bind(actor.orgId, actor.roomId)
        .all<{ employee_id: string }>(),
      c.env.DB.prepare(
        `SELECT actor_type, actor_id, role FROM room_roles WHERE org_id = ? AND room_id = ? LIMIT 200`,
      )
        .bind(actor.orgId, actor.roomId)
        .all<{ actor_type: "human" | "employee"; actor_id: string; role: string }>(),
      c.env.DB.prepare(
        `WITH RECURSIVE branch_chain(parent_room_id, depth) AS (
           SELECT b.parent_room_id, 1 AS depth
           FROM v10_room_branches b
           WHERE b.org_id = ? AND b.branch_room_id = ?
           UNION ALL
           SELECT b.parent_room_id, c.depth + 1
           FROM v10_room_branches b
           JOIN branch_chain c ON b.branch_room_id = c.parent_room_id
           WHERE b.org_id = ? AND c.depth < ${MAX_BRANCH_NESTING_DEPTH}
         )
         SELECT MAX(depth) AS max_depth FROM branch_chain`,
      )
        .bind(actor.orgId, actor.roomId, actor.orgId)
        .first<{ max_depth: number | null }>(),
    ]);

    if (!checkpoint || !parentRoom) {
      return jsonErr(c, 404, "NOT_FOUND", "Checkpoint was not found.");
    }
    if ((depthRow?.max_depth ?? 0) >= MAX_BRANCH_NESTING_DEPTH) {
      return jsonErr(
        c,
        400,
        "MAX_BRANCH_DEPTH_EXCEEDED",
        `Maximum nested branch depth (${MAX_BRANCH_NESTING_DEPTH}) has been reached.`,
      );
    }

    const branchRoomId = createId("room");
    const branchId = `rbr_${randomHex(16)}`;
    const nowIso = new Date().toISOString();

    const baseDocs = safeParseArray<CrdtSnapshotEntry>(checkpoint.crdt_snapshot_json);
    const baseArtifacts = safeParseArray<ArtifactSnapshotEntry>(checkpoint.artifacts_snapshot_json);
    const baseTasks = safeParseArray<TaskSnapshotRow>(checkpoint.tasks_snapshot_json);
    const baseMemory = safeParseArray<MemorySnapshotEntry>(checkpoint.memory_snapshot_json);

    const statements: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `INSERT INTO rooms (id, org_id, name, department_id, status, created_at)
         VALUES (?, ?, ?, ?, 'active', ?)`,
      ).bind(branchRoomId, actor.orgId, name, parentRoom.department_id, nowIso),
    ];

    const memberEmployeeIds = new Set<string>(
      (parentMembersRes.results ?? []).map((m) => m.employee_id),
    );
    if (actor.actorType === "employee") {
      memberEmployeeIds.add(actor.actorId);
    }
    for (const employeeId of memberEmployeeIds) {
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO room_memberships (id, org_id, room_id, employee_id, status, joined_at, left_at)
           VALUES (?, ?, ?, ?, 'active', ?, NULL)`,
        ).bind(createId("rmem"), actor.orgId, branchRoomId, employeeId, nowIso),
      );
    }

    const roleSeen = new Set<string>();
    for (const roleRow of parentRolesRes.results ?? []) {
      const key = `${roleRow.actor_type}:${roleRow.actor_id}`;
      roleSeen.add(key);
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(org_id, room_id, actor_type, actor_id) DO NOTHING`,
        ).bind(actor.orgId, branchRoomId, roleRow.actor_type, roleRow.actor_id, roleRow.role),
      );
    }
    if (actor.actorType === "human" && !roleSeen.has(`human:${actor.actorId}`)) {
      const branchHumanRole =
        actor.role === "owner" || actor.role === "approver" ? "approver" : "member";
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
           VALUES (?, ?, 'human', ?, ?)
           ON CONFLICT(org_id, room_id, actor_type, actor_id) DO NOTHING`,
        ).bind(actor.orgId, branchRoomId, actor.actorId, branchHumanRole),
      );
    }

    const docIdMap = new Map<string, string>();
    for (const doc of baseDocs) {
      const clonedDocId = await deriveCowEntityId("doc", branchRoomId, doc.id);
      docIdMap.set(doc.id, clonedDocId);
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO w3_collab_documents (
             id, org_id, room_id, title, yjs_state_b64, yjs_sv_b64, plain_text,
             version, r2_snapshot_key, yjs_byte_length, yjs_sha256,
             updated_by_type, updated_by_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          clonedDocId,
          actor.orgId,
          branchRoomId,
          doc.title,
          doc.yjs_state_b64,
          doc.yjs_sv_b64,
          doc.plain_text,
          doc.version,
          doc.r2_snapshot_key ?? doc.r2_key ?? null,
          doc.yjs_byte_length ?? 0,
          doc.yjs_sha256 ?? null,
          doc.updated_by_type,
          doc.updated_by_id,
          nowIso,
          nowIso,
        ),
      );
    }

    for (const art of baseArtifacts) {
      const clonedArtId = await deriveCowEntityId("art", branchRoomId, art.id);
      const mappedDocId = art.doc_id ? (docIdMap.get(art.doc_id) ?? null) : null;
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO w3_rich_artifacts (
             id, org_id, room_id, kind, title, doc_id, content_json,
             r2_key, mime_type, byte_size, sha256, linked_pr_url,
             review_status, current_version, created_by_type, created_by_id,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          clonedArtId,
          actor.orgId,
          branchRoomId,
          art.kind,
          art.title,
          mappedDocId,
          art.content_json,
          art.r2_key,
          art.mime_type,
          art.byte_size,
          art.sha256,
          art.linked_pr_url,
          art.review_status,
          art.current_version,
          art.created_by_type,
          art.created_by_id,
          nowIso,
          nowIso,
        ),
        c.env.DB.prepare(
          `INSERT INTO v10_rich_artifact_versions (
             id, org_id, room_id, artifact_id, version, title, kind, content_json,
             r2_key, content_sha256, created_by, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(org_id, artifact_id, version) DO NOTHING`,
        ).bind(
          `arv_${randomHex(16)}`,
          actor.orgId,
          branchRoomId,
          clonedArtId,
          art.current_version,
          art.title,
          art.kind,
          art.content_json,
          art.r2_key,
          art.content_sha256,
          actor.actorId,
          nowIso,
        ),
      );
    }

    for (const task of baseTasks) {
      if (TERMINAL_TASK_STATES.has(task.state)) {
        continue;
      }
      const clonedTaskId = await deriveCowEntityId("task", branchRoomId, task.id);
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO tasks (
             id, org_id, title, objective, state, creator_type, creator_id, assignee_id,
             room_id, handoff_count, human_review_required, pause_reason, version,
             created_at, updated_at, completion_policy, correlation_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          clonedTaskId,
          actor.orgId,
          task.title,
          task.objective,
          task.state,
          task.creator_type,
          task.creator_id,
          task.assignee_id,
          branchRoomId,
          task.handoff_count,
          task.human_review_required,
          task.pause_reason,
          task.version,
          nowIso,
          nowIso,
          task.completion_policy || "NONE",
          createId("corr"),
        ),
      );
    }

    for (const entry of baseMemory) {
      if (entry.source === "kg_node") {
        const clonedNodeId = await deriveCowEntityId("kgn", branchRoomId, entry.id);
        statements.push(
          c.env.DB.prepare(
            `INSERT INTO v10_kg_nodes (
               id, org_id, department_id, room_id, scope_level, kind, key_slug, title,
               content, attributes_json, data_classification, agency_client_id, status,
               stale_provenance, valid_from, valid_until, created_by_type, created_by_id,
               created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'room', ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, NULL, ?, ?, ?, ?)`,
          ).bind(
            clonedNodeId,
            actor.orgId,
            entry.department_id,
            branchRoomId,
            entry.kind,
            entry.key_slug,
            entry.title,
            entry.content,
            entry.attributes_json,
            entry.data_classification,
            entry.agency_client_id,
            entry.valid_from || nowIso,
            entry.created_by_type,
            entry.created_by_id,
            nowIso,
            nowIso,
          ),
        );
      } else if (entry.source === "room_memory" && entry.body.length > 0) {
        const clonedMemId = await deriveCowEntityId("rmem", branchRoomId, entry.id);
        statements.push(
          c.env.DB.prepare(
            `INSERT INTO room_memory (
               id, org_id, room_id, kind, body, source_event_from, source_event_to,
               created_by, created_at, superseded_by, command_key, supersedes
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
          ).bind(
            clonedMemId,
            actor.orgId,
            branchRoomId,
            entry.kind,
            entry.body,
            entry.source_event_from,
            entry.source_event_to,
            entry.created_by,
            nowIso,
            `cow_${clonedMemId}`,
          ),
        );
      }
    }

    statements.push(
      c.env.DB.prepare(
        `INSERT INTO v10_room_branches (
           id, org_id, parent_room_id, branch_room_id, checkpoint_id, forked_at_seq,
           name, branch_mode, status, shadow_outbound_log_json,
           merge_receipt_sha256, merged_by, merged_at, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', '[]', NULL, NULL, NULL, ?, ?, ?)`,
      ).bind(
        branchId,
        actor.orgId,
        actor.roomId,
        branchRoomId,
        checkpoint.id,
        checkpoint.at_seq,
        name,
        branchMode,
        actor.actorId,
        nowIso,
        nowIso,
      ),
    );

    await c.env.DB.batch(statements);

    await c.env.ROOM.getByName(`room:${actor.orgId}:${branchRoomId}`)
      .snapshot({
        orgId: actor.orgId,
        roomId: branchRoomId,
        actorType: actor.actorType,
        actorId: actor.actorId,
      })
      .catch(() => null);

    await recordRoomActivity(c.env.DB, actor, "room.branch.created", branchRoomId);

    const branch: V10RoomBranch = {
      id: branchId,
      org_id: actor.orgId,
      parent_room_id: actor.roomId,
      branch_room_id: branchRoomId,
      checkpoint_id: checkpoint.id,
      forked_at_seq: checkpoint.at_seq,
      name,
      branch_mode: branchMode,
      status: "active",
      shadow_outbound_log: [],
      merge_receipt_sha256: null,
      merged_by: null,
      merged_at: null,
      created_by: actor.actorId,
      created_at: nowIso,
      updated_at: nowIso,
    };

    return c.json({ branch, branch_room_id: branchRoomId }, 201);
  });

  app.get("/orgs/:orgId/rooms/:roomId/branches/:branchRoomId/diff", flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const branchRoomId = c.req.param("branchRoomId");
    if (!isId(branchRoomId, "room")) {
      return jsonErr(c, 404, "NOT_FOUND", "Branch room was not found.");
    }

    const branchRow = await c.env.DB.prepare(
      `SELECT id, org_id, parent_room_id, branch_room_id, checkpoint_id, forked_at_seq,
              name, branch_mode, status, shadow_outbound_log_json, merge_receipt_sha256,
              merged_by, merged_at, created_by, created_at, updated_at
       FROM v10_room_branches
       WHERE org_id = ? AND parent_room_id = ? AND branch_room_id = ?
       LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId, branchRoomId)
      .first<RoomBranchRow>();
    if (!branchRow) {
      return jsonErr(c, 404, "NOT_FOUND", "Branch room was not found.");
    }

    const checkpointRow = await c.env.DB.prepare(
      `SELECT id, org_id, room_id, label, description, at_seq, events_merkle_root,
              tasks_snapshot_json, memory_snapshot_json, crdt_snapshot_json,
              artifacts_snapshot_json, worktrees_snapshot_json,
              tasks_count, memory_count, artifacts_count, created_by, created_at
       FROM v10_room_checkpoints
       WHERE org_id = ? AND room_id = ? AND id = ?
       LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId, branchRow.checkpoint_id)
      .first<CheckpointRow>();
    if (!checkpointRow) {
      return jsonErr(c, 404, "NOT_FOUND", "Branch checkpoint was not found.");
    }

    const diff = await computeFourPlaneBranchDiff(c.env.DB, actor.orgId, branchRow, checkpointRow);
    return c.json({
      branch: serializeBranch(branchRow),
      planes: diff.planes,
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/branches/:branchRoomId/merge", flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    if (!(await canHumanMergeBranch(c.env, actor))) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Only a human room owner/approver or org owner/admin can merge branch rooms.",
      );
    }

    const branchRoomId = c.req.param("branchRoomId");
    if (!isId(branchRoomId, "room")) {
      return jsonErr(c, 404, "NOT_FOUND", "Branch room was not found.");
    }

    const body = (await readJsonObj(c)) ?? {};

    let selectedPlanes: V10MergePlane[] = ["crdt_docs", "artifacts", "tasks", "memory_kg"];
    if (body.planes !== undefined) {
      if (!Array.isArray(body.planes) || body.planes.length === 0) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "planes must be a non-empty array of crdt_docs, artifacts, tasks, or memory_kg.",
        );
      }
      const deduped: V10MergePlane[] = [];
      for (const item of body.planes) {
        if (typeof item !== "string" || !VALID_MERGE_PLANES.has(item as V10MergePlane)) {
          return jsonErr(c, 400, "INVALID_INPUT", "planes contains an unsupported plane name.");
        }
        const plane = item as V10MergePlane;
        if (!deduped.includes(plane)) {
          deduped.push(plane);
        }
      }
      selectedPlanes = deduped;
    }

    const strategyRaw =
      body.resolution_strategy === undefined
        ? "fail_on_conflict"
        : String(body.resolution_strategy).trim();
    if (!VALID_RESOLUTION_STRATEGIES.has(strategyRaw as V10MergeResolutionStrategy)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "resolution_strategy must be 'prefer_branch' or 'fail_on_conflict'.",
      );
    }
    const resolutionStrategy = strategyRaw as V10MergeResolutionStrategy;

    const branchRow = await c.env.DB.prepare(
      `SELECT id, org_id, parent_room_id, branch_room_id, checkpoint_id, forked_at_seq,
              name, branch_mode, status, shadow_outbound_log_json, merge_receipt_sha256,
              merged_by, merged_at, created_by, created_at, updated_at
       FROM v10_room_branches
       WHERE org_id = ? AND parent_room_id = ? AND branch_room_id = ?
       LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId, branchRoomId)
      .first<RoomBranchRow>();
    if (!branchRow) {
      return jsonErr(c, 404, "NOT_FOUND", "Branch room was not found.");
    }
    if (branchRow.status !== "active") {
      return jsonErr(
        c,
        409,
        branchRow.status === "merged" ? "BRANCH_ALREADY_MERGED" : "BRANCH_NOT_ACTIVE",
        `Branch is already ${branchRow.status} and cannot be merged again.`,
      );
    }

    const checkpointRow = await c.env.DB.prepare(
      `SELECT id, org_id, room_id, label, description, at_seq, events_merkle_root,
              tasks_snapshot_json, memory_snapshot_json, crdt_snapshot_json,
              artifacts_snapshot_json, worktrees_snapshot_json,
              tasks_count, memory_count, artifacts_count, created_by, created_at
       FROM v10_room_checkpoints
       WHERE org_id = ? AND room_id = ? AND id = ?
       LIMIT 1`,
    )
      .bind(actor.orgId, actor.roomId, branchRow.checkpoint_id)
      .first<CheckpointRow>();
    if (!checkpointRow) {
      return jsonErr(c, 404, "NOT_FOUND", "Branch checkpoint was not found.");
    }

    const diff = await computeFourPlaneBranchDiff(c.env.DB, actor.orgId, branchRow, checkpointRow);
    const planeSet = new Set<V10MergePlane>(selectedPlanes);

    if (planeSet.has("artifacts") && resolutionStrategy === "fail_on_conflict") {
      const conflictingArtifacts = diff.planes.artifacts.filter((a) => a.conflict);
      if (conflictingArtifacts.length > 0) {
        return jsonErr(
          c,
          409,
          "BRANCH_MERGE_CONFLICT",
          "Parent room mutated one or more artifacts past the checkpoint.",
          { conflicting_artifacts: conflictingArtifacts },
        );
      }
    }

    if (
      planeSet.has("memory_kg") &&
      resolutionStrategy === "fail_on_conflict" &&
      diff.planes.memory_and_kg.conflicts > 0
    ) {
      return jsonErr(
        c,
        409,
        "BRANCH_MERGE_CONFLICT",
        "Branch contains unresolved Knowledge Graph conflicts.",
        { conflicting_kg_count: diff.planes.memory_and_kg.conflicts },
      );
    }

    const nowIso = new Date().toISOString();
    const appliedCounts: Record<V10MergePlane, number> = {
      crdt_docs: 0,
      artifacts: 0,
      tasks: 0,
      memory_kg: 0,
    };
    const statements: D1PreparedStatement[] = [];
    const mergedNewDocIdMap = new Map<string, string>();

    if (planeSet.has("crdt_docs")) {
      for (const docDiff of diff.planes.crdt_docs) {
        if (!docDiff.changed || !docDiff.branch_doc_id) continue;
        const branchDoc = diff.branchDocsById.get(docDiff.branch_doc_id);
        if (!branchDoc) continue;

        const baseDocId = diff.clonedDocIdToBaseId.get(branchDoc.id);
        if (baseDocId) {
          statements.push(
            c.env.DB.prepare(
              `UPDATE w3_collab_documents
               SET title = ?,
                   yjs_state_b64 = ?,
                   yjs_sv_b64 = ?,
                   plain_text = ?,
                   version = version + 1,
                   r2_snapshot_key = ?,
                   yjs_byte_length = ?,
                   yjs_sha256 = ?,
                   updated_by_type = 'human',
                   updated_by_id = ?,
                   updated_at = ?
               WHERE org_id = ? AND room_id = ? AND id = ?`,
            ).bind(
              branchDoc.title,
              branchDoc.yjs_state_b64,
              branchDoc.yjs_sv_b64,
              branchDoc.plain_text,
              branchDoc.r2_snapshot_key ?? null,
              branchDoc.yjs_byte_length ?? 0,
              branchDoc.yjs_sha256 ?? null,
              actor.actorId,
              nowIso,
              actor.orgId,
              actor.roomId,
              baseDocId,
            ),
          );
          appliedCounts.crdt_docs += 1;
        } else {
          const mergedDocId = await deriveMergedEntityId("doc", branchRoomId, branchDoc.id);
          mergedNewDocIdMap.set(branchDoc.id, mergedDocId);
          statements.push(
            c.env.DB.prepare(
              `INSERT INTO w3_collab_documents (
                 id, org_id, room_id, title, yjs_state_b64, yjs_sv_b64, plain_text,
                 version, r2_snapshot_key, yjs_byte_length, yjs_sha256,
                 updated_by_type, updated_by_id, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'human', ?, ?, ?)
               ON CONFLICT(id) DO NOTHING`,
            ).bind(
              mergedDocId,
              actor.orgId,
              actor.roomId,
              branchDoc.title,
              branchDoc.yjs_state_b64,
              branchDoc.yjs_sv_b64,
              branchDoc.plain_text,
              branchDoc.version,
              branchDoc.r2_snapshot_key ?? null,
              branchDoc.yjs_byte_length ?? 0,
              branchDoc.yjs_sha256 ?? null,
              actor.actorId,
              nowIso,
              nowIso,
            ),
          );
          appliedCounts.crdt_docs += 1;
        }
      }
    }

    if (planeSet.has("artifacts")) {
      for (const artDiff of diff.planes.artifacts) {
        if (!artDiff.changed || !artDiff.branch_artifact_id) continue;
        const branchArt = diff.branchArtifactsById.get(artDiff.branch_artifact_id);
        if (!branchArt) continue;

        const baseArtId = diff.clonedArtIdToBaseId.get(branchArt.id);
        const branchContentSha = await computeRichArtifactContentSha256(branchArt);

        if (baseArtId) {
          const liveParentArt = diff.parentArtifactsById.get(baseArtId);
          if (liveParentArt) {
            const parentContentSha = await computeRichArtifactContentSha256(liveParentArt);
            statements.push(
              c.env.DB.prepare(
                `INSERT INTO v10_rich_artifact_versions (
                   id, org_id, room_id, artifact_id, version, title, kind, content_json,
                   r2_key, content_sha256, created_by, created_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(org_id, artifact_id, version) DO NOTHING`,
              ).bind(
                `arv_${randomHex(16)}`,
                actor.orgId,
                actor.roomId,
                liveParentArt.id,
                liveParentArt.current_version,
                liveParentArt.title,
                liveParentArt.kind,
                liveParentArt.content_json,
                liveParentArt.r2_key,
                parentContentSha,
                actor.actorId,
                nowIso,
              ),
            );
            const nextVersion =
              Math.max(liveParentArt.current_version, branchArt.current_version) + 1;
            statements.push(
              c.env.DB.prepare(
                `UPDATE w3_rich_artifacts
                 SET title = ?,
                     content_json = ?,
                     r2_key = ?,
                     mime_type = ?,
                     byte_size = ?,
                     sha256 = ?,
                     linked_pr_url = ?,
                     current_version = ?,
                     updated_at = ?
                 WHERE org_id = ? AND room_id = ? AND id = ?`,
              ).bind(
                branchArt.title,
                branchArt.content_json,
                branchArt.r2_key,
                branchArt.mime_type,
                branchArt.byte_size,
                branchArt.sha256,
                branchArt.linked_pr_url,
                nextVersion,
                nowIso,
                actor.orgId,
                actor.roomId,
                baseArtId,
              ),
              c.env.DB.prepare(
                `INSERT INTO v10_rich_artifact_versions (
                   id, org_id, room_id, artifact_id, version, title, kind, content_json,
                   r2_key, content_sha256, created_by, created_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(org_id, artifact_id, version) DO NOTHING`,
              ).bind(
                `arv_${randomHex(16)}`,
                actor.orgId,
                actor.roomId,
                baseArtId,
                nextVersion,
                branchArt.title,
                branchArt.kind,
                branchArt.content_json,
                branchArt.r2_key,
                branchContentSha,
                actor.actorId,
                nowIso,
              ),
            );
            appliedCounts.artifacts += 1;
          }
        } else {
          const mergedArtId = await deriveMergedEntityId("art", branchRoomId, branchArt.id);
          const mappedDocId = branchArt.doc_id
            ? (diff.clonedDocIdToBaseId.get(branchArt.doc_id) ??
              mergedNewDocIdMap.get(branchArt.doc_id) ??
              null)
            : null;
          statements.push(
            c.env.DB.prepare(
              `INSERT INTO w3_rich_artifacts (
                 id, org_id, room_id, kind, title, doc_id, content_json,
                 r2_key, mime_type, byte_size, sha256, linked_pr_url,
                 review_status, current_version, created_by_type, created_by_id,
                 created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO NOTHING`,
            ).bind(
              mergedArtId,
              actor.orgId,
              actor.roomId,
              branchArt.kind,
              branchArt.title,
              mappedDocId,
              branchArt.content_json,
              branchArt.r2_key,
              branchArt.mime_type,
              branchArt.byte_size,
              branchArt.sha256,
              branchArt.linked_pr_url,
              branchArt.review_status,
              branchArt.current_version,
              branchArt.created_by_type,
              branchArt.created_by_id,
              nowIso,
              nowIso,
            ),
            c.env.DB.prepare(
              `INSERT INTO v10_rich_artifact_versions (
                 id, org_id, room_id, artifact_id, version, title, kind, content_json,
                 r2_key, content_sha256, created_by, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(org_id, artifact_id, version) DO NOTHING`,
            ).bind(
              `arv_${randomHex(16)}`,
              actor.orgId,
              actor.roomId,
              mergedArtId,
              branchArt.current_version,
              branchArt.title,
              branchArt.kind,
              branchArt.content_json,
              branchArt.r2_key,
              branchContentSha,
              actor.actorId,
              nowIso,
            ),
          );
          appliedCounts.artifacts += 1;
        }
      }
    }

    if (planeSet.has("tasks")) {
      const baseTaskById = new Map(diff.baseTasks.map((t) => [t.id, t]));
      for (const bTask of diff.branchTasks) {
        const baseTaskId = diff.clonedTaskIdToBaseId.get(bTask.id);
        if (baseTaskId) {
          const baseTask = baseTaskById.get(baseTaskId);
          const taskChanged =
            !baseTask ||
            baseTask.state !== bTask.state ||
            baseTask.title !== bTask.title ||
            baseTask.objective !== bTask.objective ||
            baseTask.assignee_id !== bTask.assignee_id;
          if (taskChanged) {
            statements.push(
              c.env.DB.prepare(
                `UPDATE tasks
                 SET title = ?,
                     objective = ?,
                     state = ?,
                     assignee_id = ?,
                     pause_reason = ?,
                     version = version + 1,
                     updated_at = ?
                 WHERE org_id = ? AND room_id = ? AND id = ?`,
              ).bind(
                bTask.title,
                bTask.objective,
                bTask.state,
                bTask.assignee_id,
                bTask.pause_reason,
                nowIso,
                actor.orgId,
                actor.roomId,
                baseTaskId,
              ),
            );
            appliedCounts.tasks += 1;
          }
        } else {
          const mergedTaskId = await deriveMergedEntityId("task", branchRoomId, bTask.id);
          statements.push(
            c.env.DB.prepare(
              `INSERT INTO tasks (
                 id, org_id, title, objective, state, creator_type, creator_id, assignee_id,
                 room_id, handoff_count, human_review_required, pause_reason, version,
                 created_at, updated_at, completion_policy, correlation_id
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO NOTHING`,
            ).bind(
              mergedTaskId,
              actor.orgId,
              bTask.title,
              bTask.objective,
              bTask.state,
              bTask.creator_type,
              bTask.creator_id,
              bTask.assignee_id,
              actor.roomId,
              bTask.handoff_count,
              bTask.human_review_required,
              bTask.pause_reason,
              bTask.version,
              nowIso,
              nowIso,
              bTask.completion_policy || "NONE",
              createId("corr"),
            ),
          );
          appliedCounts.tasks += 1;
        }
      }
    }

    if (planeSet.has("memory_kg")) {
      for (const bNode of diff.branchKgNodes) {
        if (diff.clonedKgNodeIds.has(bNode.id)) continue;
        const mergedNodeId = await deriveMergedEntityId("kgn", branchRoomId, bNode.id);
        statements.push(
          c.env.DB.prepare(
            `INSERT INTO v10_kg_nodes (
               id, org_id, department_id, room_id, scope_level, kind, key_slug, title,
               content, attributes_json, data_classification, agency_client_id, status,
               stale_provenance, valid_from, valid_until, created_by_type, created_by_id,
               created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'room', ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, NULL, ?, ?, ?, ?)
             ON CONFLICT(id) DO NOTHING`,
          ).bind(
            mergedNodeId,
            actor.orgId,
            bNode.department_id,
            actor.roomId,
            bNode.kind,
            bNode.key_slug,
            bNode.title,
            bNode.content,
            bNode.attributes_json,
            bNode.data_classification,
            bNode.agency_client_id,
            bNode.valid_from || nowIso,
            bNode.created_by_type,
            bNode.created_by_id,
            nowIso,
            nowIso,
          ),
        );
        appliedCounts.memory_kg += 1;
      }
    }

    const mergeReceiptSha256 = await sha256Hex(
      canonicalizeJcs({
        org_id: actor.orgId,
        parent_room_id: actor.roomId,
        branch_room_id: branchRoomId,
        branch_id: branchRow.id,
        checkpoint_id: branchRow.checkpoint_id,
        planes: selectedPlanes,
        resolution_strategy: resolutionStrategy,
        applied_counts: appliedCounts,
        merged_by: actor.actorId,
        merged_at: nowIso,
      }),
    );

    const claimed = await c.env.DB.prepare(
      `UPDATE v10_room_branches
       SET status = 'merged',
           merge_receipt_sha256 = ?,
           merged_by = ?,
           merged_at = ?,
           updated_at = ?
       WHERE id = ? AND org_id = ? AND status = 'active'
       RETURNING id`,
    )
      .bind(mergeReceiptSha256, actor.actorId, nowIso, nowIso, branchRow.id, actor.orgId)
      .first<{ id: string }>();

    if (!claimed) {
      return jsonErr(
        c,
        409,
        "BRANCH_ALREADY_MERGED",
        "Branch has already been merged or is no longer active.",
      );
    }

    if (statements.length > 0) {
      try {
        await c.env.DB.batch(statements);
      } catch (err) {
        await c.env.DB.prepare(
          `UPDATE v10_room_branches
           SET status = 'active',
               merge_receipt_sha256 = NULL,
               merged_by = NULL,
               merged_at = NULL,
               updated_at = ?
           WHERE id = ? AND org_id = ? AND status = 'merged' AND merge_receipt_sha256 = ?`,
        )
          .bind(new Date().toISOString(), branchRow.id, actor.orgId, mergeReceiptSha256)
          .run()
          .catch(() => null);
        throw err;
      }
    }

    await recordRoomActivity(c.env.DB, actor, "room.branch.merged", branchRoomId);
    await appendImmutableAuditEvent(
      c.env.DB,
      {
        orgId: actor.orgId,
        actorType: "human",
        actorId: actor.actorId,
        category: "task.approval",
        action: "room.branch.merged",
        targetType: "room",
        targetId: branchRoomId,
        metadata: {
          parent_room_id: actor.roomId,
          branch_id: branchRow.id,
          checkpoint_id: branchRow.checkpoint_id,
          planes: selectedPlanes,
          resolution_strategy: resolutionStrategy,
          applied_counts: appliedCounts,
          merge_receipt_sha256: mergeReceiptSha256,
        },
      },
      { auditChainKey: resolveAuditChainKey(c.env, false) },
    );

    const updatedBranch: V10RoomBranch = {
      ...serializeBranch(branchRow),
      status: "merged",
      merge_receipt_sha256: mergeReceiptSha256,
      merged_by: actor.actorId,
      merged_at: nowIso,
      updated_at: nowIso,
    };

    return c.json({
      merged: true,
      branch: updatedBranch,
      merge_receipt_sha256: mergeReceiptSha256,
      applied_counts: appliedCounts,
    });
  });
}
