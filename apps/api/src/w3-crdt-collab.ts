import { redactSecrets } from "@ai-company/domain";
import type { Context } from "hono";
import { themes } from "../../../packages/brand/src/tokens";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity, type ApiApp, type RoomActor } from "./room-access";
import { requireUltraFlag } from "./ultra-flags";
import { w2RoomAccess } from "./w2-room-access";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

const DOC_ID_RE = /^doc_[0-9a-f]{32}$/;
const CURSOR_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const CURSOR_STATUSES = new Set(["viewing", "editing", "idle"]);
const MAX_TITLE_CHARS = 200;
const MAX_INITIAL_TEXT_CHARS = 500_000;
const MAX_UPDATE_B64_CHARS = 1_000_000;
const MAX_CURSOR_OFFSET = 1_000_000;

interface CollabDocRow {
  id: string;
  org_id: string;
  room_id: string;
  title: string;
  yjs_state_b64: string;
  yjs_sv_b64: string;
  plain_text: string;
  version: number;
  updated_by_type: "human" | "employee";
  updated_by_id: string;
  created_at: string;
  updated_at: string;
}

interface CollabCursorRow {
  doc_id: string;
  org_id: string;
  room_id: string;
  actor_type: "human" | "employee";
  actor_id: string;
  display_name: string;
  color: string;
  anchor: number;
  head: number;
  status: "viewing" | "editing" | "idle";
  updated_at: string;
}

interface CollabSnapshotRow {
  id: string;
  doc_id: string;
  org_id: string;
  room_id: string;
  version: number;
  yjs_state_b64: string;
  plain_text: string;
  actor_type: "human" | "employee";
  actor_id: string;
  restored_from_version: number | null;
  created_at: string;
}

function makeCollabId(prefix: "doc" | "snap"): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

function collabSyncErrStatus(reason: string): 400 | 404 | 413 {
  if (reason === "TENANT_MISMATCH") return 404;
  if (reason === "PAYLOAD_TOO_LARGE") return 413;
  return 400;
}

function jsonErr(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 409 | 413 | 500,
  code: string,
  message: string,
) {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

function serializeDoc(row: CollabDocRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    title: row.title,
    yjs_state_b64: row.yjs_state_b64,
    yjs_sv_b64: row.yjs_sv_b64,
    plain_text: row.plain_text,
    version: row.version,
    updated_by_type: row.updated_by_type,
    updated_by_id: row.updated_by_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function serializeCursor(row: CollabCursorRow) {
  return {
    doc_id: row.doc_id,
    org_id: row.org_id,
    room_id: row.room_id,
    actor_type: row.actor_type,
    actor_id: row.actor_id,
    display_name: row.display_name,
    color: row.color,
    anchor: row.anchor,
    head: row.head,
    status: row.status,
    updated_at: row.updated_at,
  };
}

function serializeSnapshot(row: CollabSnapshotRow) {
  return {
    id: row.id,
    doc_id: row.doc_id,
    org_id: row.org_id,
    room_id: row.room_id,
    version: row.version,
    yjs_state_b64: row.yjs_state_b64,
    plain_text: row.plain_text,
    actor_type: row.actor_type,
    actor_id: row.actor_id,
    restored_from_version: row.restored_from_version,
    created_at: row.created_at,
  };
}

async function resolveDefaultDisplayName(db: D1Database, actor: RoomActor): Promise<string> {
  if (actor.actorType === "employee") {
    const row = await db
      .prepare(`SELECT display_name FROM employees WHERE org_id = ? AND id = ?`)
      .bind(actor.orgId, actor.actorId)
      .first<{ display_name: string }>();
    if (row?.display_name) return row.display_name;
  } else {
    const row = await db
      .prepare(`SELECT display_name FROM human_users WHERE id = ?`)
      .bind(actor.actorId)
      .first<{ display_name: string }>();
    if (row?.display_name) return row.display_name;
  }
  return actor.actorId;
}

async function loadDoc(
  db: D1Database,
  orgId: string,
  roomId: string,
  docId: string,
): Promise<CollabDocRow | null> {
  if (!DOC_ID_RE.test(docId)) return null;
  return db
    .prepare(`SELECT * FROM w3_collab_documents WHERE id = ? AND org_id = ? AND room_id = ?`)
    .bind(docId, orgId, roomId)
    .first<CollabDocRow>();
}

/** Registers Wave W3 CRDT collaborative document routes on /orgs/:orgId/rooms/:roomId/collab/docs. */
export function registerW3CrdtCollabRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("W3_CRDT_COLLAB_ENABLED");
  app.use("/orgs/:orgId/rooms/:roomId/collab/docs", flag);
  app.use("/orgs/:orgId/rooms/:roomId/collab/docs/*", flag);

  app.post("/orgs/:orgId/rooms/:roomId/collab/docs", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await readJsonObj(c);
    if (!body) {
      return jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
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
    if (redactSecrets(title) !== title) {
      return jsonErr(c, 400, "SECRET_DETECTED", "title must not contain secret credentials.");
    }

    let initialText = "";
    if (body.initial_text !== undefined && body.initial_text !== null) {
      if (
        typeof body.initial_text !== "string" ||
        body.initial_text.length > MAX_INITIAL_TEXT_CHARS
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `initial_text must be a string up to ${MAX_INITIAL_TEXT_CHARS} characters.`,
        );
      }
      initialText = redactSecrets(body.initial_text);
    }

    const docId = makeCollabId("doc");
    const synced = await c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`).w3CollabSync({
      orgId: actor.orgId,
      roomId: actor.roomId,
      docId,
      operation: "create",
      initialText,
    });
    if (!synced.ok) {
      return jsonErr(
        c,
        collabSyncErrStatus(synced.reason),
        synced.reason,
        "Failed to initialize CRDT document.",
      );
    }

    const nowIso = new Date().toISOString();
    const snapId = makeCollabId("snap");
    const safePlainText = redactSecrets(synced.plainText);

    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO w3_collab_documents (
           id, org_id, room_id, title, yjs_state_b64, yjs_sv_b64, plain_text,
           version, updated_by_type, updated_by_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        docId,
        actor.orgId,
        actor.roomId,
        title,
        synced.yjsStateB64,
        synced.stateVectorB64,
        safePlainText,
        synced.version,
        actor.actorType,
        actor.actorId,
        nowIso,
        nowIso,
      ),
      c.env.DB.prepare(
        `INSERT INTO w3_collab_snapshots (
           id, doc_id, org_id, room_id, version, yjs_state_b64, plain_text,
           actor_type, actor_id, restored_from_version, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(doc_id, version) DO NOTHING`,
      ).bind(
        snapId,
        docId,
        actor.orgId,
        actor.roomId,
        synced.version,
        synced.yjsStateB64,
        safePlainText,
        actor.actorType,
        actor.actorId,
        nowIso,
      ),
    ]);

    await recordRoomActivity(c.env.DB, actor, "collab.doc.created", docId);

    const [docRow, snapRow] = await Promise.all([
      loadDoc(c.env.DB, actor.orgId, actor.roomId, docId),
      c.env.DB.prepare(
        `SELECT * FROM w3_collab_snapshots WHERE doc_id = ? AND org_id = ? AND room_id = ? AND version = ?`,
      )
        .bind(docId, actor.orgId, actor.roomId, synced.version)
        .first<CollabSnapshotRow>(),
    ]);

    return c.json(
      {
        doc: docRow ? serializeDoc(docRow) : null,
        snapshot: snapRow ? serializeSnapshot(snapRow) : null,
      },
      201,
    );
  });

  app.get("/orgs/:orgId/rooms/:roomId/collab/docs", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM w3_collab_documents
       WHERE org_id = ? AND room_id = ?
       ORDER BY updated_at DESC, rowid DESC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<CollabDocRow>();

    return c.json({ docs: (results ?? []).map(serializeDoc) });
  });

  app.get("/orgs/:orgId/rooms/:roomId/collab/docs/:docId", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const doc = await loadDoc(c.env.DB, actor.orgId, actor.roomId, c.req.param("docId"));
    if (!doc) {
      return jsonErr(c, 404, "NOT_FOUND", "Collaborative document was not found.");
    }

    const { results: cursorRows } = await c.env.DB.prepare(
      `SELECT * FROM w3_collab_cursors
       WHERE doc_id = ? AND org_id = ? AND room_id = ?
       ORDER BY updated_at DESC
       LIMIT 100`,
    )
      .bind(doc.id, actor.orgId, actor.roomId)
      .all<CollabCursorRow>();

    return c.json({
      doc: serializeDoc(doc),
      cursors: (cursorRows ?? []).map(serializeCursor),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/collab/docs/:docId/sync", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const doc = await loadDoc(c.env.DB, actor.orgId, actor.roomId, c.req.param("docId"));
    if (!doc) {
      return jsonErr(c, 404, "NOT_FOUND", "Collaborative document was not found.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
    }

    let updateB64: string | undefined;
    if (body.update_b64 !== undefined && body.update_b64 !== null) {
      if (
        typeof body.update_b64 !== "string" ||
        body.update_b64.length === 0 ||
        body.update_b64.length > MAX_UPDATE_B64_CHARS
      ) {
        return jsonErr(c, 400, "INVALID_INPUT", "update_b64 must be a non-empty base64 string.");
      }
      updateB64 = body.update_b64;
    }

    let textDelta: { index: number; insert?: string; deleteCount?: number } | undefined;
    if (body.text_delta !== undefined && body.text_delta !== null) {
      if (typeof body.text_delta !== "object" || Array.isArray(body.text_delta)) {
        return jsonErr(c, 400, "INVALID_INPUT", "text_delta must be an object.");
      }
      const td = body.text_delta as Record<string, unknown>;
      if (typeof td.index !== "number" || !Number.isSafeInteger(td.index) || td.index < 0) {
        return jsonErr(c, 400, "INVALID_INPUT", "text_delta.index must be a non-negative integer.");
      }
      if (td.insert !== undefined) {
        if (typeof td.insert !== "string") {
          return jsonErr(c, 400, "INVALID_INPUT", "text_delta.insert must be a string.");
        }
        if (td.insert.length > MAX_INITIAL_TEXT_CHARS) {
          return jsonErr(
            c,
            413,
            "PAYLOAD_TOO_LARGE",
            `text_delta.insert must be at most ${MAX_INITIAL_TEXT_CHARS} characters.`,
          );
        }
      }
      if (
        td.delete_count !== undefined &&
        (typeof td.delete_count !== "number" ||
          !Number.isSafeInteger(td.delete_count) ||
          td.delete_count < 0)
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "text_delta.delete_count must be a non-negative integer.",
        );
      }
      textDelta = {
        index: td.index,
        ...(typeof td.insert === "string" ? { insert: redactSecrets(td.insert) } : {}),
        ...(typeof td.delete_count === "number" ? { deleteCount: td.delete_count } : {}),
      };
    }

    if (updateB64 === undefined && textDelta === undefined) {
      return jsonErr(c, 400, "INVALID_INPUT", "Either update_b64 or text_delta must be provided.");
    }

    const synced = await c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`).w3CollabSync({
      orgId: actor.orgId,
      roomId: actor.roomId,
      docId: doc.id,
      operation: "sync",
      seedYjsStateB64: doc.yjs_state_b64,
      seedVersion: doc.version,
      ...(updateB64 !== undefined ? { updateB64 } : {}),
      ...(textDelta !== undefined ? { textDelta } : {}),
    });

    if (!synced.ok) {
      return jsonErr(
        c,
        collabSyncErrStatus(synced.reason),
        synced.reason,
        "Failed to apply CRDT update.",
      );
    }

    const nowIso = new Date().toISOString();
    const snapId = makeCollabId("snap");
    const safePlainText = redactSecrets(synced.plainText);

    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE w3_collab_documents
         SET yjs_state_b64 = ?,
             yjs_sv_b64 = ?,
             plain_text = ?,
             version = ?,
             updated_by_type = ?,
             updated_by_id = ?,
             updated_at = ?
         WHERE id = ? AND org_id = ? AND room_id = ? AND version < ?`,
      ).bind(
        synced.yjsStateB64,
        synced.stateVectorB64,
        safePlainText,
        synced.version,
        actor.actorType,
        actor.actorId,
        nowIso,
        doc.id,
        actor.orgId,
        actor.roomId,
        synced.version,
      ),
      c.env.DB.prepare(
        `INSERT INTO w3_collab_snapshots (
           id, doc_id, org_id, room_id, version, yjs_state_b64, plain_text,
           actor_type, actor_id, restored_from_version, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(doc_id, version) DO NOTHING`,
      ).bind(
        snapId,
        doc.id,
        actor.orgId,
        actor.roomId,
        synced.version,
        synced.yjsStateB64,
        safePlainText,
        actor.actorType,
        actor.actorId,
        nowIso,
      ),
    ]);

    const [updatedDoc, snapRow] = await Promise.all([
      loadDoc(c.env.DB, actor.orgId, actor.roomId, doc.id),
      c.env.DB.prepare(
        `SELECT * FROM w3_collab_snapshots WHERE doc_id = ? AND org_id = ? AND room_id = ? AND version = ?`,
      )
        .bind(doc.id, actor.orgId, actor.roomId, synced.version)
        .first<CollabSnapshotRow>(),
    ]);

    return c.json({
      doc: updatedDoc ? serializeDoc(updatedDoc) : null,
      snapshot: snapRow ? serializeSnapshot(snapRow) : null,
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/collab/docs/:docId/awareness", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const doc = await loadDoc(c.env.DB, actor.orgId, actor.roomId, c.req.param("docId"));
    if (!doc) {
      return jsonErr(c, 404, "NOT_FOUND", "Collaborative document was not found.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
    }

    const anchor = body.anchor === undefined ? 0 : body.anchor;
    if (
      typeof anchor !== "number" ||
      !Number.isSafeInteger(anchor) ||
      anchor < 0 ||
      anchor > MAX_CURSOR_OFFSET
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `anchor must be an integer between 0 and ${MAX_CURSOR_OFFSET}.`,
      );
    }

    const head = body.head === undefined ? anchor : body.head;
    if (
      typeof head !== "number" ||
      !Number.isSafeInteger(head) ||
      head < 0 ||
      head > MAX_CURSOR_OFFSET
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `head must be an integer between 0 and ${MAX_CURSOR_OFFSET}.`,
      );
    }

    const color =
      body.color === undefined
        ? themes.light.info
        : typeof body.color === "string"
          ? body.color.trim()
          : "";
    if (!CURSOR_COLOR_RE.test(color)) {
      return jsonErr(c, 400, "INVALID_INPUT", "color must be a 6-digit hex color (#RRGGBB).");
    }

    const status = body.status === undefined ? "editing" : body.status;
    if (typeof status !== "string" || !CURSOR_STATUSES.has(status)) {
      return jsonErr(c, 400, "INVALID_INPUT", "status must be 'viewing', 'editing', or 'idle'.");
    }

    let displayName: string;
    if (body.display_name !== undefined && body.display_name !== null) {
      if (
        typeof body.display_name !== "string" ||
        !body.display_name.trim() ||
        body.display_name.trim().length > 80
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "display_name must be between 1 and 80 characters.",
        );
      }
      displayName = body.display_name.trim();
      if (redactSecrets(displayName) !== displayName) {
        return jsonErr(c, 400, "SECRET_DETECTED", "display_name must not contain secrets.");
      }
    } else {
      displayName = await resolveDefaultDisplayName(c.env.DB, actor);
    }

    const nowIso = new Date().toISOString();
    const cursor = await c.env.DB.prepare(
      `INSERT INTO w3_collab_cursors (
         doc_id, org_id, room_id, actor_type, actor_id, display_name, color,
         anchor, head, status, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(doc_id, actor_type, actor_id) DO UPDATE SET
         display_name = excluded.display_name,
         color = excluded.color,
         anchor = excluded.anchor,
         head = excluded.head,
         status = excluded.status,
         updated_at = excluded.updated_at
       RETURNING *`,
    )
      .bind(
        doc.id,
        actor.orgId,
        actor.roomId,
        actor.actorType,
        actor.actorId,
        displayName,
        color,
        anchor,
        head,
        status,
        nowIso,
      )
      .first<CollabCursorRow>();

    return c.json({ cursor: cursor ? serializeCursor(cursor) : null });
  });

  app.get("/orgs/:orgId/rooms/:roomId/collab/docs/:docId/versions", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const doc = await loadDoc(c.env.DB, actor.orgId, actor.roomId, c.req.param("docId"));
    if (!doc) {
      return jsonErr(c, 404, "NOT_FOUND", "Collaborative document was not found.");
    }

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM w3_collab_snapshots
       WHERE doc_id = ? AND org_id = ? AND room_id = ?
       ORDER BY version DESC
       LIMIT 100`,
    )
      .bind(doc.id, actor.orgId, actor.roomId)
      .all<CollabSnapshotRow>();

    return c.json({ versions: (results ?? []).map(serializeSnapshot) });
  });

  app.post("/orgs/:orgId/rooms/:roomId/collab/docs/:docId/restore", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const doc = await loadDoc(c.env.DB, actor.orgId, actor.roomId, c.req.param("docId"));
    if (!doc) {
      return jsonErr(c, 404, "NOT_FOUND", "Collaborative document was not found.");
    }

    const body = await readJsonObj(c);
    const version = body?.version;
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
      return jsonErr(c, 400, "INVALID_INPUT", "version must be a positive integer.");
    }

    const targetSnap = await c.env.DB.prepare(
      `SELECT * FROM w3_collab_snapshots
       WHERE doc_id = ? AND org_id = ? AND room_id = ? AND version = ?`,
    )
      .bind(doc.id, actor.orgId, actor.roomId, version)
      .first<CollabSnapshotRow>();
    if (!targetSnap) {
      return jsonErr(c, 404, "NOT_FOUND", "Snapshot version was not found.");
    }

    const synced = await c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`).w3CollabSync({
      orgId: actor.orgId,
      roomId: actor.roomId,
      docId: doc.id,
      operation: "restore",
      seedYjsStateB64: doc.yjs_state_b64,
      seedVersion: doc.version,
      replaceText: redactSecrets(targetSnap.plain_text),
    });
    if (!synced.ok) {
      return jsonErr(
        c,
        collabSyncErrStatus(synced.reason),
        synced.reason,
        "Failed to restore document snapshot.",
      );
    }

    const nowIso = new Date().toISOString();
    const snapId = makeCollabId("snap");
    const safePlainText = redactSecrets(synced.plainText);

    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE w3_collab_documents
         SET yjs_state_b64 = ?,
             yjs_sv_b64 = ?,
             plain_text = ?,
             version = ?,
             updated_by_type = ?,
             updated_by_id = ?,
             updated_at = ?
         WHERE id = ? AND org_id = ? AND room_id = ? AND version < ?`,
      ).bind(
        synced.yjsStateB64,
        synced.stateVectorB64,
        safePlainText,
        synced.version,
        actor.actorType,
        actor.actorId,
        nowIso,
        doc.id,
        actor.orgId,
        actor.roomId,
        synced.version,
      ),
      c.env.DB.prepare(
        `INSERT INTO w3_collab_snapshots (
           id, doc_id, org_id, room_id, version, yjs_state_b64, plain_text,
           actor_type, actor_id, restored_from_version, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(doc_id, version) DO NOTHING`,
      ).bind(
        snapId,
        doc.id,
        actor.orgId,
        actor.roomId,
        synced.version,
        synced.yjsStateB64,
        safePlainText,
        actor.actorType,
        actor.actorId,
        version,
        nowIso,
      ),
    ]);

    await recordRoomActivity(c.env.DB, actor, "collab.doc.restored", doc.id);

    const [updatedDoc, newSnap] = await Promise.all([
      loadDoc(c.env.DB, actor.orgId, actor.roomId, doc.id),
      c.env.DB.prepare(
        `SELECT * FROM w3_collab_snapshots WHERE doc_id = ? AND org_id = ? AND room_id = ? AND version = ?`,
      )
        .bind(doc.id, actor.orgId, actor.roomId, synced.version)
        .first<CollabSnapshotRow>(),
    ]);

    return c.json({
      doc: updatedDoc ? serializeDoc(updatedDoc) : null,
      snapshot: newSnap ? serializeSnapshot(newSnap) : null,
    });
  });
}
