import { redactSecrets } from "@ai-company/domain";
import type { Context } from "hono";
import { checkFeature, denialBody } from "./entitlements";
import { randomHex } from "./gateway-auth";
import { controls } from "./platform-control";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity, type ApiApp } from "./room-access";
import { requireUltraFlag } from "./ultra-flags";
import { registerV10KnowledgeGraphRoutes } from "./v10-knowledge-graph";
import { registerV10TimeTravelBranchingRoutes } from "./v10-time-travel-branching";
import { w2RoomAccess } from "./w2-room-access";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

const TAG_RE = /^[a-z0-9_-]{1,32}$/;
const VALID_KINDS = new Set(["summary", "decision", "fact"]);

export interface RoomMemorySearchNote {
  id: string;
  kind: "summary" | "decision" | "fact";
  body: string;
  source_event_from: number | null;
  source_event_to: number | null;
  created_by: string;
  created_at: string;
  tags: string[];
}

export interface SearchRoomMemoryInput {
  orgId: string;
  roomId: string;
  q?: string;
  tag?: string;
  kind?: string;
  limit?: number;
}

export function normalizeMemoryTag(raw: string): string | null {
  const tag = raw.trim().toLowerCase();
  return TAG_RE.test(tag) ? tag : null;
}

/** Slices a UTF-8 string to at most `maxBytes` bytes on a valid UTF-8 code-point boundary. */
export function sliceUtf8Bytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0 || input.length === 0) {
    return "";
  }
  const bytes = new TextEncoder().encode(input);
  if (bytes.length <= maxBytes) {
    return input;
  }
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return new TextDecoder().decode(bytes.subarray(0, end));
}

/** Searches active room_memory rows using FTS5 trigram (>=3 chars) or escaped LIKE, plus optional tag and kind filters. */
export async function searchRoomMemoryWithFilters(
  db: D1Database,
  input: SearchRoomMemoryInput,
): Promise<RoomMemorySearchNote[]> {
  const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 50)));
  const conditions = ["m.org_id = ?", "m.room_id = ?", "m.superseded_by IS NULL"];
  const binds: Array<string | number> = [input.orgId, input.roomId];

  if (input.kind && VALID_KINDS.has(input.kind)) {
    conditions.push("m.kind = ?");
    binds.push(input.kind);
  }

  if (input.tag) {
    const normalizedTag = normalizeMemoryTag(input.tag);
    if (normalizedTag) {
      conditions.push(
        `EXISTS (
           SELECT 1 FROM room_memory_tags t
           WHERE t.org_id = m.org_id AND t.room_id = m.room_id
             AND t.memory_id = m.id AND t.tag = ?
         )`,
      );
      binds.push(normalizedTag);
    }
  }

  const term = input.q?.trim() ?? "";
  if (term.length > 0) {
    const indexed = [...term].length >= 3;
    if (indexed) {
      conditions.push("m.rowid IN (SELECT rowid FROM room_notes_fts WHERE room_notes_fts MATCH ?)");
      binds.push(`"${term.replaceAll('"', '""')}"`);
    } else {
      conditions.push("m.body LIKE ? ESCAPE '!'");
      binds.push(`%${term.replace(/[!%_]/g, "!$&")}%`);
    }
  }

  binds.push(limit);

  const rowsRes = await db
    .prepare(
      `SELECT m.id, m.kind, m.body, m.source_event_from, m.source_event_to,
              m.created_by, m.created_at
       FROM room_memory m
       WHERE ${conditions.join(" AND ")}
       ORDER BY m.created_at DESC, m.rowid DESC
       LIMIT ?`,
    )
    .bind(...binds)
    .all<{
      id: string;
      kind: "summary" | "decision" | "fact";
      body: string;
      source_event_from: number | null;
      source_event_to: number | null;
      created_by: string;
      created_at: string;
    }>();

  const rows = rowsRes.results ?? [];
  if (rows.length === 0) {
    return [];
  }

  const placeholders = rows.map(() => "?").join(", ");
  const tagRows = await db
    .prepare(
      `SELECT memory_id, tag
       FROM room_memory_tags
       WHERE org_id = ? AND room_id = ? AND memory_id IN (${placeholders})
       ORDER BY tag ASC`,
    )
    .bind(input.orgId, input.roomId, ...rows.map((r) => r.id))
    .all<{ memory_id: string; tag: string }>();

  const tagsByMemory = new Map<string, string[]>();
  for (const row of tagRows.results ?? []) {
    const list = tagsByMemory.get(row.memory_id) ?? [];
    list.push(row.tag);
    tagsByMemory.set(row.memory_id, list);
  }

  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    body: row.body,
    source_event_from: row.source_event_from,
    source_event_to: row.source_event_to,
    created_by: row.created_by,
    created_at: row.created_at,
    tags: tagsByMemory.get(row.id) ?? [],
  }));
}

function errorJson(c: Ctx, status: 400 | 403 | 404, code: string, message: string) {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

/** Registers W2 room memory tagging, FTS search, and milestone routes. */
export function registerW2MemorySearchRoutes(app: ApiApp): void {
  app.use(
    "/orgs/:orgId/rooms/:roomId/memory/:memoryId/tags",
    requireUltraFlag("W2_MEMORY_SEARCH_ENABLED"),
  );
  app.use("/orgs/:orgId/rooms/:roomId/memory/search", requireUltraFlag("W2_MEMORY_SEARCH_ENABLED"));
  app.use("/orgs/:orgId/rooms/:roomId/milestones", requireUltraFlag("W2_MEMORY_SEARCH_ENABLED"));
  app.use("/orgs/:orgId/rooms/:roomId/milestones/*", requireUltraFlag("W2_MEMORY_SEARCH_ENABLED"));

  app.post("/orgs/:orgId/rooms/:roomId/memory/:memoryId/tags", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    if (!(await controls(c.env.DB, actor.orgId)).memory) {
      return errorJson(c, 403, "PLATFORM_POLICY", "Room memory is unavailable.");
    }
    const denial = await checkFeature(c.env, actor.orgId, "room_memory");
    if (denial) return c.json(denialBody(c.get("requestId"), denial), 402);

    const memoryId = c.req.param("memoryId");
    if (!memoryId || memoryId.length > 128 || /[\0\r\n]/.test(memoryId)) {
      return errorJson(c, 400, "INVALID_INPUT", "memoryId is not valid.");
    }

    const body = await readJsonObj(c);
    if (!body || !Array.isArray(body.tags) || body.tags.length === 0 || body.tags.length > 20) {
      return errorJson(c, 400, "INVALID_INPUT", "tags must be a non-empty array of up to 20 tags.");
    }

    const normalizedTags: string[] = [];
    const seen = new Set<string>();
    for (const raw of body.tags) {
      if (typeof raw !== "string") {
        return errorJson(c, 400, "INVALID_INPUT", "Each tag must be a string.");
      }
      const tag = normalizeMemoryTag(raw);
      if (!tag) {
        return errorJson(
          c,
          400,
          "INVALID_INPUT",
          "Tags must match ^[a-z0-9_-]{1,32}$ after trimming.",
        );
      }
      if (!seen.has(tag)) {
        seen.add(tag);
        normalizedTags.push(tag);
      }
    }

    const noteRow = await c.env.DB.prepare(
      `SELECT id FROM room_memory WHERE org_id = ? AND room_id = ? AND id = ?`,
    )
      .bind(actor.orgId, actor.roomId, memoryId)
      .first<{ id: string }>();
    if (!noteRow) {
      return errorJson(c, 404, "NOT_FOUND", "Room memory entry was not found.");
    }

    const nowIso = new Date().toISOString();
    await c.env.DB.batch(
      normalizedTags.map((tag) =>
        c.env.DB.prepare(
          `INSERT INTO room_memory_tags (org_id, room_id, memory_id, tag, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(org_id, room_id, memory_id, tag) DO NOTHING`,
        ).bind(actor.orgId, actor.roomId, memoryId, tag, nowIso),
      ),
    );

    const allTagRows = await c.env.DB.prepare(
      `SELECT tag FROM room_memory_tags WHERE org_id = ? AND room_id = ? AND memory_id = ? ORDER BY tag ASC`,
    )
      .bind(actor.orgId, actor.roomId, memoryId)
      .all<{ tag: string }>();

    return c.json({
      memory_id: memoryId,
      tags: (allTagRows.results ?? []).map((r) => r.tag),
    });
  });

  app.get("/orgs/:orgId/rooms/:roomId/memory/search", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    if (!(await controls(c.env.DB, actor.orgId)).memory) {
      return errorJson(c, 403, "PLATFORM_POLICY", "Room memory is unavailable.");
    }
    const denial = await checkFeature(c.env, actor.orgId, "room_memory");
    if (denial) return c.json(denialBody(c.get("requestId"), denial), 402);

    const rawQ = c.req.query("q");
    if (rawQ !== undefined && (rawQ.length > 120 || rawQ.includes("\0"))) {
      return errorJson(c, 400, "INVALID_INPUT", "q must be at most 120 characters.");
    }

    const rawTag = c.req.query("tag");
    let tag: string | undefined;
    if (rawTag !== undefined && rawTag.trim().length > 0) {
      const normalized = normalizeMemoryTag(rawTag);
      if (!normalized) {
        return errorJson(
          c,
          400,
          "INVALID_INPUT",
          "tag must match ^[a-z0-9_-]{1,32}$ after trimming.",
        );
      }
      tag = normalized;
    }

    const rawKind = c.req.query("kind");
    let kind: string | undefined;
    if (rawKind !== undefined && rawKind.trim().length > 0) {
      const trimmedKind = rawKind.trim();
      if (!VALID_KINDS.has(trimmedKind)) {
        return errorJson(c, 400, "INVALID_INPUT", "kind must be summary, decision, or fact.");
      }
      kind = trimmedKind;
    }

    const rawLimit = c.req.query("limit") ?? "50";
    if (!/^\d+$/.test(rawLimit)) {
      return errorJson(c, 400, "INVALID_INPUT", "limit must be a positive integer.");
    }
    const parsedLimit = Number(rawLimit);
    if (parsedLimit < 1 || parsedLimit > 100) {
      return errorJson(c, 400, "INVALID_INPUT", "limit must be between 1 and 100.");
    }

    const notes = await searchRoomMemoryWithFilters(c.env.DB, {
      orgId: actor.orgId,
      roomId: actor.roomId,
      q: rawQ,
      tag,
      kind,
      limit: parsedLimit,
    });

    return c.json({ notes, count: notes.length });
  });

  app.post("/orgs/:orgId/rooms/:roomId/milestones", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await readJsonObj(c);
    if (!body) {
      return errorJson(c, 400, "INVALID_INPUT", "JSON object body is required.");
    }

    const title = typeof body.title === "string" ? body.title.trim() : "";
    const summary = typeof body.summary === "string" ? body.summary.trim() : "";
    if (!title || title.length > 160 || !summary || summary.length > 4000) {
      return errorJson(
        c,
        400,
        "INVALID_INPUT",
        "title (1..160 chars) and summary (1..4000 chars) are required.",
      );
    }
    if (redactSecrets(title) !== title || redactSecrets(summary) !== summary) {
      return errorJson(c, 400, "SECRET_DETECTED", "Milestone must not contain secrets.");
    }

    const fromSeq =
      body.from_seq === undefined || body.from_seq === null ? null : Number(body.from_seq);
    const toSeq = body.to_seq === undefined || body.to_seq === null ? null : Number(body.to_seq);
    if (
      (fromSeq !== null && (!Number.isSafeInteger(fromSeq) || fromSeq < 0)) ||
      (toSeq !== null && (!Number.isSafeInteger(toSeq) || toSeq < (fromSeq ?? 0)))
    ) {
      return errorJson(
        c,
        400,
        "INVALID_INPUT",
        "from_seq and to_seq must be valid non-negative integers.",
      );
    }

    const milestoneId = `mst_${randomHex(16)}`;
    const nowIso = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO room_milestones (
         id, org_id, room_id, title, summary, from_seq, to_seq, created_by, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        milestoneId,
        actor.orgId,
        actor.roomId,
        title,
        summary,
        fromSeq,
        toSeq,
        actor.actorId,
        nowIso,
      )
      .run();

    let memoryNoteId: string | null = null;
    if (body.write_memory_note === true) {
      const memoryEnabled = (await controls(c.env.DB, actor.orgId)).memory;
      const featureDenied = await checkFeature(c.env, actor.orgId, "room_memory");
      if (memoryEnabled && !featureDenied) {
        const noted = await c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`).note({
          orgId: actor.orgId,
          roomId: actor.roomId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          kind: "summary",
          body: sliceUtf8Bytes(`${title}: ${summary}`, 4000),
          idempotencyKey: `milestone_${milestoneId}`,
        });
        if (noted.decision === "ALLOW" && noted.id) {
          memoryNoteId = noted.id;
        }
      }
    }

    await recordRoomActivity(c.env.DB, actor, "milestone.create", milestoneId);

    return c.json(
      {
        milestone: {
          id: milestoneId,
          org_id: actor.orgId,
          room_id: actor.roomId,
          title,
          summary,
          from_seq: fromSeq,
          to_seq: toSeq,
          created_by: actor.actorId,
          created_at: nowIso,
        },
        memory_note_id: memoryNoteId,
      },
      201,
    );
  });

  app.get("/orgs/:orgId/rooms/:roomId/milestones", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const rawLimit = c.req.query("limit") ?? "50";
    if (!/^\d+$/.test(rawLimit)) {
      return errorJson(c, 400, "INVALID_INPUT", "limit must be a positive integer.");
    }
    const parsedLimit = Number(rawLimit);
    if (parsedLimit < 1 || parsedLimit > 100) {
      return errorJson(c, 400, "INVALID_INPUT", "limit must be between 1 and 100.");
    }

    const res = await c.env.DB.prepare(
      `SELECT id, org_id, room_id, title, summary, from_seq, to_seq, created_by, created_at
       FROM room_milestones
       WHERE org_id = ? AND room_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    )
      .bind(actor.orgId, actor.roomId, parsedLimit)
      .all<{
        id: string;
        org_id: string;
        room_id: string;
        title: string;
        summary: string;
        from_seq: number | null;
        to_seq: number | null;
        created_by: string;
        created_at: string;
      }>();

    return c.json({ milestones: res.results ?? [] });
  });

  registerV10TimeTravelBranchingRoutes(app);
  registerV10KnowledgeGraphRoutes(app);
}
