/**
 * V14-019 — 3-Tier Living Memory Engine & Auto-Lesson Extractor.
 *
 * Tiers:
 * - Tier 1: `agent_working_state` short-term working scratchpad per `(org, room, employee, task)`.
 * - Tier 2: Room shared `room_memory` + Knowledge Graph (via `w2-memory-search.ts`).
 * - Tier 3: `agent_memories` + `agent_memories_fts` (trigram FTS5 supporting EN / VI / JA)
 *   with hybrid lexical + confidence + recency ranking, automatic lesson extraction on
 *   `task.completed` / `review.recorded`, and automatic compaction preserving `source_seq` refs.
 */
import { isId, redactSecrets, type DomainEvent } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { resolveHttpPrincipal } from "./http-principal";
import { makeG2Id, readJsonObj } from "./push-queue";
import { roomAccess } from "./room-access";
import { isV7GatewayEnabled } from "./v7-flag";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type ApiCtx = Context<EnvVars>;

export const AGENT_MEMORY_KINDS = ["episodic", "procedural", "preference", "working"] as const;
export type AgentMemoryKind = (typeof AGENT_MEMORY_KINDS)[number];

const KIND_SET = new Set<string>(AGENT_MEMORY_KINDS);
const MAX_TITLE_CHARS = 200;
const MAX_CONTENT_CHARS = 4_000;
const MAX_SCRATCHPAD_CHARS = 8_000;
const DEFAULT_COMPACT_MAX_ACTIVE = 40;

function stableMemoryId(prefix: string, parts: readonly string[]): string {
  let hash = 2166136261;
  for (const part of parts) {
    for (const byte of new TextEncoder().encode(part)) {
      hash ^= byte;
      hash = Math.imul(hash, 16777619);
    }
    hash ^= 0;
    hash = Math.imul(hash, 16777619);
  }
  return `${prefix}_${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export interface AgentMemoryRecord {
  id: string;
  org_id: string;
  employee_id: string;
  room_id: string | null;
  kind: AgentMemoryKind;
  title: string;
  content_md: string;
  source_seq: number | null;
  source_task_id: string | null;
  confidence: number;
  status: "active" | "archived";
  created_at: string;
  updated_at: string;
  score?: number;
}

export interface AgentWorkingStateRecord {
  org_id: string;
  room_id: string;
  employee_id: string;
  task_id: string;
  scratchpad_md: string;
  checklist: string[];
  last_tool_summary: string | null;
  updated_at: string;
}

export interface CreateAgentMemoryInput {
  orgId: string;
  employeeId: string;
  roomId?: string | null;
  kind?: AgentMemoryKind;
  title: string;
  contentMd: string;
  sourceSeq?: number | null;
  sourceTaskId?: string | null;
  confidence?: number;
  deterministicId?: string;
}

export interface SearchAgentMemoriesInput {
  orgId: string;
  employeeId: string;
  roomId?: string | null;
  q?: string;
  contextHint?: string;
  kind?: AgentMemoryKind;
  includeArchived?: boolean;
  onlyActiveMemberRooms?: boolean;
  limit?: number;
}

function tokenizeMultilingual(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.normalize("NFKC").toLowerCase();
  // Latin / Vietnamese words (>= 2 letters/digits)
  for (const m of lower.matchAll(/[\p{L}\p{N}_-]{2,}/gu)) {
    tokens.add(m[0]);
  }
  // CJK character bigrams for Japanese/Chinese matching without spaces
  const cjkRuns = lower.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{2,}/gu) ?? [];
  for (const run of cjkRuns) {
    const chars = [...run];
    for (let i = 0; i < chars.length - 1; i += 1) {
      tokens.add(`${chars[i]}${chars[i + 1]}`);
    }
  }
  return tokens;
}

function computeHybridScore(
  row: AgentMemoryRecord,
  queryTokens: ReadonlySet<string>,
  nowMs: number,
  ftsMatched: boolean,
): number {
  const confidence = Math.max(0, Math.min(1, Number(row.confidence ?? 0.8)));
  const updatedMs = Date.parse(row.updated_at);
  const ageDays = Number.isFinite(updatedMs) ? Math.max(0, (nowMs - updatedMs) / 86_400_000) : 30;
  const recency = 1 / (1 + ageDays / 14);
  const kindBoost = row.kind === "procedural" || row.kind === "preference" ? 0.1 : 0;

  let lexical = ftsMatched ? 0.65 : 0;
  if (queryTokens.size > 0) {
    const docTokens = tokenizeMultilingual(`${row.title} ${row.content_md}`);
    if (docTokens.size > 0) {
      let overlap = 0;
      for (const tok of queryTokens) {
        if (docTokens.has(tok)) overlap += 1;
      }
      const ratio = overlap / Math.min(queryTokens.size, 12);
      lexical = Math.max(lexical, Math.min(1, ratio));
    }
  }
  return Number((lexical * 0.55 + confidence * 0.25 + recency * 0.2 + kindBoost).toFixed(4));
}

/** Creates an active Agent Memory entry with secret redaction & bounds validation. */
export async function createAgentMemory(
  db: D1Database,
  input: CreateAgentMemoryInput,
): Promise<AgentMemoryRecord> {
  const id = input.deterministicId ?? makeG2Id("mem");
  const kind: AgentMemoryKind = input.kind && KIND_SET.has(input.kind) ? input.kind : "episodic";
  const title = redactSecrets(input.title.trim()).slice(0, MAX_TITLE_CHARS) || "Untitled lesson";
  const contentMd = redactSecrets(input.contentMd.trim()).slice(0, MAX_CONTENT_CHARS);
  const confidence = Math.max(
    0,
    Math.min(1, Number.isFinite(input.confidence ?? 0.8) ? (input.confidence ?? 0.8) : 0.8),
  );
  const nowIso = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO agent_memories (
         id, org_id, employee_id, room_id, kind, title, content_md,
         source_seq, source_task_id, confidence, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         content_md = excluded.content_md,
         confidence = excluded.confidence,
         status = 'active',
         updated_at = excluded.updated_at`,
    )
    .bind(
      id,
      input.orgId,
      input.employeeId,
      input.roomId ?? null,
      kind,
      title,
      contentMd,
      input.sourceSeq ?? null,
      input.sourceTaskId ?? null,
      confidence,
      nowIso,
      nowIso,
    )
    .run();

  return {
    id,
    org_id: input.orgId,
    employee_id: input.employeeId,
    room_id: input.roomId ?? null,
    kind,
    title,
    content_md: contentMd,
    source_seq: input.sourceSeq ?? null,
    source_task_id: input.sourceTaskId ?? null,
    confidence,
    status: "active",
    created_at: nowIso,
    updated_at: nowIso,
  };
}

/**
 * Hybrid search across an agent's memories (FTS5 trigram for EN/VI/JA + LIKE fallback +
 * salience re-ranking across lexical overlap, confidence, kind boost, and recency).
 */
export async function searchAgentMemories(
  db: D1Database,
  input: SearchAgentMemoriesInput,
): Promise<AgentMemoryRecord[]> {
  const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 10)));
  const conditions = ["m.org_id = ?", "m.employee_id = ?"];
  const binds: Array<string | number> = [input.orgId, input.employeeId];

  if (!input.includeArchived) {
    conditions.push("m.status = 'active'");
  }
  if (input.roomId) {
    // Include room-specific AND org-wide (room_id IS NULL) procedural/preference memories.
    conditions.push("(m.room_id = ? OR m.room_id IS NULL)");
    binds.push(input.roomId);
  } else if (input.onlyActiveMemberRooms) {
    // Unpinned searches may only return org-wide memories or memories tied to rooms the agent is actively in.
    conditions.push(
      "(m.room_id IS NULL OR EXISTS (SELECT 1 FROM room_memberships rm JOIN rooms r ON r.org_id = rm.org_id AND r.id = rm.room_id WHERE rm.org_id = m.org_id AND rm.room_id = m.room_id AND rm.employee_id = m.employee_id AND rm.status = 'active' AND r.status = 'active'))",
    );
  }
  if (input.kind && KIND_SET.has(input.kind)) {
    conditions.push("m.kind = ?");
    binds.push(input.kind);
  }

  const term = input.q?.trim() ?? "";
  let ftsMatched = false;
  if (term.length > 0) {
    if ([...term].length >= 3) {
      ftsMatched = true;
      const ftsQuery = `"${term.replaceAll('"', '""')}"`;
      if (input.includeArchived) {
        // FTS5 trigger only indexes active rows; include archived matches via LIKE fallback.
        const escaped = term.replace(/[!%_]/g, "!$&");
        conditions.push(
          "(m.rowid IN (SELECT rowid FROM agent_memories_fts WHERE agent_memories_fts MATCH ?) OR (m.status = 'archived' AND (m.title LIKE ? ESCAPE '!' OR m.content_md LIKE ? ESCAPE '!')))",
        );
        binds.push(ftsQuery, `%${escaped}%`, `%${escaped}%`);
      } else {
        conditions.push(
          "m.rowid IN (SELECT rowid FROM agent_memories_fts WHERE agent_memories_fts MATCH ?)",
        );
        binds.push(ftsQuery);
      }
    } else {
      const escaped = term.replace(/[!%_]/g, "!$&");
      conditions.push("(m.title LIKE ? ESCAPE '!' OR m.content_md LIKE ? ESCAPE '!')");
      binds.push(`%${escaped}%`, `%${escaped}%`);
    }
  }

  const fetchLimit = Math.min(100, Math.max(limit * 4, 25));
  binds.push(fetchLimit);

  const res = await db
    .prepare(
      `SELECT m.id, m.org_id, m.employee_id, m.room_id, m.kind, m.title, m.content_md,
              m.source_seq, m.source_task_id, m.confidence, m.status, m.created_at, m.updated_at
       FROM agent_memories m
       WHERE ${conditions.join(" AND ")}
       ORDER BY m.updated_at DESC, m.rowid DESC
       LIMIT ?`,
    )
    .bind(...binds)
    .all<AgentMemoryRecord>();

  const rows = res.results ?? [];
  if (rows.length === 0) return [];

  const hintText = [term, input.contextHint ?? ""].filter(Boolean).join(" ").trim();
  const queryTokens = hintText ? tokenizeMultilingual(hintText) : new Set<string>();
  const nowMs = Date.now();

  const scored = rows.map((row) => ({
    ...row,
    score: computeHybridScore(row, queryTokens, nowMs, ftsMatched),
  }));
  scored.sort(
    (a, b) =>
      (b.score ?? 0) - (a.score ?? 0) ||
      b.updated_at.localeCompare(a.updated_at) ||
      a.id.localeCompare(b.id),
  );
  return scored.slice(0, limit);
}

/**
 * Compacts excess active episodic memories into a single checkpoint summary preserving `source_seq`
 * citations so long-lived agents keep crisp, bounded prompt context.
 */
export async function compactAgentMemories(
  db: D1Database,
  orgId: string,
  employeeId: string,
  maxActive = DEFAULT_COMPACT_MAX_ACTIVE,
): Promise<{ compacted: number; summaryId: string | null }> {
  const cap = Math.max(5, Math.min(200, Math.floor(maxActive)));
  const rowsRes = await db
    .prepare(
      `SELECT id, room_id, title, content_md, source_seq, updated_at
       FROM agent_memories
       WHERE org_id = ? AND employee_id = ? AND status = 'active' AND kind = 'episodic'
       ORDER BY updated_at ASC, id ASC
       LIMIT 200`,
    )
    .bind(orgId, employeeId)
    .all<{
      id: string;
      room_id: string | null;
      title: string;
      content_md: string;
      source_seq: number | null;
      updated_at: string;
    }>();

  const rows = rowsRes.results ?? [];
  // Partition active episodic memories by room scope so compaction never leaks cross-room context
  // into an org-wide checkpoint and never truncates mid-line (orphaning unarchived bullets).
  const byRoom = new Map<string, typeof rows>();
  for (const row of rows) {
    const key = row.room_id ?? "__ORG__";
    const bucket = byRoom.get(key);
    if (bucket) bucket.push(row);
    else byRoom.set(key, [row]);
  }

  const toArchive: typeof rows = [];
  let createdSummaryId: string | null = null;
  let totalCompacted = 0;

  for (const [bucketKey, bucketRows] of byRoom.entries()) {
    if (bucketRows.length <= cap) continue;
    const desiredCount = bucketRows.length - cap + 1;
    // One checkpoint insert plus at most 79 conditional archive updates stays below D1's
    // 100-statement batch limit; a subsequent invocation continues the same idempotent pass.
    const candidates = bucketRows.slice(0, Math.min(desiredCount, 79));
    const acceptedLines: string[] = [];
    const acceptedRows: typeof rows = [];
    let usedLen = 0;

    for (const r of candidates) {
      const seqTag = typeof r.source_seq === "number" ? ` [seq #${r.source_seq}]` : "";
      const line = redactSecrets(
        `- ${r.title}${seqTag}: ${r.content_md.replace(/\s+/g, " ").slice(0, 140)}`,
      );
      const added = acceptedLines.length > 0 ? line.length + 1 : line.length;
      if (usedLen + added > MAX_CONTENT_CHARS) {
        // Stop adding rather than slicing mid-line; only rows that fit intact are archived.
        break;
      }
      acceptedLines.push(line);
      acceptedRows.push(r);
      usedLen += added;
    }

    if (acceptedRows.length === 0) continue;
    const summaryBody = acceptedLines.join("\n");
    const maxSourceSeq = acceptedRows.reduce<number | null>(
      (acc, r) => (typeof r.source_seq === "number" ? Math.max(acc ?? 0, r.source_seq) : acc),
      null,
    );
    const roomIdForBucket = bucketKey === "__ORG__" ? null : bucketKey;
    const summaryId = stableMemoryId("mem_compact", [
      orgId,
      employeeId,
      roomIdForBucket ?? "__ORG__",
      ...acceptedRows.map((row) => row.id),
    ]);
    const nowIso = new Date().toISOString();
    const statements = [
      db
        .prepare(
          `INSERT INTO agent_memories (
             id, org_id, employee_id, room_id, kind, title, content_md,
             source_seq, source_task_id, confidence, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'episodic', ?, ?, ?, NULL, 0.85, 'active', ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             content_md = excluded.content_md,
             source_seq = excluded.source_seq,
             confidence = excluded.confidence,
             status = 'active',
             updated_at = excluded.updated_at`,
        )
        .bind(
          summaryId,
          orgId,
          employeeId,
          roomIdForBucket,
          `Compacted checkpoint (${acceptedRows.length} lessons)`,
          summaryBody,
          maxSourceSeq,
          nowIso,
          nowIso,
        ),
      ...acceptedRows.map((row) =>
        db
          .prepare(
            `UPDATE agent_memories
             SET status = 'archived', updated_at = ?
             WHERE org_id = ? AND employee_id = ? AND id = ? AND status = 'active'`,
          )
          .bind(nowIso, orgId, employeeId, row.id),
      ),
    ];
    // D1 batches are atomic: the checkpoint and its conditional claims commit together.
    const results = await db.batch(statements);
    const claimed = results.slice(1).reduce((sum, result) => sum + (result.meta.changes ?? 0), 0);
    if (claimed > 0) {
      createdSummaryId = createdSummaryId ?? summaryId;
      totalCompacted += claimed;
      toArchive.push(...acceptedRows.slice(0, claimed));
    }
  }

  if (toArchive.length === 0) {
    return { compacted: 0, summaryId: null };
  }

  return { compacted: totalCompacted, summaryId: createdSummaryId };
}

/** Tier-1 working scratchpad helpers. */
export async function getWorkingScratchpad(
  db: D1Database,
  orgId: string,
  roomId: string,
  employeeId: string,
  taskId = "",
): Promise<AgentWorkingStateRecord | null> {
  const row = await db
    .prepare(
      `SELECT org_id, room_id, employee_id, task_id, scratchpad_md, checklist_json,
              last_tool_summary, updated_at
       FROM agent_working_state
       WHERE org_id = ? AND room_id = ? AND employee_id = ? AND task_id = ?
       LIMIT 1`,
    )
    .bind(orgId, roomId, employeeId, taskId)
    .first<{
      org_id: string;
      room_id: string;
      employee_id: string;
      task_id: string;
      scratchpad_md: string;
      checklist_json: string;
      last_tool_summary: string | null;
      updated_at: string;
    }>();
  if (!row) return null;
  let checklist: string[] = [];
  try {
    const parsed = JSON.parse(row.checklist_json) as unknown;
    if (Array.isArray(parsed)) checklist = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    checklist = [];
  }
  return {
    org_id: row.org_id,
    room_id: row.room_id,
    employee_id: row.employee_id,
    task_id: row.task_id,
    scratchpad_md: row.scratchpad_md,
    checklist,
    last_tool_summary: row.last_tool_summary,
    updated_at: row.updated_at,
  };
}

export async function upsertWorkingScratchpad(
  db: D1Database,
  input: {
    orgId: string;
    roomId: string;
    employeeId: string;
    taskId?: string;
    scratchpadMd: string;
    checklist?: string[];
    lastToolSummary?: string | null;
  },
): Promise<AgentWorkingStateRecord> {
  const taskId = (input.taskId ?? "").trim().slice(0, 128);
  const scratchpadMd = redactSecrets(input.scratchpadMd).slice(0, MAX_SCRATCHPAD_CHARS);
  const checklist = (input.checklist ?? [])
    .slice(0, 32)
    .map((s) => redactSecrets(String(s).trim()).slice(0, 200))
    .filter(Boolean);
  const lastToolSummary = input.lastToolSummary
    ? redactSecrets(input.lastToolSummary.trim()).slice(0, 400)
    : null;
  const nowIso = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO agent_working_state (
         org_id, room_id, employee_id, task_id, scratchpad_md, checklist_json,
         last_tool_summary, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id, room_id, employee_id, task_id) DO UPDATE SET
         scratchpad_md = excluded.scratchpad_md,
         checklist_json = excluded.checklist_json,
         last_tool_summary = excluded.last_tool_summary,
         updated_at = excluded.updated_at`,
    )
    .bind(
      input.orgId,
      input.roomId,
      input.employeeId,
      taskId,
      scratchpadMd,
      JSON.stringify(checklist),
      lastToolSummary,
      nowIso,
    )
    .run();

  return {
    org_id: input.orgId,
    room_id: input.roomId,
    employee_id: input.employeeId,
    task_id: taskId,
    scratchpad_md: scratchpadMd,
    checklist,
    last_tool_summary: lastToolSummary,
    updated_at: nowIso,
  };
}

/**
 * Automatic Lesson Extractor wired to `DOMAIN_EVENTS` (`task.completed` & `review.recorded`).
 * Deterministic, secret-redacted, idempotent by `event_id`, and automatically compacts excess
 * episodic entries + cleans up Tier-1 `agent_working_state` when a task finishes.
 */
export async function autoExtractLessonFromEvent(
  env: Env,
  event: DomainEvent,
): Promise<{ extracted: boolean; memoryId: string | null }> {
  if (event.type !== "task.completed" && event.type !== "review.recorded") {
    return { extracted: false, memoryId: null };
  }

  if (event.type === "task.completed") {
    const task = await env.DB.prepare(
      `SELECT id, title, objective, assignee_id, room_id
       FROM tasks
       WHERE org_id = ? AND id = ?
       LIMIT 1`,
    )
      .bind(event.org_id, event.subject_id)
      .first<{
        id: string;
        title: string;
        objective: string | null;
        assignee_id: string | null;
        room_id: string | null;
      }>();

    if (!task?.assignee_id || !isId(task.assignee_id, "emp")) {
      return { extracted: false, memoryId: null };
    }

    // Clear Tier-1 working scratchpad for this completed task.
    await env.DB.prepare(
      `DELETE FROM agent_working_state
       WHERE org_id = ? AND employee_id = ? AND task_id = ?`,
    )
      .bind(event.org_id, task.assignee_id, task.id)
      .run()
      .catch(() => {});

    const cleanTitle = redactSecrets(task.title).slice(0, 140);
    const cleanObjective = task.objective ? redactSecrets(task.objective).slice(0, 600) : "";
    const memory = await createAgentMemory(env.DB, {
      deterministicId: `mem_evt_${event.event_id}`,
      orgId: event.org_id,
      employeeId: task.assignee_id,
      roomId: task.room_id ?? event.room_id ?? null,
      kind: "episodic",
      title: `Completed: ${cleanTitle}`,
      contentMd: cleanObjective
        ? `Successfully delivered task "${cleanTitle}". Key objective satisfied: ${cleanObjective}`
        : `Successfully delivered task "${cleanTitle}".`,
      sourceSeq: typeof event.seq === "number" ? event.seq : null,
      sourceTaskId: task.id,
      confidence: 0.85,
    });

    await compactAgentMemories(env.DB, event.org_id, task.assignee_id);
    return { extracted: true, memoryId: memory.id };
  }

  // event.type === "review.recorded"
  const reviewPayload = event.payload as unknown as Record<string, unknown>;
  const verdict = String(reviewPayload.result ?? "").toUpperCase();
  if (verdict !== "REVISION_REQUIRED" && verdict !== "PASS" && verdict !== "APPROVED") {
    return { extracted: false, memoryId: null };
  }

  const artTask = await env.DB.prepare(
    `SELECT a.task_id, t.title, t.assignee_id, t.room_id
     FROM artifacts a
     JOIN tasks t ON t.org_id = a.org_id AND t.id = a.task_id
     WHERE a.org_id = ? AND a.id = ?
     LIMIT 1`,
  )
    .bind(event.org_id, event.subject_id)
    .first<{
      task_id: string;
      title: string;
      assignee_id: string | null;
      room_id: string | null;
    }>();

  if (!artTask?.assignee_id || !isId(artTask.assignee_id, "emp")) {
    return { extracted: false, memoryId: null };
  }

  const reviewNotes =
    typeof reviewPayload.notes === "string"
      ? redactSecrets(reviewPayload.notes.trim()).slice(0, 800)
      : typeof reviewPayload.summary === "string"
        ? redactSecrets(reviewPayload.summary.trim()).slice(0, 800)
        : "";
  const isRevision = verdict === "REVISION_REQUIRED";
  const cleanTaskTitle = redactSecrets(artTask.title).slice(0, 120);

  const memory = await createAgentMemory(env.DB, {
    deterministicId: `mem_evt_${event.event_id}`,
    orgId: event.org_id,
    employeeId: artTask.assignee_id,
    roomId: artTask.room_id ?? event.room_id ?? null,
    kind: isRevision ? "procedural" : "episodic",
    title: isRevision
      ? `Review lesson (avoid next time): ${cleanTaskTitle}`
      : `Review passed: ${cleanTaskTitle}`,
    contentMd: reviewNotes
      ? `${isRevision ? "Reviewer requested revision" : "Reviewer approved"} on "${cleanTaskTitle}": ${reviewNotes}`
      : `${isRevision ? "Revision requested" : "Approved"} during artifact review for "${cleanTaskTitle}".`,
    sourceSeq: typeof event.seq === "number" ? event.seq : null,
    sourceTaskId: artTask.task_id,
    confidence: isRevision ? 0.92 : 0.82,
  });

  await compactAgentMemories(env.DB, event.org_id, artTask.assignee_id);
  return { extracted: true, memoryId: memory.id };
}

function err(c: ApiCtx, status: 400 | 401 | 403 | 404, code: string, message: string) {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

async function authorizeMemoryAccess(
  c: ApiCtx,
  mode: "read" | "write",
): Promise<{ orgId: string; employeeId: string; actorId: string; actorType: string } | Response> {
  if (!isV7GatewayEnabled(c.env)) {
    return err(c, 404, "NOT_FOUND", "Endpoint is not enabled.");
  }
  const orgId = c.req.param("orgId");
  const employeeId = c.req.param("employeeId");
  if (!isId(orgId, "org") || !isId(employeeId, "emp")) {
    return err(c, 404, "NOT_FOUND", "Agent was not found.");
  }
  const auth = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    mode === "read" ? "room.read" : "room.message.send",
    c.req.raw,
  );
  if (auth.reason === "SESSION_INVALID" || auth.reason === "TOTP_REQUIRED") {
    return err(c, 401, auth.reason, "Authentication is required.");
  }
  if (auth.reason === "TENANT_BOUNDARY") {
    return err(c, 404, "NOT_FOUND", "Organization was not found.");
  }
  if (auth.decision !== "ALLOW" || !auth.actorId) {
    return err(c, 403, auth.reason || "FORBIDDEN", "Access denied.");
  }
  // Agents can only access/modify their own long-term memories (prevents cross-agent poisoning).
  if (auth.actorType === "employee" && auth.actorId !== employeeId) {
    return err(c, 403, "FORBIDDEN", "Agents may only access their own Living Memory.");
  }
  if (mode === "read" && auth.actorType === "human") {
    const readPerm = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
      orgId,
      actorType: "human",
      actorId: auth.actorId,
      action: "room.read",
      resourceType: "organization",
      resourceId: orgId,
    });
    if (readPerm.decision !== "ALLOW") {
      return err(c, 403, "FORBIDDEN", "Access denied.");
    }
  }
  if (mode === "write") {
    // Humans writing another agent's memories require manager privileges.
    if (auth.actorType === "human") {
      const mgr = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
        orgId,
        actorType: "human",
        actorId: auth.actorId,
        action: "organization.policy.manage",
        resourceType: "organization",
        resourceId: orgId,
      });
      if (mgr.decision !== "ALLOW") {
        return err(c, 403, "FORBIDDEN", "Manager permission is required to edit agent memories.");
      }
    }
    const empCheck = await c.env.DB.prepare(
      `SELECT id, moderation_mode FROM employees WHERE org_id = ? AND id = ? AND status = 'active' AND display_name != '[deleted]' LIMIT 1`,
    )
      .bind(orgId, employeeId)
      .first<{ id: string; moderation_mode?: string }>();
    if (!empCheck) {
      return err(c, 404, "NOT_FOUND", "Agent was not found.");
    }
    if (auth.actorType === "employee" && empCheck.moderation_mode === "read_only") {
      return err(c, 403, "AGENT_READ_ONLY", "Read-only agents cannot modify Living Memory.");
    }
    return { orgId, employeeId, actorId: auth.actorId, actorType: auth.actorType ?? "human" };
  }
  const emp = await c.env.DB.prepare(
    `SELECT id FROM employees WHERE org_id = ? AND id = ? AND status = 'active' AND display_name != '[deleted]' LIMIT 1`,
  )
    .bind(orgId, employeeId)
    .first<{ id: string }>();
  if (!emp) {
    return err(c, 404, "NOT_FOUND", "Agent was not found.");
  }
  return { orgId, employeeId, actorId: auth.actorId, actorType: auth.actorType ?? "human" };
}

export function registerV14AgentMemoryRoutes(app: ApiApp): void {
  // 1. GET /orgs/:orgId/agents/:employeeId/memories
  app.get("/orgs/:orgId/agents/:employeeId/memories", async (c) => {
    const auth = await authorizeMemoryAccess(c, "read");
    if (auth instanceof Response) return auth;

    const q = c.req.query("q");
    if (q !== undefined && (q.length > 160 || q.includes("\0"))) {
      return err(c, 400, "INVALID_INPUT", "q must be at most 160 characters.");
    }
    const rawKind = c.req.query("kind");
    if (rawKind && !KIND_SET.has(rawKind)) {
      return err(c, 400, "INVALID_INPUT", `kind must be one of: ${AGENT_MEMORY_KINDS.join(", ")}.`);
    }
    const rawRoomId = c.req.query("room_id");
    if (rawRoomId && !isId(rawRoomId, "room")) {
      return err(c, 400, "INVALID_INPUT", "room_id is not valid.");
    }
    const limit = Math.max(1, Math.min(50, Number(c.req.query("limit") ?? 20) || 20));
    const includeArchived = c.req.query("include_archived") === "1";
    if (rawRoomId) {
      const member = await c.env.DB.prepare(
        `SELECT 1 AS ok
         FROM rooms r
         JOIN room_memberships rm
           ON rm.org_id = r.org_id AND rm.room_id = r.id AND rm.employee_id = ?
         WHERE r.org_id = ? AND r.id = ? AND r.status = 'active' AND rm.status = 'active'
         LIMIT 1`,
      )
        .bind(auth.employeeId, auth.orgId, rawRoomId)
        .first<{ ok: number }>();
      if (!member?.ok) {
        return err(c, 403, "FORBIDDEN", "The agent is not an active member of this room.");
      }
    }
    if (rawRoomId && auth.actorType === "human") {
      const roomPerm = await c.env.ORGANIZATION.getByName(`org:${auth.orgId}`).authorize({
        orgId: auth.orgId,
        actorType: "human",
        actorId: auth.actorId,
        action: "room.read",
        resourceType: "room",
        resourceId: rawRoomId,
      });
      if (roomPerm.decision !== "ALLOW") {
        return err(c, 403, "FORBIDDEN", "Access to this room is forbidden.");
      }
    }

    const memories = await searchAgentMemories(c.env.DB, {
      orgId: auth.orgId,
      employeeId: auth.employeeId,
      ...(rawRoomId ? { roomId: rawRoomId } : { onlyActiveMemberRooms: true }),
      ...(q ? { q } : {}),
      ...(rawKind ? { kind: rawKind as AgentMemoryKind } : {}),
      includeArchived,
      limit,
    });
    return c.json({ memories });
  });

  // 2. POST /orgs/:orgId/agents/:employeeId/memories
  app.post("/orgs/:orgId/agents/:employeeId/memories", async (c) => {
    const auth = await authorizeMemoryAccess(c, "write");
    if (auth instanceof Response) return auth;

    const body = await readJsonObj(c);
    if (!body) return err(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");

    const title = typeof body.title === "string" ? body.title.trim() : "";
    const contentMd = typeof body.content_md === "string" ? body.content_md.trim() : "";
    if (!title || !contentMd) {
      return err(c, 400, "INVALID_INPUT", "title and content_md are required.");
    }
    const rawKind = body.kind !== undefined ? String(body.kind) : "procedural";
    if (!KIND_SET.has(rawKind)) {
      return err(c, 400, "INVALID_INPUT", `kind must be one of: ${AGENT_MEMORY_KINDS.join(", ")}.`);
    }
    const rawRoomId = body.room_id;
    let roomId: string | null = null;
    if (rawRoomId !== undefined && rawRoomId !== null) {
      if (typeof rawRoomId !== "string" || !isId(rawRoomId, "room")) {
        return err(c, 400, "INVALID_INPUT", "room_id is not valid.");
      }
      const roomExists = await c.env.DB.prepare(
        `SELECT id FROM rooms WHERE org_id = ? AND id = ? AND status = 'active' LIMIT 1`,
      )
        .bind(auth.orgId, rawRoomId)
        .first<{ id: string }>();
      if (!roomExists) {
        return err(c, 404, "NOT_FOUND", "Room was not found.");
      }
      if (auth.actorType === "employee") {
        const mem = await c.env.DB.prepare(
          `SELECT 1 AS ok FROM room_memberships WHERE org_id = ? AND room_id = ? AND employee_id = ? AND status = 'active' LIMIT 1`,
        )
          .bind(auth.orgId, rawRoomId, auth.employeeId)
          .first<{ ok: number }>();
        if (!mem?.ok) {
          return err(c, 403, "FORBIDDEN", "Access to this room is forbidden.");
        }
      }
      roomId = rawRoomId;
    }

    const confidence =
      body.confidence !== undefined
        ? typeof body.confidence === "number" && body.confidence >= 0 && body.confidence <= 1
          ? body.confidence
          : null
        : 0.85;
    if (confidence === null) {
      return err(c, 400, "INVALID_INPUT", "confidence must be a number between 0 and 1.");
    }

    const sourceSeq =
      body.source_seq !== undefined && body.source_seq !== null
        ? typeof body.source_seq === "number" &&
          Number.isInteger(body.source_seq) &&
          body.source_seq >= 0
          ? body.source_seq
          : null
        : null;

    const memory = await createAgentMemory(c.env.DB, {
      orgId: auth.orgId,
      employeeId: auth.employeeId,
      roomId,
      kind: rawKind as AgentMemoryKind,
      title,
      contentMd,
      sourceSeq,
      confidence,
    });
    return c.json({ memory }, 201);
  });

  // 3. PATCH /orgs/:orgId/agents/:employeeId/memories/:memoryId
  app.patch("/orgs/:orgId/agents/:employeeId/memories/:memoryId", async (c) => {
    const auth = await authorizeMemoryAccess(c, "write");
    if (auth instanceof Response) return auth;

    const memoryId = c.req.param("memoryId");
    if (!memoryId || memoryId.length > 128 || /[\0\r\n]/.test(memoryId)) {
      return err(c, 404, "NOT_FOUND", "Memory entry was not found.");
    }
    const existing = await c.env.DB.prepare(
      `SELECT id, title, content_md, confidence, status
       FROM agent_memories
       WHERE org_id = ? AND employee_id = ? AND id = ?
       LIMIT 1`,
    )
      .bind(auth.orgId, auth.employeeId, memoryId)
      .first<{
        id: string;
        title: string;
        content_md: string;
        confidence: number;
        status: "active" | "archived";
      }>();
    if (!existing) {
      return err(c, 404, "NOT_FOUND", "Memory entry was not found.");
    }

    const body = await readJsonObj(c);
    if (!body) return err(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");

    const nextTitle =
      body.title !== undefined
        ? typeof body.title === "string" && body.title.trim().length > 0
          ? redactSecrets(body.title.trim()).slice(0, MAX_TITLE_CHARS)
          : null
        : existing.title;
    const nextContent =
      body.content_md !== undefined
        ? typeof body.content_md === "string" && body.content_md.trim().length > 0
          ? redactSecrets(body.content_md.trim()).slice(0, MAX_CONTENT_CHARS)
          : null
        : existing.content_md;
    const nextConfidence =
      body.confidence !== undefined
        ? typeof body.confidence === "number" && body.confidence >= 0 && body.confidence <= 1
          ? body.confidence
          : null
        : existing.confidence;
    const nextStatus =
      body.status !== undefined
        ? body.status === "active" || body.status === "archived"
          ? body.status
          : null
        : existing.status;

    if (
      nextTitle === null ||
      nextContent === null ||
      nextConfidence === null ||
      nextStatus === null
    ) {
      return err(c, 400, "INVALID_INPUT", "One or more memory update fields are invalid.");
    }

    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE agent_memories
       SET title = ?, content_md = ?, confidence = ?, status = ?, updated_at = ?
       WHERE org_id = ? AND employee_id = ? AND id = ?`,
    )
      .bind(
        nextTitle,
        nextContent,
        nextConfidence,
        nextStatus,
        nowIso,
        auth.orgId,
        auth.employeeId,
        memoryId,
      )
      .run();

    return c.json({
      memory: {
        id: memoryId,
        title: nextTitle,
        content_md: nextContent,
        confidence: nextConfidence,
        status: nextStatus,
        updated_at: nowIso,
      },
    });
  });

  // 4. DELETE /orgs/:orgId/agents/:employeeId/memories/:memoryId
  app.delete("/orgs/:orgId/agents/:employeeId/memories/:memoryId", async (c) => {
    const auth = await authorizeMemoryAccess(c, "write");
    if (auth instanceof Response) return auth;

    const memoryId = c.req.param("memoryId");
    const del = await c.env.DB.prepare(
      `DELETE FROM agent_memories WHERE org_id = ? AND employee_id = ? AND id = ?`,
    )
      .bind(auth.orgId, auth.employeeId, memoryId)
      .run();
    if ((del.meta.changes ?? 0) === 0) {
      return err(c, 404, "NOT_FOUND", "Memory entry was not found.");
    }
    return c.json({ deleted: true, id: memoryId });
  });

  // 5. POST /orgs/:orgId/agents/:employeeId/memories/compact
  app.post("/orgs/:orgId/agents/:employeeId/memories/compact", async (c) => {
    const auth = await authorizeMemoryAccess(c, "write");
    if (auth instanceof Response) return auth;
    const body = await readJsonObj(c);
    const maxActive =
      typeof body?.max_active === "number" && Number.isInteger(body.max_active)
        ? body.max_active
        : DEFAULT_COMPACT_MAX_ACTIVE;
    const result = await compactAgentMemories(c.env.DB, auth.orgId, auth.employeeId, maxActive);
    return c.json(result);
  });

  // 6. Tier-1 Working Scratchpad GET/PUT
  app.get("/orgs/:orgId/rooms/:roomId/agents/:employeeId/working-state", async (c) => {
    const actor = await roomAccess(c, "room.read");
    if (actor instanceof Response) return actor;
    const employeeId = c.req.param("employeeId");
    if (!isId(employeeId, "emp")) return err(c, 404, "NOT_FOUND", "Agent was not found.");
    if (actor.actorType === "employee" && actor.actorId !== employeeId) {
      return err(c, 403, "FORBIDDEN", "Agents may only read their own working state.");
    }
    const member = await c.env.DB.prepare(
      `SELECT 1 AS ok
       FROM employees e
       JOIN room_memberships m
         ON m.org_id = e.org_id AND m.employee_id = e.id
       WHERE e.org_id = ? AND e.id = ? AND e.status = 'active' AND e.display_name != '[deleted]'
         AND m.room_id = ? AND m.status = 'active'
       LIMIT 1`,
    )
      .bind(actor.orgId, employeeId, actor.roomId)
      .first<{ ok: number }>();
    if (!member?.ok) return err(c, 404, "NOT_FOUND", "Agent was not found in this room.");
    const taskId = c.req.query("task_id") ?? "";
    const state = await getWorkingScratchpad(
      c.env.DB,
      actor.orgId,
      actor.roomId,
      employeeId,
      taskId,
    );
    return c.json({ working_state: state });
  });

  app.put("/orgs/:orgId/rooms/:roomId/agents/:employeeId/working-state", async (c) => {
    const actor = await roomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    const employeeId = c.req.param("employeeId");
    if (!isId(employeeId, "emp")) return err(c, 404, "NOT_FOUND", "Agent was not found.");
    if (actor.actorType === "employee" && actor.actorId !== employeeId) {
      return err(c, 403, "FORBIDDEN", "Agents may only update their own working state.");
    }
    const member = await c.env.DB.prepare(
      `SELECT e.moderation_mode AS moderation_mode
       FROM employees e
       JOIN room_memberships m
         ON m.org_id = e.org_id AND m.employee_id = e.id
       WHERE e.org_id = ? AND e.id = ? AND e.status = 'active' AND e.display_name != '[deleted]'
         AND m.room_id = ? AND m.status = 'active'
       LIMIT 1`,
    )
      .bind(actor.orgId, employeeId, actor.roomId)
      .first<{ moderation_mode?: string }>();
    if (!member) return err(c, 404, "NOT_FOUND", "Agent was not found in this room.");
    if (actor.actorType === "employee" && member.moderation_mode === "read_only") {
      return err(c, 403, "AGENT_READ_ONLY", "Read-only agents cannot update working state.");
    }
    if (actor.actorType === "human" && actor.role !== "owner") {
      const mgr = await c.env.ORGANIZATION.getByName(`org:${actor.orgId}`).authorize({
        orgId: actor.orgId,
        actorType: "human",
        actorId: actor.actorId,
        action: "organization.policy.manage",
        resourceType: "organization",
        resourceId: actor.orgId,
      });
      if (mgr.decision !== "ALLOW") {
        return err(
          c,
          403,
          "FORBIDDEN",
          "Manager permission is required to edit an agent's working state.",
        );
      }
    }
    const body = await readJsonObj(c);
    if (!body || typeof body.scratchpad_md !== "string") {
      return err(c, 400, "INVALID_INPUT", "scratchpad_md is required.");
    }
    const state = await upsertWorkingScratchpad(c.env.DB, {
      orgId: actor.orgId,
      roomId: actor.roomId,
      employeeId,
      taskId: typeof body.task_id === "string" ? body.task_id : "",
      scratchpadMd: body.scratchpad_md,
      checklist: Array.isArray(body.checklist)
        ? body.checklist.filter((x): x is string => typeof x === "string")
        : [],
      lastToolSummary: typeof body.last_tool_summary === "string" ? body.last_tool_summary : null,
    });
    return c.json({ working_state: state });
  });
}
