import { globListsOverlap, isId, redactSecrets, sha256Hex } from "@ai-company/domain";
import type { Context } from "hono";
import { randomHex } from "./gateway-auth";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity, type ApiApp, type RoomActor } from "./room-access";
import { requireUltraFlag } from "./ultra-flags";
import { computeRichArtifactContentSha256 } from "./v10-time-travel-branching";
import { canonicalizeJcs } from "./v9-agent-firewall";
import { appendImmutableAuditEvent, resolveAuditChainKey } from "./w1-audit-log";
import { w2RoomAccess } from "./w2-room-access";
import { isOrgAbuseLocked, resolveW7HumanRole } from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

export const V10_KG_NODE_KINDS = [
  "decision",
  "constraint",
  "incident",
  "architecture_adr",
  "glossary",
  "fact",
  "summary",
] as const;
export type V10KgNodeKind = (typeof V10_KG_NODE_KINDS)[number];

export const V10_KG_SCOPE_LEVELS = ["room", "department", "org"] as const;
export type V10KgScopeLevel = (typeof V10_KG_SCOPE_LEVELS)[number];

export const V10_KG_EDGE_PREDICATES = [
  "supersedes",
  "contradicts",
  "enforces_adr",
  "caused_by_incident",
  "blocks",
  "defines_term",
  "derived_from",
] as const;
export type V10KgEdgePredicate = (typeof V10_KG_EDGE_PREDICATES)[number];

export const V10_KG_CONFLICT_KINDS = [
  "polarity_inversion",
  "key_collision",
  "glob_rule_conflict",
  "glossary_mismatch",
] as const;
export type V10KgConflictKind = (typeof V10_KG_CONFLICT_KINDS)[number];

const NODE_KIND_SET = new Set<string>(V10_KG_NODE_KINDS);
const SCOPE_LEVEL_SET = new Set<string>(V10_KG_SCOPE_LEVELS);
const EDGE_PREDICATE_SET = new Set<string>(V10_KG_EDGE_PREDICATES);
const CLASSIFICATION_SET = new Set(["public", "internal", "confidential", "restricted"]);
const CONFLICT_STATUS_FILTERS = new Set(["open", "resolved", "dismissed", "all"]);

const KEY_SLUG_RE = /^[a-z0-9][a-z0-9._:/-]{0,127}$/;
const NODE_ID_RE = /^kgn_[0-9a-f]{32}$/;
const CONFLICT_ID_RE = /^kgc_[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;

const MAX_TITLE_CHARS = 200;
const MAX_CONTENT_CHARS = 8000;
const MAX_ATTRIBUTES_BYTES = 16_384;
const MAX_RATIONALE_CHARS = 2000;
const MAX_QUERY_CHARS = 200;
const MAX_JSON_REDACT_DEPTH = 6;
const D1_SINGLE_IN_CHUNK_SIZE = 80;
const D1_DUAL_IN_CHUNK_SIZE = 40;
const MAX_BRANCH_ANCESTOR_DEPTH = 16;

const NEGATIVE_POLARITY_RE =
  /\b(?:never|forbid(?:s|den|ding)?|block(?:s|ed|ing)?|deny|denies|denied|denying|disable(?:s|d|ing)?|prohibit(?:s|ed|ing)?|disallow(?:s|ed|ing)?|must\s+not|should\s+not|do\s+not|don't|cannot|can't|ban(?:s|ned|ning)?)\b/i;
const POSITIVE_POLARITY_RE =
  /\b(?:must|always|allow(?:s|ed|ing)?|require(?:s|d|ing)?|enable(?:s|d|ing)?|enforce(?:s|d|ing)?|permit(?:s|ted|ting)?|mandate(?:s|d|ing)?)\b/i;

const KIND_PRIORITY_SCORE: Record<V10KgNodeKind, number> = {
  constraint: 8,
  architecture_adr: 7,
  decision: 6,
  incident: 5,
  glossary: 5,
  fact: 3,
  summary: 2,
};

const SCOPE_PRIORITY_SCORE: Record<V10KgScopeLevel, number> = {
  room: 4,
  department: 2,
  org: 1,
};

interface KgNodeRow {
  id: string;
  org_id: string;
  department_id: string | null;
  room_id: string | null;
  scope_level: V10KgScopeLevel;
  kind: V10KgNodeKind;
  key_slug: string;
  title: string;
  content: string;
  attributes_json: string;
  data_classification: "public" | "internal" | "confidential" | "restricted";
  agency_client_id: string | null;
  status: "active" | "superseded" | "disputed" | "archived";
  stale_provenance: number;
  valid_from: string;
  valid_until: string | null;
  created_by_type: "human" | "employee" | "system";
  created_by_id: string;
  created_at: string;
  updated_at: string;
}

interface KgEdgeRow {
  id: string;
  org_id: string;
  src_node_id: string;
  predicate: V10KgEdgePredicate;
  dst_node_id: string;
  confidence: number;
  metadata_json: string;
  valid_from: string;
  valid_until: string | null;
  created_by: string;
  created_at: string;
}

interface KgConflictRow {
  id: string;
  org_id: string;
  room_id: string | null;
  existing_node_id: string;
  challenger_node_id: string;
  conflict_kind: V10KgConflictKind;
  reason: string;
  status: "open" | "resolved" | "dismissed";
  winning_node_id: string | null;
  resolution_rationale: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
  created_at: string;
}

interface KgProvenancePinRow {
  id: string;
  org_id: string;
  node_id: string;
  room_id: string | null;
  event_seqs_json: string;
  task_id: string | null;
  artifact_id: string | null;
  artifact_version: number | null;
  artifact_sha256: string | null;
  worktree_receipt_sha256: string | null;
  research_source_id: string | null;
  pin_digest_sha256: string;
  created_at: string;
}

export interface V10KgProvenancePin {
  id: string;
  org_id: string;
  node_id: string;
  room_id: string | null;
  event_seqs: number[];
  task_id: string | null;
  artifact_id: string | null;
  artifact_version: number | null;
  artifact_sha256: string | null;
  worktree_receipt_sha256: string | null;
  research_source_id: string | null;
  pin_digest_sha256: string;
  created_at: string;
}

export interface V10KgNode {
  id: string;
  org_id: string;
  department_id: string | null;
  room_id: string | null;
  scope_level: V10KgScopeLevel;
  kind: V10KgNodeKind;
  key_slug: string;
  title: string;
  content: string;
  attributes: Record<string, unknown>;
  data_classification: "public" | "internal" | "confidential" | "restricted";
  agency_client_id: string | null;
  status: "active" | "superseded" | "disputed" | "archived";
  stale_provenance: boolean;
  valid_from: string;
  valid_until: string | null;
  created_by_type: "human" | "employee" | "system";
  created_by_id: string;
  created_at: string;
  updated_at: string;
  provenance_pins?: V10KgProvenancePin[];
  hop?: number;
  relevance_score?: number;
}

export interface V10KgEdge {
  id: string;
  org_id: string;
  src_node_id: string;
  predicate: V10KgEdgePredicate;
  dst_node_id: string;
  confidence: number;
  metadata: Record<string, unknown>;
  valid_from: string;
  valid_until: string | null;
  created_by: string;
  created_at: string;
}

export interface V10KgConflict {
  id: string;
  org_id: string;
  room_id: string | null;
  existing_node_id: string;
  challenger_node_id: string;
  conflict_kind: V10KgConflictKind;
  reason: string;
  status: "open" | "resolved" | "dismissed";
  winning_node_id: string | null;
  resolution_rationale: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
  created_at: string;
}

interface ConflictWithScopeRow extends KgConflictRow {
  existing_scope_level: V10KgScopeLevel;
  existing_room_id: string | null;
  existing_department_id: string | null;
  existing_agency_client_id: string | null;
  challenger_scope_level: V10KgScopeLevel;
  challenger_room_id: string | null;
  challenger_department_id: string | null;
  challenger_agency_client_id: string | null;
}

interface RoomKgContext {
  departmentId: string | null;
  agencyClientId: string | null;
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function jsonErr(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 409 | 413,
  code: string,
  message: string,
): Response {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

function safeParseObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed JSON
  }
  return {};
}

function safeParseNumberArray(raw: string | null | undefined): number[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is number => typeof v === "number" && Number.isSafeInteger(v));
    }
  } catch {
    // ignore malformed JSON
  }
  return [];
}

function redactJsonValue(value: unknown, depth = 0): unknown {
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
    return value.map((item) => redactJsonValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[redactSecrets(k)] = redactJsonValue(v, depth + 1);
  }
  return out;
}

function serializePin(row: KgProvenancePinRow): V10KgProvenancePin {
  return {
    id: row.id,
    org_id: row.org_id,
    node_id: row.node_id,
    room_id: row.room_id,
    event_seqs: safeParseNumberArray(row.event_seqs_json),
    task_id: row.task_id,
    artifact_id: row.artifact_id,
    artifact_version: row.artifact_version,
    artifact_sha256: row.artifact_sha256,
    worktree_receipt_sha256: row.worktree_receipt_sha256,
    research_source_id: row.research_source_id,
    pin_digest_sha256: row.pin_digest_sha256,
    created_at: row.created_at,
  };
}

function serializeNode(
  row: KgNodeRow,
  extras?: {
    staleOverride?: boolean;
    provenancePins?: V10KgProvenancePin[];
    hop?: number;
    relevanceScore?: number;
  },
): V10KgNode {
  return {
    id: row.id,
    org_id: row.org_id,
    department_id: row.department_id,
    room_id: row.room_id,
    scope_level: row.scope_level,
    kind: row.kind,
    key_slug: row.key_slug,
    title: row.title,
    content: row.content,
    attributes: safeParseObject(row.attributes_json),
    data_classification: row.data_classification,
    agency_client_id: row.agency_client_id,
    status: row.status,
    stale_provenance: extras?.staleOverride ?? row.stale_provenance === 1,
    valid_from: row.valid_from,
    valid_until: row.valid_until,
    created_by_type: row.created_by_type,
    created_by_id: row.created_by_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(extras?.provenancePins !== undefined ? { provenance_pins: extras.provenancePins } : {}),
    ...(extras?.hop !== undefined ? { hop: extras.hop } : {}),
    ...(extras?.relevanceScore !== undefined ? { relevance_score: extras.relevanceScore } : {}),
  };
}

function serializeEdge(row: KgEdgeRow): V10KgEdge {
  return {
    id: row.id,
    org_id: row.org_id,
    src_node_id: row.src_node_id,
    predicate: row.predicate,
    dst_node_id: row.dst_node_id,
    confidence: row.confidence,
    metadata: safeParseObject(row.metadata_json),
    valid_from: row.valid_from,
    valid_until: row.valid_until,
    created_by: row.created_by,
    created_at: row.created_at,
  };
}

function serializeConflict(row: KgConflictRow): V10KgConflict {
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    existing_node_id: row.existing_node_id,
    challenger_node_id: row.challenger_node_id,
    conflict_kind: row.conflict_kind,
    reason: row.reason,
    status: row.status,
    winning_node_id: row.winning_node_id,
    resolution_rationale: row.resolution_rationale,
    resolved_by: row.resolved_by,
    resolved_at: row.resolved_at,
    created_at: row.created_at,
  };
}

function normalizeText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function extractPathGlobs(attributes: Record<string, unknown>): string[] {
  const raw = attributes.path_globs;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === "string")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.length <= 240);
}

type RulePolarity = "positive" | "negative" | "neutral";

function detectRulePolarity(
  title: string,
  content: string,
  attributes: Record<string, unknown>,
): RulePolarity {
  const explicit =
    typeof attributes.polarity === "string" ? attributes.polarity.trim().toLowerCase() : "";
  if (explicit === "positive" || explicit === "allow" || explicit === "require") {
    return "positive";
  }
  if (explicit === "negative" || explicit === "deny" || explicit === "forbid") {
    return "negative";
  }
  const combined = `${title} ${content}`;
  if (NEGATIVE_POLARITY_RE.test(combined)) {
    return "negative";
  }
  if (POSITIVE_POLARITY_RE.test(combined)) {
    return "positive";
  }
  return "neutral";
}

function hasOppositePolarity(a: RulePolarity, b: RulePolarity): boolean {
  return (a === "positive" && b === "negative") || (a === "negative" && b === "positive");
}

function isNodeVisibleInAgencyBoundary(
  nodeAgencyClientId: string | null,
  roomAgencyClientId: string | null,
): boolean {
  if (roomAgencyClientId === null) {
    return nodeAgencyClientId === null;
  }
  return nodeAgencyClientId === null || nodeAgencyClientId === roomAgencyClientId;
}

function isNodeVisibleInRoomScope(
  node: Pick<KgNodeRow, "scope_level" | "room_id" | "department_id" | "agency_client_id">,
  roomId: string,
  roomCtx: RoomKgContext,
  includeInherited = true,
): boolean {
  if (!isNodeVisibleInAgencyBoundary(node.agency_client_id, roomCtx.agencyClientId)) {
    return false;
  }
  if (node.scope_level === "room") {
    return node.room_id === roomId;
  }
  if (!includeInherited) {
    return false;
  }
  if (node.scope_level === "department") {
    return Boolean(roomCtx.departmentId && node.department_id === roomCtx.departmentId);
  }
  return node.scope_level === "org";
}

function isConflictVisibleInRoomScope(
  row: ConflictWithScopeRow,
  roomId: string,
  roomCtx: RoomKgContext,
  includeInherited = true,
): boolean {
  const existingOk = isNodeVisibleInRoomScope(
    {
      scope_level: row.existing_scope_level,
      room_id: row.existing_room_id,
      department_id: row.existing_department_id,
      agency_client_id: row.existing_agency_client_id,
    },
    roomId,
    roomCtx,
    includeInherited,
  );
  const challengerOk = isNodeVisibleInRoomScope(
    {
      scope_level: row.challenger_scope_level,
      room_id: row.challenger_room_id,
      department_id: row.challenger_department_id,
      agency_client_id: row.challenger_agency_client_id,
    },
    roomId,
    roomCtx,
    includeInherited,
  );
  return existingOk && challengerOk;
}

function buildNodeVisibilitySqlFilter(
  alias: "e" | "ch",
  roomId: string,
  roomCtx: RoomKgContext,
  includeInherited = true,
): { sql: string; binds: string[] } {
  const binds: string[] = [roomId];
  const scopeParts: string[] = [`(${alias}.scope_level = 'room' AND ${alias}.room_id = ?)`];

  if (includeInherited) {
    if (roomCtx.departmentId) {
      scopeParts.push(`(${alias}.scope_level = 'department' AND ${alias}.department_id = ?)`);
      binds.push(roomCtx.departmentId);
    }
    scopeParts.push(`(${alias}.scope_level = 'org')`);
  }

  let agencyClause: string;
  if (roomCtx.agencyClientId !== null) {
    agencyClause = `(${alias}.agency_client_id IS NULL OR ${alias}.agency_client_id = ?)`;
    binds.push(roomCtx.agencyClientId);
  } else {
    agencyClause = `${alias}.agency_client_id IS NULL`;
  }

  return {
    sql: `(${scopeParts.join(" OR ")}) AND ${agencyClause}`,
    binds,
  };
}

async function resolveRoomKgContext(
  db: D1Database,
  orgId: string,
  roomId: string,
): Promise<RoomKgContext> {
  const [roomRow, agencyRow] = await Promise.all([
    db
      .prepare(
        `SELECT department_id FROM rooms WHERE org_id = ? AND id = ? AND status = 'active' LIMIT 1`,
      )
      .bind(orgId, roomId)
      .first<{ department_id: string | null }>(),
    db
      .prepare(
        `WITH RECURSIVE ancestors(room_id, depth) AS (
           SELECT ? AS room_id, 0 AS depth
           UNION ALL
           SELECT b.parent_room_id, a.depth + 1
           FROM v10_room_branches b
           JOIN ancestors a ON b.branch_room_id = a.room_id
           WHERE b.org_id = ? AND a.depth < ${MAX_BRANCH_ANCESTOR_DEPTH}
         )
         SELECT c.id
         FROM w4_agency_clients c
         JOIN ancestors a ON c.workspace_room_id = a.room_id
         WHERE c.org_id = ?
         ORDER BY a.depth ASC
         LIMIT 1`,
      )
      .bind(roomId, orgId, orgId)
      .first<{ id: string }>(),
  ]);

  return {
    departmentId: roomRow?.department_id ?? null,
    agencyClientId: agencyRow?.id ?? null,
  };
}

async function resolveActorWriteAuth(
  env: Env,
  actor: RoomActor,
  scopeLevel: V10KgScopeLevel,
): Promise<{ allowed: boolean; isOrgAdmin: boolean }> {
  if (actor.actorType !== "human") {
    return { allowed: scopeLevel === "room", isOrgAdmin: false };
  }
  if (scopeLevel === "room") {
    return { allowed: true, isOrgAdmin: false };
  }
  const w7 = await resolveW7HumanRole(env, actor.orgId, actor.actorId);
  const isOrgAdmin = w7.active && (w7.role === "owner" || w7.role === "admin");
  if (scopeLevel === "org") {
    return { allowed: isOrgAdmin, isOrgAdmin };
  }
  return {
    allowed: isOrgAdmin || actor.role === "owner" || actor.role === "approver",
    isOrgAdmin,
  };
}

async function canActorWriteScope(
  env: Env,
  actor: RoomActor,
  scopeLevel: V10KgScopeLevel,
): Promise<boolean> {
  return (await resolveActorWriteAuth(env, actor, scopeLevel)).allowed;
}

async function canActorResolveConflict(
  env: Env,
  actor: RoomActor,
  involvesOrgScope: boolean,
): Promise<boolean> {
  if (actor.actorType !== "human") {
    return false;
  }
  const w7 = await resolveW7HumanRole(env, actor.orgId, actor.actorId);
  const isOrgAdmin = w7.active && (w7.role === "owner" || w7.role === "admin");
  if (involvesOrgScope) {
    return isOrgAdmin;
  }
  return isOrgAdmin || actor.role === "owner" || actor.role === "approver";
}

async function loadScopedCandidateNodes(
  db: D1Database,
  input: {
    orgId: string;
    roomId: string;
    roomCtx: RoomKgContext;
    includeInherited: boolean;
    includeSuperseded: boolean;
    kind?: V10KgNodeKind;
  },
): Promise<KgNodeRow[]> {
  const scopeClauses: string[] = ["(scope_level = 'room' AND room_id = ?)"];
  const binds: Array<string | number> = [input.orgId, input.roomId];

  if (input.includeInherited) {
    if (input.roomCtx.departmentId) {
      scopeClauses.push("(scope_level = 'department' AND department_id = ?)");
      binds.push(input.roomCtx.departmentId);
    }
    scopeClauses.push("(scope_level = 'org')");
  }

  const conditions: string[] = ["org_id = ?", `(${scopeClauses.join(" OR ")})`];

  if (input.roomCtx.agencyClientId !== null) {
    conditions.push("(agency_client_id IS NULL OR agency_client_id = ?)");
    binds.push(input.roomCtx.agencyClientId);
  } else {
    conditions.push("agency_client_id IS NULL");
  }

  if (input.includeSuperseded) {
    conditions.push("status IN ('active', 'disputed', 'superseded')");
  } else {
    conditions.push("status IN ('active', 'disputed')");
  }

  if (input.kind) {
    conditions.push("kind = ?");
    binds.push(input.kind);
  }

  const res = await db
    .prepare(
      `SELECT id, org_id, department_id, room_id, scope_level, kind, key_slug, title,
              content, attributes_json, data_classification, agency_client_id, status,
              stale_provenance, valid_from, valid_until, created_by_type, created_by_id,
              created_at, updated_at
       FROM v10_kg_nodes
       WHERE ${conditions.join(" AND ")}
       ORDER BY updated_at DESC, id DESC
       LIMIT 500`,
    )
    .bind(...binds)
    .all<KgNodeRow>();

  return res.results ?? [];
}

function detectNodeContradiction(
  existing: KgNodeRow,
  challenger: {
    kind: V10KgNodeKind;
    key_slug: string;
    title: string;
    content: string;
    attributes: Record<string, unknown>;
  },
): { conflict_kind: V10KgConflictKind; reason: string } | null {
  const existingAttrs = safeParseObject(existing.attributes_json);
  const existingPolarity = detectRulePolarity(existing.title, existing.content, existingAttrs);
  const challengerPolarity = detectRulePolarity(
    challenger.title,
    challenger.content,
    challenger.attributes,
  );

  if (existing.kind === "constraint" && challenger.kind === "constraint") {
    const existingGlobs = extractPathGlobs(existingAttrs);
    const challengerGlobs = extractPathGlobs(challenger.attributes);
    if (
      existingGlobs.length > 0 &&
      challengerGlobs.length > 0 &&
      globListsOverlap(existingGlobs, challengerGlobs) &&
      hasOppositePolarity(existingPolarity, challengerPolarity)
    ) {
      return {
        conflict_kind: "glob_rule_conflict",
        reason: `Constraint path_globs overlap (${existingGlobs.join(", ")} vs ${challengerGlobs.join(", ")}) with opposite polarity (${existingPolarity} vs ${challengerPolarity}).`,
      };
    }
  }

  if (existing.kind === challenger.kind && existing.key_slug === challenger.key_slug) {
    if (normalizeText(existing.content) !== normalizeText(challenger.content)) {
      if (challenger.kind === "glossary") {
        return {
          conflict_kind: "glossary_mismatch",
          reason: `Glossary term "${challenger.key_slug}" has conflicting definitions across active scopes.`,
        };
      }
      if (hasOppositePolarity(existingPolarity, challengerPolarity)) {
        return {
          conflict_kind: "polarity_inversion",
          reason: `Active ${challenger.kind} "${challenger.key_slug}" has inverted polarity (${existingPolarity} vs ${challengerPolarity}).`,
        };
      }
      return {
        conflict_kind: "key_collision",
        reason: `Active ${challenger.kind} "${challenger.key_slug}" has conflicting content across inherited scopes.`,
      };
    }
  }

  return null;
}

function scoreNodeRelevance(node: KgNodeRow, query: string): { matched: boolean; score: number } {
  const kindBoost = KIND_PRIORITY_SCORE[node.kind] ?? 1;
  const scopeBoost = SCOPE_PRIORITY_SCORE[node.scope_level] ?? 1;
  const trimmed = query.trim().toLowerCase();

  if (!trimmed) {
    return { matched: true, score: kindBoost + scopeBoost };
  }

  const slug = node.key_slug.toLowerCase();
  const title = node.title.toLowerCase();
  const content = node.content.toLowerCase();
  const attrs = node.attributes_json.toLowerCase();

  let lexical = 0;
  if (slug === trimmed) lexical += 40;
  else if (slug.includes(trimmed)) lexical += 24;
  if (title.includes(trimmed)) lexical += 22;
  if (content.includes(trimmed)) lexical += 14;
  if (attrs.includes(trimmed)) lexical += 6;

  const tokens = trimmed
    .split(/[^a-z0-9._/-]+/i)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  for (const token of tokens) {
    if (slug.includes(token)) lexical += 12;
    if (title.includes(token)) lexical += 9;
    if (content.includes(token)) lexical += 5;
    if (attrs.includes(token)) lexical += 2;
  }

  if (lexical === 0) {
    return { matched: false, score: 0 };
  }
  return { matched: true, score: lexical + kindBoost + scopeBoost };
}

async function hydrateProvenanceAndStaleness(
  db: D1Database,
  orgId: string,
  nodes: KgNodeRow[],
): Promise<{
  pinsByNodeId: Map<string, V10KgProvenancePin[]>;
  staleByNodeId: Map<string, boolean>;
}> {
  const pinsByNodeId = new Map<string, V10KgProvenancePin[]>();
  const staleByNodeId = new Map<string, boolean>();
  if (nodes.length === 0) {
    return { pinsByNodeId, staleByNodeId };
  }

  const pinChunks = await Promise.all(
    chunkArray(
      nodes.map((n) => n.id),
      D1_SINGLE_IN_CHUNK_SIZE,
    ).map((nodeIdChunk) => {
      const nodePlaceholders = nodeIdChunk.map(() => "?").join(", ");
      return db
        .prepare(
          `SELECT id, org_id, node_id, room_id, event_seqs_json, task_id, artifact_id,
                  artifact_version, artifact_sha256, worktree_receipt_sha256,
                  research_source_id, pin_digest_sha256, created_at
           FROM v10_kg_provenance_pins
           WHERE org_id = ? AND node_id IN (${nodePlaceholders})
           ORDER BY created_at DESC`,
        )
        .bind(orgId, ...nodeIdChunk)
        .all<KgProvenancePinRow>();
    }),
  );

  const pinRows = pinChunks.flatMap((res) => res.results ?? []);
  const artifactIds = new Set<string>();
  for (const row of pinRows) {
    const serialized = serializePin(row);
    const list = pinsByNodeId.get(row.node_id) ?? [];
    list.push(serialized);
    pinsByNodeId.set(row.node_id, list);
    if (row.artifact_id) {
      artifactIds.add(row.artifact_id);
    }
  }

  const liveArtifactsById = new Map<
    string,
    { id: string; content_json: string; sha256: string | null; current_version: number }
  >();
  const latestArtVersionById = new Map<
    string,
    { artifact_id: string; version: number; content_sha256: string }
  >();

  if (artifactIds.size > 0) {
    const artChunks = chunkArray([...artifactIds], D1_SINGLE_IN_CHUNK_SIZE);
    const [artsChunksRes, versionsChunksRes] = await Promise.all([
      Promise.all(
        artChunks.map((artChunk) => {
          const artPlaceholders = artChunk.map(() => "?").join(", ");
          return db
            .prepare(
              `SELECT id, content_json, sha256, current_version
               FROM w3_rich_artifacts
               WHERE org_id = ? AND id IN (${artPlaceholders})`,
            )
            .bind(orgId, ...artChunk)
            .all<{
              id: string;
              content_json: string;
              sha256: string | null;
              current_version: number;
            }>();
        }),
      ),
      Promise.all(
        artChunks.map((artChunk) => {
          const artPlaceholders = artChunk.map(() => "?").join(", ");
          return db
            .prepare(
              `SELECT artifact_id, version, content_sha256
               FROM v10_rich_artifact_versions
               WHERE org_id = ? AND artifact_id IN (${artPlaceholders})
               ORDER BY version DESC`,
            )
            .bind(orgId, ...artChunk)
            .all<{ artifact_id: string; version: number; content_sha256: string }>();
        }),
      ),
    ]);

    for (const artsRes of artsChunksRes) {
      for (const art of artsRes.results ?? []) {
        liveArtifactsById.set(art.id, art);
      }
    }
    for (const versionsRes of versionsChunksRes) {
      for (const ver of versionsRes.results ?? []) {
        if (!latestArtVersionById.has(ver.artifact_id)) {
          latestArtVersionById.set(ver.artifact_id, ver);
        }
      }
    }
  }

  const liveShaCache = new Map<string, string>();
  const getLiveArtifactSha = async (artifactId: string): Promise<string | null> => {
    const cached = liveShaCache.get(artifactId);
    if (cached !== undefined) return cached;
    const art = liveArtifactsById.get(artifactId);
    if (!art) return null;
    const sha = await computeRichArtifactContentSha256(art);
    liveShaCache.set(artifactId, sha);
    return sha;
  };

  const stalenessUpdates: D1PreparedStatement[] = [];
  const nowIso = new Date().toISOString();

  for (const node of nodes) {
    const nodePins = pinsByNodeId.get(node.id) ?? [];
    let isStale = false;
    for (const pin of nodePins) {
      if (!pin.artifact_id) continue;
      if (!pin.artifact_sha256 && pin.artifact_version === null) continue;

      const liveArt = liveArtifactsById.get(pin.artifact_id);
      const latestVer = latestArtVersionById.get(pin.artifact_id);

      if (!liveArt) {
        if (!latestVer) {
          isStale = true;
          break;
        }
        if (
          pin.artifact_sha256 &&
          pin.artifact_sha256.toLowerCase() !== latestVer.content_sha256.toLowerCase()
        ) {
          isStale = true;
          break;
        }
        if (pin.artifact_version !== null && latestVer.version !== pin.artifact_version) {
          isStale = true;
          break;
        }
        continue;
      }

      if (pin.artifact_version !== null && liveArt.current_version !== pin.artifact_version) {
        isStale = true;
        break;
      }

      if (pin.artifact_sha256) {
        const liveSha = await getLiveArtifactSha(liveArt.id);
        const matchesLive =
          liveSha !== null && pin.artifact_sha256.toLowerCase() === liveSha.toLowerCase();
        const matchesLatestVersion = Boolean(
          latestVer &&
          latestVer.version === liveArt.current_version &&
          pin.artifact_sha256.toLowerCase() === latestVer.content_sha256.toLowerCase(),
        );
        if (!matchesLive && !matchesLatestVersion) {
          isStale = true;
          break;
        }
      }
    }

    staleByNodeId.set(node.id, isStale);
    const nextFlag = isStale ? 1 : 0;
    if (nextFlag !== node.stale_provenance) {
      stalenessUpdates.push(
        db
          .prepare(
            `UPDATE v10_kg_nodes
             SET stale_provenance = ?, updated_at = ?
             WHERE org_id = ? AND id = ?`,
          )
          .bind(nextFlag, nowIso, orgId, node.id),
      );
    }
  }

  if (stalenessUpdates.length > 0) {
    await db.batch(stalenessUpdates);
  }

  return { pinsByNodeId, staleByNodeId };
}

/** Registers V10 Bi-Temporal Scoped Knowledge Graph Memory v2 routes. */
export function registerV10KnowledgeGraphRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("V10_KNOWLEDGE_GRAPH_V2_ENABLED");

  app.post("/orgs/:orgId/rooms/:roomId/kg/nodes", flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return jsonErr(c, 400, "INVALID_INPUT", "JSON object body is required.");
    }

    const kindRaw = typeof body.kind === "string" ? body.kind.trim() : "";
    if (!NODE_KIND_SET.has(kindRaw)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `kind must be one of ${V10_KG_NODE_KINDS.join(", ")}.`,
      );
    }
    const kind = kindRaw as V10KgNodeKind;

    const scopeRaw =
      body.scope_level === undefined ? "room" : String(body.scope_level).trim().toLowerCase();
    if (!SCOPE_LEVEL_SET.has(scopeRaw)) {
      return jsonErr(c, 400, "INVALID_INPUT", "scope_level must be room, department, or org.");
    }
    const scopeLevel = scopeRaw as V10KgScopeLevel;

    const writeAuth = await resolveActorWriteAuth(c.env, actor, scopeLevel);
    if (!writeAuth.allowed) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        `Insufficient privileges to write Knowledge Graph nodes at scope '${scopeLevel}'.`,
      );
    }

    const keySlug = typeof body.key_slug === "string" ? body.key_slug.trim().toLowerCase() : "";
    if (!KEY_SLUG_RE.test(keySlug)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "key_slug must match ^[a-z0-9][a-z0-9._:/-]{0,127}$.",
      );
    }

    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title || title.length > MAX_TITLE_CHARS) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `title must be between 1 and ${MAX_TITLE_CHARS} characters.`,
      );
    }

    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!content || content.length > MAX_CONTENT_CHARS) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `content must be between 1 and ${MAX_CONTENT_CHARS} characters.`,
      );
    }

    if (redactSecrets(title) !== title || redactSecrets(content) !== content) {
      return jsonErr(c, 400, "SECRET_DETECTED", "Knowledge Graph nodes must not contain secrets.");
    }

    let attributes: Record<string, unknown> = {};
    if (body.attributes !== undefined && body.attributes !== null) {
      if (typeof body.attributes !== "object" || Array.isArray(body.attributes)) {
        return jsonErr(c, 400, "INVALID_INPUT", "attributes must be a JSON object.");
      }
      attributes = redactJsonValue(body.attributes) as Record<string, unknown>;
    }
    const attributesJson = JSON.stringify(attributes);
    if (new TextEncoder().encode(attributesJson).byteLength > MAX_ATTRIBUTES_BYTES) {
      return jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "attributes exceeds maximum size.");
    }

    const classificationRaw =
      body.data_classification === undefined
        ? "internal"
        : String(body.data_classification).trim().toLowerCase();
    if (!CLASSIFICATION_SET.has(classificationRaw)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "data_classification must be public, internal, confidential, or restricted.",
      );
    }
    const dataClassification = classificationRaw as
      "public" | "internal" | "confidential" | "restricted";

    const roomCtx = await resolveRoomKgContext(c.env.DB, actor.orgId, actor.roomId);

    let targetDepartmentId: string | null = roomCtx.departmentId;
    if (scopeLevel === "department") {
      if (typeof body.department_id === "string" && body.department_id.trim().length > 0) {
        const candidateDept = body.department_id.trim();
        if (!isId(candidateDept, "dept")) {
          return jsonErr(c, 400, "INVALID_INPUT", "department_id must be a valid dept_ ID.");
        }
        if (candidateDept !== roomCtx.departmentId && !writeAuth.isOrgAdmin) {
          return jsonErr(
            c,
            403,
            "FORBIDDEN",
            "Only an org owner or admin can write Knowledge Graph nodes to a different department.",
          );
        }
        const deptExists = await c.env.DB.prepare(
          `SELECT 1 AS ok FROM departments WHERE org_id = ? AND id = ? LIMIT 1`,
        )
          .bind(actor.orgId, candidateDept)
          .first<{ ok: number }>();
        if (!deptExists) {
          return jsonErr(c, 404, "NOT_FOUND", "Department was not found.");
        }
        targetDepartmentId = candidateDept;
      }
      if (!targetDepartmentId) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "Room has no department_id; provide a valid department_id for department scope.",
        );
      }
    } else if (scopeLevel === "org") {
      targetDepartmentId = null;
    }

    const storedRoomId = scopeLevel === "room" ? actor.roomId : null;

    let validatedProvenance: {
      event_seqs: number[];
      task_id: string | null;
      artifact_id: string | null;
      artifact_version: number | null;
      artifact_sha256: string | null;
      worktree_receipt_sha256: string | null;
      research_source_id: string | null;
    } | null = null;

    if (body.provenance !== undefined && body.provenance !== null) {
      if (typeof body.provenance !== "object" || Array.isArray(body.provenance)) {
        return jsonErr(c, 400, "INVALID_INPUT", "provenance must be a JSON object.");
      }
      const p = body.provenance as Record<string, unknown>;
      const eventSeqs: number[] = [];
      if (p.event_seqs !== undefined && p.event_seqs !== null) {
        if (!Array.isArray(p.event_seqs) || p.event_seqs.length > 100) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "provenance.event_seqs must be an array (max 100).",
          );
        }
        const seenSeqs = new Set<number>();
        for (const item of p.event_seqs) {
          if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 0) {
            return jsonErr(
              c,
              400,
              "INVALID_INPUT",
              "provenance.event_seqs entries must be non-negative integers.",
            );
          }
          if (!seenSeqs.has(item)) {
            seenSeqs.add(item);
            eventSeqs.push(item);
          }
        }
        eventSeqs.sort((a, b) => a - b);
      }

      const taskId =
        typeof p.task_id === "string" && p.task_id.trim().length > 0
          ? p.task_id.trim().slice(0, 128)
          : null;
      const artifactId =
        typeof p.artifact_id === "string" && p.artifact_id.trim().length > 0
          ? p.artifact_id.trim().slice(0, 128)
          : null;
      let artifactVersion: number | null = null;
      if (p.artifact_version !== undefined && p.artifact_version !== null) {
        const v = Number(p.artifact_version);
        if (!Number.isSafeInteger(v) || v < 1) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "provenance.artifact_version must be a positive integer.",
          );
        }
        artifactVersion = v;
      }

      let artifactSha: string | null = null;
      if (p.artifact_sha256 !== undefined && p.artifact_sha256 !== null) {
        if (typeof p.artifact_sha256 !== "string" || !HEX64_RE.test(p.artifact_sha256.trim())) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "provenance.artifact_sha256 must be a 64-character hex SHA-256 digest.",
          );
        }
        artifactSha = p.artifact_sha256.trim().toLowerCase();
      }

      let worktreeReceiptSha: string | null = null;
      if (p.worktree_receipt_sha256 !== undefined && p.worktree_receipt_sha256 !== null) {
        if (
          typeof p.worktree_receipt_sha256 !== "string" ||
          !HEX64_RE.test(p.worktree_receipt_sha256.trim())
        ) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "provenance.worktree_receipt_sha256 must be a 64-character hex SHA-256 digest.",
          );
        }
        worktreeReceiptSha = p.worktree_receipt_sha256.trim().toLowerCase();
      }

      const researchSourceId =
        typeof p.research_source_id === "string" && p.research_source_id.trim().length > 0
          ? p.research_source_id.trim().slice(0, 128)
          : null;

      if (artifactId) {
        const liveArt = await c.env.DB.prepare(
          `SELECT content_json, sha256, current_version
           FROM w3_rich_artifacts
           WHERE org_id = ? AND room_id = ? AND id = ?
           LIMIT 1`,
        )
          .bind(actor.orgId, actor.roomId, artifactId)
          .first<{ content_json: string; sha256: string | null; current_version: number }>();
        if (!liveArt) {
          return jsonErr(
            c,
            404,
            "ARTIFACT_NOT_FOUND",
            "Provenance artifact was not found in this room.",
          );
        }
        if (!artifactSha) {
          artifactSha = await computeRichArtifactContentSha256(liveArt);
          if (artifactVersion === null) {
            artifactVersion = liveArt.current_version;
          }
        }
      }

      validatedProvenance = {
        event_seqs: eventSeqs,
        task_id: taskId,
        artifact_id: artifactId,
        artifact_version: artifactVersion,
        artifact_sha256: artifactSha,
        worktree_receipt_sha256: worktreeReceiptSha,
        research_source_id: researchSourceId,
      };
    }

    const effectiveCtx: RoomKgContext = {
      departmentId: targetDepartmentId ?? roomCtx.departmentId,
      agencyClientId: roomCtx.agencyClientId,
    };

    const existingNodes = await loadScopedCandidateNodes(c.env.DB, {
      orgId: actor.orgId,
      roomId: actor.roomId,
      roomCtx: effectiveCtx,
      includeInherited: true,
      includeSuperseded: false,
    });

    const nodeId = `kgn_${randomHex(16)}`;
    const nowIso = new Date().toISOString();

    const statements: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `INSERT INTO v10_kg_nodes (
           id, org_id, department_id, room_id, scope_level, kind, key_slug, title, content,
           attributes_json, data_classification, agency_client_id, status, stale_provenance,
           valid_from, valid_until, created_by_type, created_by_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, NULL, ?, ?, ?, ?)`,
      ).bind(
        nodeId,
        actor.orgId,
        targetDepartmentId,
        storedRoomId,
        scopeLevel,
        kind,
        keySlug,
        title,
        content,
        attributesJson,
        dataClassification,
        roomCtx.agencyClientId,
        nowIso,
        actor.actorType,
        actor.actorId,
        nowIso,
        nowIso,
      ),
    ];

    const detectedConflicts: V10KgConflict[] = [];
    for (const existing of existingNodes) {
      const contradiction = detectNodeContradiction(existing, {
        kind,
        key_slug: keySlug,
        title,
        content,
        attributes,
      });
      if (!contradiction) continue;

      const edgeId = `kge_${randomHex(16)}`;
      const conflictId = `kgc_${randomHex(16)}`;
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO v10_kg_edges (
             id, org_id, src_node_id, predicate, dst_node_id, confidence, metadata_json,
             valid_from, valid_until, created_by, created_at
           ) VALUES (?, ?, ?, 'contradicts', ?, 95, ?, ?, NULL, ?, ?)
           ON CONFLICT(org_id, src_node_id, predicate, dst_node_id) DO NOTHING`,
        ).bind(
          edgeId,
          actor.orgId,
          nodeId,
          existing.id,
          JSON.stringify({
            conflict_kind: contradiction.conflict_kind,
            reason: contradiction.reason,
          }),
          nowIso,
          actor.actorId,
          nowIso,
        ),
        c.env.DB.prepare(
          `INSERT INTO v10_kg_conflicts (
             id, org_id, room_id, existing_node_id, challenger_node_id, conflict_kind,
             reason, status, winning_node_id, resolution_rationale, resolved_by,
             resolved_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, NULL, NULL, ?)`,
        ).bind(
          conflictId,
          actor.orgId,
          actor.roomId,
          existing.id,
          nodeId,
          contradiction.conflict_kind,
          contradiction.reason,
          nowIso,
        ),
      );
      detectedConflicts.push({
        id: conflictId,
        org_id: actor.orgId,
        room_id: actor.roomId,
        existing_node_id: existing.id,
        challenger_node_id: nodeId,
        conflict_kind: contradiction.conflict_kind,
        reason: contradiction.reason,
        status: "open",
        winning_node_id: null,
        resolution_rationale: null,
        resolved_by: null,
        resolved_at: null,
        created_at: nowIso,
      });
    }

    let createdPin: V10KgProvenancePin | null = null;
    if (validatedProvenance) {
      const pinId = `kgp_${randomHex(16)}`;
      const pinDigest = await sha256Hex(
        canonicalizeJcs({
          org_id: actor.orgId,
          node_id: nodeId,
          room_id: actor.roomId,
          event_seqs: validatedProvenance.event_seqs,
          task_id: validatedProvenance.task_id,
          artifact_id: validatedProvenance.artifact_id,
          artifact_version: validatedProvenance.artifact_version,
          artifact_sha256: validatedProvenance.artifact_sha256,
          worktree_receipt_sha256: validatedProvenance.worktree_receipt_sha256,
          research_source_id: validatedProvenance.research_source_id,
        }),
      );

      statements.push(
        c.env.DB.prepare(
          `INSERT INTO v10_kg_provenance_pins (
             id, org_id, node_id, room_id, event_seqs_json, task_id, artifact_id,
             artifact_version, artifact_sha256, worktree_receipt_sha256,
             research_source_id, pin_digest_sha256, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          pinId,
          actor.orgId,
          nodeId,
          actor.roomId,
          JSON.stringify(validatedProvenance.event_seqs),
          validatedProvenance.task_id,
          validatedProvenance.artifact_id,
          validatedProvenance.artifact_version,
          validatedProvenance.artifact_sha256,
          validatedProvenance.worktree_receipt_sha256,
          validatedProvenance.research_source_id,
          pinDigest,
          nowIso,
        ),
      );
      createdPin = {
        id: pinId,
        org_id: actor.orgId,
        node_id: nodeId,
        room_id: actor.roomId,
        event_seqs: validatedProvenance.event_seqs,
        task_id: validatedProvenance.task_id,
        artifact_id: validatedProvenance.artifact_id,
        artifact_version: validatedProvenance.artifact_version,
        artifact_sha256: validatedProvenance.artifact_sha256,
        worktree_receipt_sha256: validatedProvenance.worktree_receipt_sha256,
        research_source_id: validatedProvenance.research_source_id,
        pin_digest_sha256: pinDigest,
        created_at: nowIso,
      };
    }

    await c.env.DB.batch(statements);
    await recordRoomActivity(c.env.DB, actor, "kg.node.created", nodeId);

    const createdNode: V10KgNode = {
      id: nodeId,
      org_id: actor.orgId,
      department_id: targetDepartmentId,
      room_id: storedRoomId,
      scope_level: scopeLevel,
      kind,
      key_slug: keySlug,
      title,
      content,
      attributes,
      data_classification: dataClassification,
      agency_client_id: roomCtx.agencyClientId,
      status: "active",
      stale_provenance: false,
      valid_from: nowIso,
      valid_until: null,
      created_by_type: actor.actorType,
      created_by_id: actor.actorId,
      created_at: nowIso,
      updated_at: nowIso,
      provenance_pins: createdPin ? [createdPin] : [],
    };

    return c.json(
      {
        node: createdNode,
        detected_conflicts: detectedConflicts,
        ...(createdPin ? { provenance_pin: createdPin } : {}),
      },
      201,
    );
  });

  app.post("/orgs/:orgId/rooms/:roomId/kg/edges", flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return jsonErr(c, 400, "INVALID_INPUT", "JSON object body is required.");
    }

    const srcNodeId = typeof body.src_node_id === "string" ? body.src_node_id.trim() : "";
    const dstNodeId = typeof body.dst_node_id === "string" ? body.dst_node_id.trim() : "";
    const predicateRaw = typeof body.predicate === "string" ? body.predicate.trim() : "";

    if (!NODE_ID_RE.test(srcNodeId) || !NODE_ID_RE.test(dstNodeId)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "src_node_id and dst_node_id must be valid kgn_ IDs.",
      );
    }
    if (srcNodeId === dstNodeId) {
      return jsonErr(c, 400, "INVALID_INPUT", "Self-referential edges are not allowed.");
    }
    if (!EDGE_PREDICATE_SET.has(predicateRaw)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `predicate must be one of ${V10_KG_EDGE_PREDICATES.join(", ")}.`,
      );
    }
    const predicate = predicateRaw as V10KgEdgePredicate;

    let confidence = 100;
    if (body.confidence !== undefined && body.confidence !== null) {
      const parsed = Number(body.confidence);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
        return jsonErr(c, 400, "INVALID_INPUT", "confidence must be an integer between 1 and 100.");
      }
      confidence = parsed;
    }

    let metadata: Record<string, unknown> = {};
    if (body.metadata !== undefined && body.metadata !== null) {
      if (typeof body.metadata !== "object" || Array.isArray(body.metadata)) {
        return jsonErr(c, 400, "INVALID_INPUT", "metadata must be a JSON object.");
      }
      metadata = redactJsonValue(body.metadata) as Record<string, unknown>;
    }
    const metadataJson = JSON.stringify(metadata);
    if (new TextEncoder().encode(metadataJson).byteLength > MAX_ATTRIBUTES_BYTES) {
      return jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "metadata exceeds maximum size.");
    }

    const [roomCtx, nodesRes] = await Promise.all([
      resolveRoomKgContext(c.env.DB, actor.orgId, actor.roomId),
      c.env.DB.prepare(
        `SELECT id, org_id, department_id, room_id, scope_level, kind, key_slug, title,
                content, attributes_json, data_classification, agency_client_id, status,
                stale_provenance, valid_from, valid_until, created_by_type, created_by_id,
                created_at, updated_at
         FROM v10_kg_nodes
         WHERE org_id = ? AND id IN (?, ?)`,
      )
        .bind(actor.orgId, srcNodeId, dstNodeId)
        .all<KgNodeRow>(),
    ]);

    const nodeById = new Map((nodesRes.results ?? []).map((n) => [n.id, n]));
    const srcNode = nodeById.get(srcNodeId);
    const dstNode = nodeById.get(dstNodeId);

    if (
      !srcNode ||
      !dstNode ||
      !isNodeVisibleInRoomScope(srcNode, actor.roomId, roomCtx, true) ||
      !isNodeVisibleInRoomScope(dstNode, actor.roomId, roomCtx, true)
    ) {
      return jsonErr(c, 404, "NOT_FOUND", "One or both Knowledge Graph nodes were not found.");
    }

    if (
      predicate === "supersedes" &&
      !(await canActorWriteScope(c.env, actor, dstNode.scope_level))
    ) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        `Insufficient privileges to supersede a '${dstNode.scope_level}'-scoped node.`,
      );
    }

    const edgeId = `kge_${randomHex(16)}`;
    const nowIso = new Date().toISOString();
    const statements: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `INSERT INTO v10_kg_edges (
           id, org_id, src_node_id, predicate, dst_node_id, confidence, metadata_json,
           valid_from, valid_until, created_by, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      ).bind(
        edgeId,
        actor.orgId,
        srcNodeId,
        predicate,
        dstNodeId,
        confidence,
        metadataJson,
        nowIso,
        actor.actorId,
        nowIso,
      ),
    ];

    if (predicate === "supersedes") {
      statements.push(
        c.env.DB.prepare(
          `UPDATE v10_kg_nodes
           SET status = 'superseded', valid_until = ?, updated_at = ?
           WHERE org_id = ? AND id = ?`,
        ).bind(nowIso, nowIso, actor.orgId, dstNodeId),
      );
    }

    try {
      await c.env.DB.batch(statements);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint failed/i.test(msg)) {
        return jsonErr(c, 409, "EDGE_ALREADY_EXISTS", "This Knowledge Graph edge already exists.");
      }
      throw err;
    }

    await recordRoomActivity(c.env.DB, actor, "kg.edge.created", edgeId);

    const edge: V10KgEdge = {
      id: edgeId,
      org_id: actor.orgId,
      src_node_id: srcNodeId,
      predicate,
      dst_node_id: dstNodeId,
      confidence,
      metadata,
      valid_from: nowIso,
      valid_until: null,
      created_by: actor.actorId,
      created_at: nowIso,
    };

    return c.json({ edge }, 201);
  });

  app.get("/orgs/:orgId/rooms/:roomId/kg/query", flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const rawQ = c.req.query("q") ?? "";
    if (rawQ.length > MAX_QUERY_CHARS || rawQ.includes("\0")) {
      return jsonErr(c, 400, "INVALID_INPUT", `q must be at most ${MAX_QUERY_CHARS} characters.`);
    }

    const rawKind = c.req.query("kind");
    let kindFilter: V10KgNodeKind | undefined;
    if (rawKind !== undefined && rawKind.trim().length > 0) {
      const trimmed = rawKind.trim();
      if (!NODE_KIND_SET.has(trimmed)) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `kind must be one of ${V10_KG_NODE_KINDS.join(", ")}.`,
        );
      }
      kindFilter = trimmed as V10KgNodeKind;
    }

    const rawInherited = (c.req.query("include_inherited") ?? "1").trim().toLowerCase();
    const includeInherited = rawInherited !== "0" && rawInherited !== "false";

    const rawSuperseded = (c.req.query("include_superseded") ?? "0").trim().toLowerCase();
    const includeSuperseded = rawSuperseded === "1" || rawSuperseded === "true";

    const rawHops = (c.req.query("hops") ?? "1").trim();
    if (!/^[0-2]$/.test(rawHops)) {
      return jsonErr(c, 400, "INVALID_INPUT", "hops must be 0, 1, or 2.");
    }
    const maxHops = Number(rawHops);

    const rawLimit = (c.req.query("limit") ?? "50").trim();
    if (!/^\d+$/.test(rawLimit)) {
      return jsonErr(c, 400, "INVALID_INPUT", "limit must be a positive integer.");
    }
    const limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return jsonErr(c, 400, "INVALID_INPUT", "limit must be between 1 and 100.");
    }

    const roomCtx = await resolveRoomKgContext(c.env.DB, actor.orgId, actor.roomId);
    const candidateNodes = await loadScopedCandidateNodes(c.env.DB, {
      orgId: actor.orgId,
      roomId: actor.roomId,
      roomCtx,
      includeInherited,
      includeSuperseded,
      kind: kindFilter,
    });

    const scoredSeeds = candidateNodes
      .map((node) => {
        const res = scoreNodeRelevance(node, rawQ);
        return { node, matched: res.matched, score: res.score };
      })
      .filter((entry) => entry.matched)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (b.node.updated_at !== a.node.updated_at) {
          return b.node.updated_at > a.node.updated_at ? 1 : -1;
        }
        return a.node.id < b.node.id ? -1 : 1;
      })
      .slice(0, limit);

    const nodeMap = new Map<string, KgNodeRow>();
    const hopByNodeId = new Map<string, number>();
    const scoreByNodeId = new Map<string, number>();

    for (const item of scoredSeeds) {
      nodeMap.set(item.node.id, item.node);
      hopByNodeId.set(item.node.id, 0);
      scoreByNodeId.set(item.node.id, item.score);
    }

    const collectedEdges = new Map<string, KgEdgeRow>();
    let frontier = [...nodeMap.keys()];

    for (let hop = 1; hop <= maxHops && frontier.length > 0; hop += 1) {
      const edgeChunkResults = await Promise.all(
        chunkArray(frontier, D1_DUAL_IN_CHUNK_SIZE).map((frontierChunk) => {
          const placeholders = frontierChunk.map(() => "?").join(", ");
          return c.env.DB.prepare(
            `SELECT id, org_id, src_node_id, predicate, dst_node_id, confidence, metadata_json,
                    valid_from, valid_until, created_by, created_at
             FROM v10_kg_edges
             WHERE org_id = ?
               AND (src_node_id IN (${placeholders}) OR dst_node_id IN (${placeholders}))
             ORDER BY created_at DESC
             LIMIT 500`,
          )
            .bind(actor.orgId, ...frontierChunk, ...frontierChunk)
            .all<KgEdgeRow>();
        }),
      );

      const hopEdgeMap = new Map<string, KgEdgeRow>();
      for (const edgesRes of edgeChunkResults) {
        for (const edge of edgesRes.results ?? []) {
          hopEdgeMap.set(edge.id, edge);
        }
      }
      const hopEdges = [...hopEdgeMap.values()].sort((a, b) => {
        if (b.created_at !== a.created_at) return b.created_at > a.created_at ? 1 : -1;
        return a.id < b.id ? -1 : 1;
      });
      const missingNeighborIds = new Set<string>();
      for (const edge of hopEdges) {
        if (!nodeMap.has(edge.src_node_id)) missingNeighborIds.add(edge.src_node_id);
        if (!nodeMap.has(edge.dst_node_id)) missingNeighborIds.add(edge.dst_node_id);
      }

      const nextFrontier: string[] = [];
      if (missingNeighborIds.size > 0) {
        const neighborChunkResults = await Promise.all(
          chunkArray([...missingNeighborIds], D1_SINGLE_IN_CHUNK_SIZE).map((missingChunk) => {
            const missingPlaceholders = missingChunk.map(() => "?").join(", ");
            return c.env.DB.prepare(
              `SELECT id, org_id, department_id, room_id, scope_level, kind, key_slug, title,
                      content, attributes_json, data_classification, agency_client_id, status,
                      stale_provenance, valid_from, valid_until, created_by_type, created_by_id,
                      created_at, updated_at
               FROM v10_kg_nodes
               WHERE org_id = ? AND id IN (${missingPlaceholders})`,
            )
              .bind(actor.orgId, ...missingChunk)
              .all<KgNodeRow>();
          }),
        );

        for (const neighborRes of neighborChunkResults) {
          for (const neighbor of neighborRes.results ?? []) {
            if (!isNodeVisibleInRoomScope(neighbor, actor.roomId, roomCtx, includeInherited)) {
              continue;
            }
            if (
              !includeSuperseded &&
              neighbor.status !== "active" &&
              neighbor.status !== "disputed"
            ) {
              continue;
            }
            if (kindFilter && neighbor.kind !== kindFilter) {
              continue;
            }
            if (!nodeMap.has(neighbor.id)) {
              nodeMap.set(neighbor.id, neighbor);
              hopByNodeId.set(neighbor.id, hop);
              scoreByNodeId.set(
                neighbor.id,
                Math.max(1, (KIND_PRIORITY_SCORE[neighbor.kind] ?? 1) - hop),
              );
              nextFrontier.push(neighbor.id);
            }
          }
        }
      }

      for (const edge of hopEdges) {
        if (nodeMap.has(edge.src_node_id) && nodeMap.has(edge.dst_node_id)) {
          collectedEdges.set(edge.id, edge);
        }
      }

      frontier = nextFrontier;
    }

    const finalNodes = [...nodeMap.values()];
    const { pinsByNodeId, staleByNodeId } = await hydrateProvenanceAndStaleness(
      c.env.DB,
      actor.orgId,
      finalNodes,
    );

    const visibleNodeIds = finalNodes.map((n) => n.id);
    let openConflicts: V10KgConflict[] = [];
    if (visibleNodeIds.length > 0) {
      const existingFilter = buildNodeVisibilitySqlFilter("e", actor.roomId, roomCtx, true);
      const challengerFilter = buildNodeVisibilitySqlFilter("ch", actor.roomId, roomCtx, true);
      const conflictChunkResults = await Promise.all(
        chunkArray(visibleNodeIds, D1_DUAL_IN_CHUNK_SIZE).map((idChunk) => {
          const idPlaceholders = idChunk.map(() => "?").join(", ");
          return c.env.DB.prepare(
            `SELECT c.id, c.org_id, c.room_id, c.existing_node_id, c.challenger_node_id,
                    c.conflict_kind, c.reason, c.status, c.winning_node_id,
                    c.resolution_rationale, c.resolved_by, c.resolved_at, c.created_at,
                    e.scope_level AS existing_scope_level,
                    e.room_id AS existing_room_id,
                    e.department_id AS existing_department_id,
                    e.agency_client_id AS existing_agency_client_id,
                    ch.scope_level AS challenger_scope_level,
                    ch.room_id AS challenger_room_id,
                    ch.department_id AS challenger_department_id,
                    ch.agency_client_id AS challenger_agency_client_id
             FROM v10_kg_conflicts c
             JOIN v10_kg_nodes e ON e.id = c.existing_node_id AND e.org_id = c.org_id
             JOIN v10_kg_nodes ch ON ch.id = c.challenger_node_id AND ch.org_id = c.org_id
             WHERE c.org_id = ?
               AND c.status = 'open'
               AND (${existingFilter.sql})
               AND (${challengerFilter.sql})
               AND (c.existing_node_id IN (${idPlaceholders}) OR c.challenger_node_id IN (${idPlaceholders}))
             ORDER BY c.created_at DESC
             LIMIT 200`,
          )
            .bind(
              actor.orgId,
              ...existingFilter.binds,
              ...challengerFilter.binds,
              ...idChunk,
              ...idChunk,
            )
            .all<ConflictWithScopeRow>();
        }),
      );

      const dedupedConflicts = new Map<string, ConflictWithScopeRow>();
      for (const conflictsRes of conflictChunkResults) {
        for (const row of conflictsRes.results ?? []) {
          if (isConflictVisibleInRoomScope(row, actor.roomId, roomCtx, true)) {
            dedupedConflicts.set(row.id, row);
          }
        }
      }
      openConflicts = [...dedupedConflicts.values()]
        .sort((a, b) => {
          if (b.created_at !== a.created_at) return b.created_at > a.created_at ? 1 : -1;
          return a.id < b.id ? -1 : 1;
        })
        .slice(0, 200)
        .map(serializeConflict);
    }

    const serializedNodes = finalNodes.map((node) =>
      serializeNode(node, {
        staleOverride: staleByNodeId.get(node.id) ?? node.stale_provenance === 1,
        provenancePins: pinsByNodeId.get(node.id) ?? [],
        hop: hopByNodeId.get(node.id) ?? 0,
        relevanceScore: scoreByNodeId.get(node.id) ?? 0,
      }),
    );

    return c.json({
      nodes: serializedNodes,
      edges: [...collectedEdges.values()].map(serializeEdge),
      conflicts: openConflicts,
    });
  });

  app.get("/orgs/:orgId/rooms/:roomId/kg/conflicts", flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const statusParam = (c.req.query("status") ?? "open").trim().toLowerCase();
    if (!CONFLICT_STATUS_FILTERS.has(statusParam)) {
      return jsonErr(c, 400, "INVALID_INPUT", "status must be open, resolved, dismissed, or all.");
    }

    const roomCtx = await resolveRoomKgContext(c.env.DB, actor.orgId, actor.roomId);
    const existingFilter = buildNodeVisibilitySqlFilter("e", actor.roomId, roomCtx, true);
    const challengerFilter = buildNodeVisibilitySqlFilter("ch", actor.roomId, roomCtx, true);
    const conditions: string[] = [
      "c.org_id = ?",
      `(${existingFilter.sql})`,
      `(${challengerFilter.sql})`,
    ];
    const binds: Array<string> = [actor.orgId, ...existingFilter.binds, ...challengerFilter.binds];
    if (statusParam !== "all") {
      conditions.push("c.status = ?");
      binds.push(statusParam);
    }

    const res = await c.env.DB.prepare(
      `SELECT c.id, c.org_id, c.room_id, c.existing_node_id, c.challenger_node_id,
              c.conflict_kind, c.reason, c.status, c.winning_node_id,
              c.resolution_rationale, c.resolved_by, c.resolved_at, c.created_at,
              e.scope_level AS existing_scope_level,
              e.room_id AS existing_room_id,
              e.department_id AS existing_department_id,
              e.agency_client_id AS existing_agency_client_id,
              ch.scope_level AS challenger_scope_level,
              ch.room_id AS challenger_room_id,
              ch.department_id AS challenger_department_id,
              ch.agency_client_id AS challenger_agency_client_id
       FROM v10_kg_conflicts c
       JOIN v10_kg_nodes e ON e.id = c.existing_node_id AND e.org_id = c.org_id
       JOIN v10_kg_nodes ch ON ch.id = c.challenger_node_id AND ch.org_id = c.org_id
       WHERE ${conditions.join(" AND ")}
       ORDER BY c.created_at DESC
       LIMIT 200`,
    )
      .bind(...binds)
      .all<ConflictWithScopeRow>();

    const visibleConflicts = (res.results ?? [])
      .filter((row) => isConflictVisibleInRoomScope(row, actor.roomId, roomCtx, true))
      .map(serializeConflict);

    return c.json({ conflicts: visibleConflicts });
  });

  app.post("/orgs/:orgId/rooms/:roomId/kg/conflicts/:conflictId/resolve", flag, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    if (await isOrgAbuseLocked(c.env.DB, actor.orgId)) {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const conflictId = c.req.param("conflictId");
    if (!CONFLICT_ID_RE.test(conflictId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Knowledge Graph conflict was not found.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return jsonErr(c, 400, "INVALID_INPUT", "JSON object body is required.");
    }

    const winningNodeId =
      typeof body.winning_node_id === "string" ? body.winning_node_id.trim() : "";
    const rationale = typeof body.rationale === "string" ? body.rationale.trim() : "";

    if (!NODE_ID_RE.test(winningNodeId)) {
      return jsonErr(c, 400, "INVALID_INPUT", "winning_node_id must be a valid kgn_ ID.");
    }
    if (!rationale || rationale.length > MAX_RATIONALE_CHARS) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `rationale must be between 1 and ${MAX_RATIONALE_CHARS} characters.`,
      );
    }
    if (redactSecrets(rationale) !== rationale) {
      return jsonErr(c, 400, "SECRET_DETECTED", "rationale must not contain secrets.");
    }

    const [roomCtx, conflictRow] = await Promise.all([
      resolveRoomKgContext(c.env.DB, actor.orgId, actor.roomId),
      c.env.DB.prepare(
        `SELECT c.id, c.org_id, c.room_id, c.existing_node_id, c.challenger_node_id,
                c.conflict_kind, c.reason, c.status, c.winning_node_id,
                c.resolution_rationale, c.resolved_by, c.resolved_at, c.created_at,
                e.scope_level AS existing_scope_level,
                e.room_id AS existing_room_id,
                e.department_id AS existing_department_id,
                e.agency_client_id AS existing_agency_client_id,
                ch.scope_level AS challenger_scope_level,
                ch.room_id AS challenger_room_id,
                ch.department_id AS challenger_department_id,
                ch.agency_client_id AS challenger_agency_client_id
         FROM v10_kg_conflicts c
         JOIN v10_kg_nodes e ON e.id = c.existing_node_id AND e.org_id = c.org_id
         JOIN v10_kg_nodes ch ON ch.id = c.challenger_node_id AND ch.org_id = c.org_id
         WHERE c.org_id = ? AND c.id = ?
         LIMIT 1`,
      )
        .bind(actor.orgId, conflictId)
        .first<
          KgConflictRow & {
            existing_scope_level: V10KgScopeLevel;
            existing_room_id: string | null;
            existing_department_id: string | null;
            existing_agency_client_id: string | null;
            challenger_scope_level: V10KgScopeLevel;
            challenger_room_id: string | null;
            challenger_department_id: string | null;
            challenger_agency_client_id: string | null;
          }
        >(),
    ]);

    if (!conflictRow) {
      return jsonErr(c, 404, "NOT_FOUND", "Knowledge Graph conflict was not found.");
    }

    const existingVisible = isNodeVisibleInRoomScope(
      {
        scope_level: conflictRow.existing_scope_level,
        room_id: conflictRow.existing_room_id,
        department_id: conflictRow.existing_department_id,
        agency_client_id: conflictRow.existing_agency_client_id,
      },
      actor.roomId,
      roomCtx,
      true,
    );
    const challengerVisible = isNodeVisibleInRoomScope(
      {
        scope_level: conflictRow.challenger_scope_level,
        room_id: conflictRow.challenger_room_id,
        department_id: conflictRow.challenger_department_id,
        agency_client_id: conflictRow.challenger_agency_client_id,
      },
      actor.roomId,
      roomCtx,
      true,
    );
    if (!existingVisible || !challengerVisible) {
      return jsonErr(c, 404, "NOT_FOUND", "Knowledge Graph conflict was not found.");
    }

    const involvesOrgScope =
      conflictRow.existing_scope_level === "org" || conflictRow.challenger_scope_level === "org";
    if (!(await canActorResolveConflict(c.env, actor, involvesOrgScope))) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        involvesOrgScope
          ? "Only an org owner or admin can resolve conflicts involving org-scoped nodes."
          : "Only a human manager (owner/approver/admin) can resolve Knowledge Graph conflicts.",
      );
    }

    if (conflictRow.status !== "open") {
      return jsonErr(
        c,
        409,
        "CONFLICT_ALREADY_RESOLVED",
        `Conflict is already ${conflictRow.status}.`,
      );
    }

    if (
      winningNodeId !== conflictRow.existing_node_id &&
      winningNodeId !== conflictRow.challenger_node_id
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "winning_node_id must be either existing_node_id or challenger_node_id.",
      );
    }

    const losingNodeId =
      winningNodeId === conflictRow.existing_node_id
        ? conflictRow.challenger_node_id
        : conflictRow.existing_node_id;

    const nowIso = new Date().toISOString();
    const supersedesEdgeId = `kge_${randomHex(16)}`;

    const claimed = await c.env.DB.prepare(
      `UPDATE v10_kg_conflicts
       SET status = 'resolved',
           winning_node_id = ?,
           resolution_rationale = ?,
           resolved_by = ?,
           resolved_at = ?
       WHERE id = ? AND org_id = ? AND status = 'open'
       RETURNING id`,
    )
      .bind(winningNodeId, rationale, actor.actorId, nowIso, conflictId, actor.orgId)
      .first<{ id: string }>();

    if (!claimed) {
      return jsonErr(
        c,
        409,
        "CONFLICT_ALREADY_RESOLVED",
        "Conflict has already been resolved or is no longer open.",
      );
    }

    try {
      await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE v10_kg_nodes
           SET status = 'superseded', valid_until = ?, updated_at = ?
           WHERE org_id = ? AND id = ?`,
        ).bind(nowIso, nowIso, actor.orgId, losingNodeId),
        c.env.DB.prepare(
          `UPDATE v10_kg_nodes
           SET status = 'active', valid_until = NULL, updated_at = ?
           WHERE org_id = ? AND id = ?`,
        ).bind(nowIso, actor.orgId, winningNodeId),
        c.env.DB.prepare(
          `INSERT INTO v10_kg_edges (
             id, org_id, src_node_id, predicate, dst_node_id, confidence, metadata_json,
             valid_from, valid_until, created_by, created_at
           ) VALUES (?, ?, ?, 'supersedes', ?, 100, ?, ?, NULL, ?, ?)
           ON CONFLICT(org_id, src_node_id, predicate, dst_node_id)
           DO UPDATE SET valid_from = excluded.valid_from,
                         valid_until = NULL,
                         metadata_json = excluded.metadata_json`,
        ).bind(
          supersedesEdgeId,
          actor.orgId,
          winningNodeId,
          losingNodeId,
          JSON.stringify({ conflict_id: conflictId, rationale }),
          nowIso,
          actor.actorId,
          nowIso,
        ),
      ]);
    } catch (err) {
      await c.env.DB.prepare(
        `UPDATE v10_kg_conflicts
         SET status = 'open',
             winning_node_id = NULL,
             resolution_rationale = NULL,
             resolved_by = NULL,
             resolved_at = NULL
         WHERE id = ? AND org_id = ? AND status = 'resolved' AND resolved_at = ? AND resolved_by = ?`,
      )
        .bind(conflictId, actor.orgId, nowIso, actor.actorId)
        .run()
        .catch(() => null);
      throw err;
    }

    await recordRoomActivity(c.env.DB, actor, "kg.conflict.resolved", conflictId);
    await appendImmutableAuditEvent(
      c.env.DB,
      {
        orgId: actor.orgId,
        actorType: "human",
        actorId: actor.actorId,
        category: "task.approval",
        action: "kg.conflict.resolved",
        targetType: "kg_conflict",
        targetId: conflictId,
        metadata: {
          room_id: actor.roomId,
          winning_node_id: winningNodeId,
          superseded_node_id: losingNodeId,
          rationale,
        },
      },
      { auditChainKey: resolveAuditChainKey(c.env, false) },
    );

    const resolvedConflict: V10KgConflict = {
      ...serializeConflict(conflictRow),
      status: "resolved",
      winning_node_id: winningNodeId,
      resolution_rationale: rationale,
      resolved_by: actor.actorId,
      resolved_at: nowIso,
    };

    return c.json({
      conflict: resolvedConflict,
      winning_node_id: winningNodeId,
      superseded_node_id: losingNodeId,
    });
  });
}
