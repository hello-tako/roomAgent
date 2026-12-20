import { redactSecrets, sha256Hex } from "@ai-company/domain";
import type { Context } from "hono";
import { themes } from "../../../packages/brand/src/tokens";
import { applyD1BookmarkHeader, openReadDbSession } from "./d1-session";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity, type ApiApp, type RoomActor } from "./room-access";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { w2RoomAccess } from "./w2-room-access";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;
type DbClient = Pick<D1Database, "prepare" | "batch">;

const DOC_ID_RE = /^doc_[0-9a-f]{32}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const CURSOR_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const CURSOR_STATUSES = new Set(["viewing", "editing", "idle"]);
const MAX_TITLE_CHARS = 200;
const MAX_INITIAL_TEXT_CHARS = 500_000;
const MAX_UPDATE_B64_CHARS = 1_000_000;
const MAX_CURSOR_OFFSET = 1_000_000;
export const MAX_DECOMPRESSED_YJS_BYTES = 2 * 1024 * 1024;
const DEFAULT_COLLAB_LIST_LIMIT = 25;
const MAX_COLLAB_LIST_LIMIT = 25;
const COLLAB_HYDRATE_CONCURRENCY = 4;

export interface CollabDocRow {
  id: string;
  org_id: string;
  room_id: string;
  title: string;
  yjs_state_b64: string;
  yjs_sv_b64: string;
  plain_text: string;
  version: number;
  r2_snapshot_key?: string | null;
  yjs_byte_length?: number;
  yjs_sha256?: string | null;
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

export interface CollabSnapshotRow {
  id: string;
  doc_id: string;
  org_id: string;
  room_id: string;
  version: number;
  yjs_state_b64: string;
  plain_text: string;
  r2_snapshot_key?: string | null;
  yjs_byte_length?: number;
  yjs_sha256?: string | null;
  actor_type: "human" | "employee";
  actor_id: string;
  restored_from_version: number | null;
  created_at: string;
}

interface PreparedYjsStorage {
  inlineYjsStateB64: string;
  r2SnapshotKey: string | null;
  yjsByteLength: number;
  yjsSha256: string | null;
}

export class CollabHydrationError extends Error {
  readonly code: string;
  readonly status: 500 | 503;

  constructor(code: string, message?: string, status: 500 | 503 = 503) {
    super(message ?? code);
    this.name = "CollabHydrationError";
    this.code = code;
    this.status = status;
  }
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
  status: 400 | 401 | 403 | 404 | 409 | 413 | 500 | 503,
  code: string,
  message: string,
) {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

function base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function readBoundedStream(
  readable: ReadableStream<Uint8Array>,
  maxBytes?: number,
  onCancel?: () => Promise<void>,
): Promise<Uint8Array> {
  const reader = readable.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      totalBytes += chunk.byteLength;
      if (maxBytes !== undefined && totalBytes > maxBytes) {
        await reader.cancel("R2_SNAPSHOT_TOO_LARGE").catch(() => {});
        if (onCancel) {
          await onCancel().catch(() => {});
        }
        throw new CollabHydrationError(
          "R2_SNAPSHOT_TOO_LARGE",
          `Decompressed CRDT snapshot exceeds ${MAX_DECOMPRESSED_YJS_BYTES} bytes.`,
          503,
        );
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function transformBytes(
  bytes: Uint8Array,
  transform: CompressionStream | DecompressionStream,
  maxOutputBytes?: number,
): Promise<Uint8Array> {
  const writer = transform.writable.getWriter();
  let writeErr: unknown = null;
  const writePromise = writer
    .write(toArrayBuffer(bytes))
    .then(() => writer.close())
    .catch((err) => {
      writeErr = err;
    });
  const out = await readBoundedStream(transform.readable, maxOutputBytes, async () => {
    await writer.abort("R2_SNAPSHOT_TOO_LARGE");
  });
  await writePromise;
  if (writeErr) {
    throw writeErr;
  }
  return out;
}

export async function gzipCompressYjsBytes(bytes: Uint8Array): Promise<Uint8Array> {
  return transformBytes(bytes, new CompressionStream("gzip"));
}

export async function gzipDecompressYjsBytes(
  gzBytes: Uint8Array,
  maxBytes = MAX_DECOMPRESSED_YJS_BYTES,
): Promise<Uint8Array> {
  return transformBytes(gzBytes, new DecompressionStream("gzip"), maxBytes);
}

function hasArtifactsBucket(env: Env | undefined): env is Env & { ARTIFACTS: R2Bucket } {
  const bucket = env?.ARTIFACTS as Partial<R2Bucket> | undefined;
  return Boolean(bucket && typeof bucket.put === "function" && typeof bucket.get === "function");
}

function parseCollabListLimit(rawLimit: string | undefined): number {
  if (rawLimit === undefined) return DEFAULT_COLLAB_LIST_LIMIT;
  const parsed = Number(rawLimit);
  if (!Number.isFinite(parsed)) return DEFAULT_COLLAB_LIST_LIMIT;
  return Math.min(MAX_COLLAB_LIST_LIMIT, Math.max(1, Math.floor(parsed)));
}

async function mapWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<unknown>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const laneCount = Math.min(Math.max(1, concurrency), items.length);
  const lanes = Array.from({ length: laneCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      await worker(items[idx]!);
    }
  });
  await Promise.all(lanes);
}

async function prepareYjsSnapshotStorage(
  env: Env,
  input: {
    orgId: string;
    roomId: string;
    docId: string;
    version: number;
    yjsStateB64: string;
  },
): Promise<PreparedYjsStorage> {
  if (!input.yjsStateB64) {
    return {
      inlineYjsStateB64: "",
      r2SnapshotKey: null,
      yjsByteLength: 0,
      yjsSha256: null,
    };
  }
  const rawBytes = base64ToUint8(input.yjsStateB64);
  const byteLength = rawBytes.byteLength;
  const sha256 = await sha256Hex(input.yjsStateB64);

  if (isUltraFlagEnabled(env, "V9_STREAMING_ENABLED") && hasArtifactsBucket(env)) {
    const r2Key = `w3-collab/${input.orgId}/${input.roomId}/${input.docId}/v${input.version}.yjs.gz`;
    try {
      const gzBytes = await gzipCompressYjsBytes(rawBytes);
      await env.ARTIFACTS.put(r2Key, toArrayBuffer(gzBytes), {
        httpMetadata: {
          contentType: "application/octet-stream",
          contentEncoding: "gzip",
        },
        customMetadata: {
          sha256,
          version: String(input.version),
        },
      });
    } catch {
      throw new CollabHydrationError(
        "R2_SNAPSHOT_WRITE_FAILED",
        "Failed to persist compressed CRDT snapshot to R2.",
        503,
      );
    }
    return {
      inlineYjsStateB64: "",
      r2SnapshotKey: r2Key,
      yjsByteLength: byteLength,
      yjsSha256: sha256,
    };
  }

  return {
    inlineYjsStateB64: input.yjsStateB64,
    r2SnapshotKey: null,
    yjsByteLength: byteLength,
    yjsSha256: sha256,
  };
}

async function fetchAndVerifyR2YjsState(
  bucket: R2Bucket,
  r2Key: string,
  expectedSha256: string | null,
): Promise<string> {
  if (typeof expectedSha256 !== "string" || !SHA256_HEX_RE.test(expectedSha256)) {
    throw new CollabHydrationError(
      "R2_SNAPSHOT_HASH_MISSING",
      "CRDT snapshot SHA-256 digest metadata is missing or invalid.",
      503,
    );
  }
  const obj = await bucket.get(r2Key);
  if (!obj) {
    throw new CollabHydrationError(
      "SNAPSHOT_MISSING",
      "Compressed CRDT snapshot was not found in R2.",
      503,
    );
  }
  const maxCompressedBytes = MAX_DECOMPRESSED_YJS_BYTES + 65_536;
  if (typeof obj.size === "number" && obj.size > maxCompressedBytes) {
    if (obj.body && typeof obj.body.cancel === "function") {
      await obj.body.cancel("R2_SNAPSHOT_TOO_LARGE").catch(() => {});
    }
    throw new CollabHydrationError(
      "R2_SNAPSHOT_TOO_LARGE",
      `Compressed CRDT snapshot exceeds ${MAX_DECOMPRESSED_YJS_BYTES} bytes.`,
      503,
    );
  }
  let rawBytes: Uint8Array;
  try {
    const gzBytes =
      obj.body && typeof obj.body.getReader === "function"
        ? await readBoundedStream(obj.body, maxCompressedBytes)
        : new Uint8Array(await obj.arrayBuffer());
    rawBytes = await gzipDecompressYjsBytes(gzBytes, MAX_DECOMPRESSED_YJS_BYTES);
  } catch (err) {
    if (err instanceof CollabHydrationError) {
      throw err;
    }
    throw new CollabHydrationError(
      "SNAPSHOT_CORRUPTED",
      "Failed to decompress CRDT snapshot from R2.",
      500,
    );
  }
  const hydratedB64 = uint8ToBase64(rawBytes);
  const actualSha256 = await sha256Hex(hydratedB64);
  if (actualSha256 !== expectedSha256) {
    throw new CollabHydrationError(
      "SNAPSHOT_INTEGRITY_MISMATCH",
      "CRDT snapshot SHA-256 digest mismatch.",
      500,
    );
  }
  return hydratedB64;
}

/** Transparently hydrates `row.yjs_state_b64` from R2 `.yjs.gz` when inline D1 state is offloaded. */
export async function hydrateDocYjsState(
  env: Env | undefined,
  row: CollabDocRow,
): Promise<CollabDocRow> {
  if (!row.yjs_state_b64 && row.r2_snapshot_key) {
    if (!hasArtifactsBucket(env)) {
      throw new CollabHydrationError(
        "R2_ARTIFACTS_UNAVAILABLE",
        "R2 ARTIFACTS bucket binding is unavailable.",
        503,
      );
    }
    row.yjs_state_b64 = await fetchAndVerifyR2YjsState(
      env.ARTIFACTS,
      row.r2_snapshot_key,
      row.yjs_sha256 ?? null,
    );
  }
  return row;
}

/** Transparently hydrates `row.yjs_state_b64` on a snapshot row from R2 `.yjs.gz` when offloaded. */
export async function hydrateSnapshotYjsState(
  env: Env | undefined,
  row: CollabSnapshotRow,
): Promise<CollabSnapshotRow> {
  if (!row.yjs_state_b64 && row.r2_snapshot_key) {
    if (!hasArtifactsBucket(env)) {
      throw new CollabHydrationError(
        "R2_ARTIFACTS_UNAVAILABLE",
        "R2 ARTIFACTS bucket binding is unavailable.",
        503,
      );
    }
    row.yjs_state_b64 = await fetchAndVerifyR2YjsState(
      env.ARTIFACTS,
      row.r2_snapshot_key,
      row.yjs_sha256 ?? null,
    );
  }
  return row;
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

async function resolveDefaultDisplayName(db: DbClient, actor: RoomActor): Promise<string> {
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
  db: DbClient,
  orgId: string,
  roomId: string,
  docId: string,
  env?: Env,
): Promise<CollabDocRow | null> {
  if (!DOC_ID_RE.test(docId)) return null;
  const row = await db
    .prepare(`SELECT * FROM w3_collab_documents WHERE id = ? AND org_id = ? AND room_id = ?`)
    .bind(docId, orgId, roomId)
    .first<CollabDocRow>();
  if (!row) return null;
  if (env) {
    await hydrateDocYjsState(env, row);
  }
  return row;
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
    const roomStub = c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`);
    const synced = await roomStub.w3CollabSync({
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
    let prepared: PreparedYjsStorage | null = null;
    try {
      prepared = await prepareYjsSnapshotStorage(c.env, {
        orgId: actor.orgId,
        roomId: actor.roomId,
        docId,
        version: synced.version,
        yjsStateB64: synced.yjsStateB64,
      });

      await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT INTO w3_collab_documents (
             id, org_id, room_id, title, yjs_state_b64, yjs_sv_b64, plain_text,
             version, r2_snapshot_key, yjs_byte_length, yjs_sha256,
             updated_by_type, updated_by_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          docId,
          actor.orgId,
          actor.roomId,
          title,
          prepared.inlineYjsStateB64,
          synced.stateVectorB64,
          safePlainText,
          synced.version,
          prepared.r2SnapshotKey,
          prepared.yjsByteLength,
          prepared.yjsSha256,
          actor.actorType,
          actor.actorId,
          nowIso,
          nowIso,
        ),
        c.env.DB.prepare(
          `INSERT INTO w3_collab_snapshots (
             id, doc_id, org_id, room_id, version, yjs_state_b64, plain_text,
             r2_snapshot_key, yjs_byte_length, yjs_sha256,
             actor_type, actor_id, restored_from_version, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
           ON CONFLICT(doc_id, version) DO NOTHING`,
        ).bind(
          snapId,
          docId,
          actor.orgId,
          actor.roomId,
          synced.version,
          prepared.inlineYjsStateB64,
          safePlainText,
          prepared.r2SnapshotKey,
          prepared.yjsByteLength,
          prepared.yjsSha256,
          actor.actorType,
          actor.actorId,
          nowIso,
        ),
      ]);
    } catch (err) {
      await roomStub
        .w3CollabRollbackDoc({
          orgId: actor.orgId,
          roomId: actor.roomId,
          docId,
          expectedVersion: synced.version,
          previousVersion: synced.previousVersion,
          previousYjsStateB64: synced.previousYjsStateB64,
        })
        .catch(() => {});
      if (
        prepared?.r2SnapshotKey &&
        hasArtifactsBucket(c.env) &&
        typeof c.env.ARTIFACTS.delete === "function"
      ) {
        await c.env.ARTIFACTS.delete(prepared.r2SnapshotKey).catch(() => {});
      }
      if (err instanceof CollabHydrationError) {
        return jsonErr(c, err.status, err.code, err.message);
      }
      return jsonErr(
        c,
        503,
        "R2_SNAPSHOT_WRITE_FAILED",
        "Failed to persist CRDT document snapshot.",
      );
    }

    await recordRoomActivity(c.env.DB, actor, "collab.doc.created", docId);

    return c.json(
      {
        doc: serializeDoc({
          id: docId,
          org_id: actor.orgId,
          room_id: actor.roomId,
          title,
          yjs_state_b64: synced.yjsStateB64,
          yjs_sv_b64: synced.stateVectorB64,
          plain_text: safePlainText,
          version: synced.version,
          r2_snapshot_key: prepared.r2SnapshotKey,
          yjs_byte_length: prepared.yjsByteLength,
          yjs_sha256: prepared.yjsSha256,
          updated_by_type: actor.actorType,
          updated_by_id: actor.actorId,
          created_at: nowIso,
          updated_at: nowIso,
        }),
        snapshot: serializeSnapshot({
          id: snapId,
          doc_id: docId,
          org_id: actor.orgId,
          room_id: actor.roomId,
          version: synced.version,
          yjs_state_b64: synced.yjsStateB64,
          plain_text: safePlainText,
          r2_snapshot_key: prepared.r2SnapshotKey,
          yjs_byte_length: prepared.yjsByteLength,
          yjs_sha256: prepared.yjsSha256,
          actor_type: actor.actorType,
          actor_id: actor.actorId,
          restored_from_version: null,
          created_at: nowIso,
        }),
      },
      201,
    );
  });

  app.get("/orgs/:orgId/rooms/:roomId/collab/docs", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const limit = parseCollabListLimit(c.req.query("limit"));
    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const { results } = await readSession.db
      .prepare(
        `SELECT * FROM w3_collab_documents
         WHERE org_id = ? AND room_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?`,
      )
      .bind(actor.orgId, actor.roomId, limit)
      .all<CollabDocRow>();
    applyD1BookmarkHeader(c, readSession);

    try {
      const rows = results ?? [];
      await mapWithConcurrency(rows, COLLAB_HYDRATE_CONCURRENCY, (row) =>
        hydrateDocYjsState(c.env, row),
      );
      return c.json({ docs: rows.map(serializeDoc) });
    } catch (err) {
      if (err instanceof CollabHydrationError) {
        return jsonErr(c, err.status, err.code, err.message);
      }
      throw err;
    }
  });

  app.get("/orgs/:orgId/rooms/:roomId/collab/docs/:docId", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    try {
      const doc = await loadDoc(
        readSession.db,
        actor.orgId,
        actor.roomId,
        c.req.param("docId"),
        c.env,
      );
      if (!doc) {
        return jsonErr(c, 404, "NOT_FOUND", "Collaborative document was not found.");
      }

      const { results: cursorRows } = await readSession.db
        .prepare(
          `SELECT * FROM w3_collab_cursors
           WHERE doc_id = ? AND org_id = ? AND room_id = ?
           ORDER BY updated_at DESC
           LIMIT 100`,
        )
        .bind(doc.id, actor.orgId, actor.roomId)
        .all<CollabCursorRow>();
      applyD1BookmarkHeader(c, readSession);

      return c.json({
        doc: serializeDoc(doc),
        cursors: (cursorRows ?? []).map(serializeCursor),
      });
    } catch (err) {
      if (err instanceof CollabHydrationError) {
        return jsonErr(c, err.status, err.code, err.message);
      }
      throw err;
    }
  });

  app.post("/orgs/:orgId/rooms/:roomId/collab/docs/:docId/sync", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    let doc: CollabDocRow | null;
    try {
      doc = await loadDoc(c.env.DB, actor.orgId, actor.roomId, c.req.param("docId"), c.env);
    } catch (err) {
      if (err instanceof CollabHydrationError) {
        return jsonErr(c, err.status, err.code, err.message);
      }
      throw err;
    }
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

    const roomStub = c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`);
    const synced = await roomStub.w3CollabSync({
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
    let prepared: PreparedYjsStorage | null = null;
    let docUpdatedInPlace: boolean;
    try {
      prepared = await prepareYjsSnapshotStorage(c.env, {
        orgId: actor.orgId,
        roomId: actor.roomId,
        docId: doc.id,
        version: synced.version,
        yjsStateB64: synced.yjsStateB64,
      });

      const batchRes = await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE w3_collab_documents
           SET yjs_state_b64 = ?,
                yjs_sv_b64 = ?,
               plain_text = ?,
               version = ?,
               r2_snapshot_key = ?,
               yjs_byte_length = ?,
               yjs_sha256 = ?,
               updated_by_type = ?,
               updated_by_id = ?,
               updated_at = ?
           WHERE id = ? AND org_id = ? AND room_id = ? AND version < ?`,
        ).bind(
          prepared.inlineYjsStateB64,
          synced.stateVectorB64,
          safePlainText,
          synced.version,
          prepared.r2SnapshotKey,
          prepared.yjsByteLength,
          prepared.yjsSha256,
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
             r2_snapshot_key, yjs_byte_length, yjs_sha256,
             actor_type, actor_id, restored_from_version, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
           ON CONFLICT(doc_id, version) DO NOTHING`,
        ).bind(
          snapId,
          doc.id,
          actor.orgId,
          actor.roomId,
          synced.version,
          prepared.inlineYjsStateB64,
          safePlainText,
          prepared.r2SnapshotKey,
          prepared.yjsByteLength,
          prepared.yjsSha256,
          actor.actorType,
          actor.actorId,
          nowIso,
        ),
      ]);
      docUpdatedInPlace = (batchRes[0]?.meta?.changes ?? 0) > 0;
    } catch (err) {
      await roomStub
        .w3CollabRollbackDoc({
          orgId: actor.orgId,
          roomId: actor.roomId,
          docId: doc.id,
          expectedVersion: synced.version,
          previousVersion: synced.previousVersion,
          previousYjsStateB64: synced.previousYjsStateB64,
        })
        .catch(() => {});
      if (
        prepared?.r2SnapshotKey &&
        hasArtifactsBucket(c.env) &&
        typeof c.env.ARTIFACTS.delete === "function"
      ) {
        await c.env.ARTIFACTS.delete(prepared.r2SnapshotKey).catch(() => {});
      }
      if (err instanceof CollabHydrationError) {
        return jsonErr(c, err.status, err.code, err.message);
      }
      return jsonErr(
        c,
        503,
        "R2_SNAPSHOT_WRITE_FAILED",
        "Failed to persist CRDT document snapshot.",
      );
    }

    try {
      const updatedDoc: CollabDocRow | null = docUpdatedInPlace
        ? {
            ...doc,
            yjs_state_b64: synced.yjsStateB64,
            yjs_sv_b64: synced.stateVectorB64,
            plain_text: safePlainText,
            version: synced.version,
            r2_snapshot_key: prepared.r2SnapshotKey,
            yjs_byte_length: prepared.yjsByteLength,
            yjs_sha256: prepared.yjsSha256,
            updated_by_type: actor.actorType,
            updated_by_id: actor.actorId,
            updated_at: nowIso,
          }
        : await loadDoc(c.env.DB, actor.orgId, actor.roomId, doc.id, c.env);

      const snapRow: CollabSnapshotRow = {
        id: snapId,
        doc_id: doc.id,
        org_id: actor.orgId,
        room_id: actor.roomId,
        version: synced.version,
        yjs_state_b64: synced.yjsStateB64,
        plain_text: safePlainText,
        r2_snapshot_key: prepared.r2SnapshotKey,
        yjs_byte_length: prepared.yjsByteLength,
        yjs_sha256: prepared.yjsSha256,
        actor_type: actor.actorType,
        actor_id: actor.actorId,
        restored_from_version: null,
        created_at: nowIso,
      };

      return c.json({
        doc: updatedDoc ? serializeDoc(updatedDoc) : null,
        snapshot: serializeSnapshot(snapRow),
      });
    } catch (err) {
      if (err instanceof CollabHydrationError) {
        return jsonErr(c, err.status, err.code, err.message);
      }
      throw err;
    }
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

    const limit = parseCollabListLimit(c.req.query("limit"));
    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const doc = await loadDoc(readSession.db, actor.orgId, actor.roomId, c.req.param("docId"));
    if (!doc) {
      return jsonErr(c, 404, "NOT_FOUND", "Collaborative document was not found.");
    }

    const { results } = await readSession.db
      .prepare(
        `SELECT * FROM w3_collab_snapshots
         WHERE doc_id = ? AND org_id = ? AND room_id = ?
         ORDER BY version DESC
         LIMIT ?`,
      )
      .bind(doc.id, actor.orgId, actor.roomId, limit)
      .all<CollabSnapshotRow>();
    applyD1BookmarkHeader(c, readSession);

    try {
      const rows = results ?? [];
      await mapWithConcurrency(rows, COLLAB_HYDRATE_CONCURRENCY, (row) =>
        hydrateSnapshotYjsState(c.env, row),
      );
      return c.json({ versions: rows.map(serializeSnapshot) });
    } catch (err) {
      if (err instanceof CollabHydrationError) {
        return jsonErr(c, err.status, err.code, err.message);
      }
      throw err;
    }
  });

  app.post("/orgs/:orgId/rooms/:roomId/collab/docs/:docId/restore", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    let doc: CollabDocRow | null;
    try {
      doc = await loadDoc(c.env.DB, actor.orgId, actor.roomId, c.req.param("docId"), c.env);
    } catch (err) {
      if (err instanceof CollabHydrationError) {
        return jsonErr(c, err.status, err.code, err.message);
      }
      throw err;
    }
    if (!doc) {
      return jsonErr(c, 404, "NOT_FOUND", "Collaborative document was not found.");
    }

    const body = await readJsonObj(c);
    const version = body?.version;
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
      return jsonErr(c, 400, "INVALID_INPUT", "version must be a positive integer.");
    }

    const rawTargetSnap = await c.env.DB.prepare(
      `SELECT * FROM w3_collab_snapshots
       WHERE doc_id = ? AND org_id = ? AND room_id = ? AND version = ?`,
    )
      .bind(doc.id, actor.orgId, actor.roomId, version)
      .first<CollabSnapshotRow>();
    if (!rawTargetSnap) {
      return jsonErr(c, 404, "NOT_FOUND", "Snapshot version was not found.");
    }

    let targetSnap: CollabSnapshotRow;
    try {
      targetSnap = await hydrateSnapshotYjsState(c.env, rawTargetSnap);
    } catch (err) {
      if (err instanceof CollabHydrationError) {
        return jsonErr(c, err.status, err.code, err.message);
      }
      throw err;
    }

    const roomStub = c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`);
    const synced = await roomStub.w3CollabSync({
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
    let prepared: PreparedYjsStorage | null = null;
    let docUpdatedInPlace: boolean;
    try {
      prepared = await prepareYjsSnapshotStorage(c.env, {
        orgId: actor.orgId,
        roomId: actor.roomId,
        docId: doc.id,
        version: synced.version,
        yjsStateB64: synced.yjsStateB64,
      });

      const batchRes = await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE w3_collab_documents
           SET yjs_state_b64 = ?,
               yjs_sv_b64 = ?,
               plain_text = ?,
               version = ?,
               r2_snapshot_key = ?,
               yjs_byte_length = ?,
               yjs_sha256 = ?,
               updated_by_type = ?,
               updated_by_id = ?,
               updated_at = ?
           WHERE id = ? AND org_id = ? AND room_id = ? AND version < ?`,
        ).bind(
          prepared.inlineYjsStateB64,
          synced.stateVectorB64,
          safePlainText,
          synced.version,
          prepared.r2SnapshotKey,
          prepared.yjsByteLength,
          prepared.yjsSha256,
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
             r2_snapshot_key, yjs_byte_length, yjs_sha256,
             actor_type, actor_id, restored_from_version, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(doc_id, version) DO NOTHING`,
        ).bind(
          snapId,
          doc.id,
          actor.orgId,
          actor.roomId,
          synced.version,
          prepared.inlineYjsStateB64,
          safePlainText,
          prepared.r2SnapshotKey,
          prepared.yjsByteLength,
          prepared.yjsSha256,
          actor.actorType,
          actor.actorId,
          version,
          nowIso,
        ),
      ]);
      docUpdatedInPlace = (batchRes[0]?.meta?.changes ?? 0) > 0;
    } catch (err) {
      await roomStub
        .w3CollabRollbackDoc({
          orgId: actor.orgId,
          roomId: actor.roomId,
          docId: doc.id,
          expectedVersion: synced.version,
          previousVersion: synced.previousVersion,
          previousYjsStateB64: synced.previousYjsStateB64,
        })
        .catch(() => {});
      if (
        prepared?.r2SnapshotKey &&
        hasArtifactsBucket(c.env) &&
        typeof c.env.ARTIFACTS.delete === "function"
      ) {
        await c.env.ARTIFACTS.delete(prepared.r2SnapshotKey).catch(() => {});
      }
      if (err instanceof CollabHydrationError) {
        return jsonErr(c, err.status, err.code, err.message);
      }
      return jsonErr(
        c,
        503,
        "R2_SNAPSHOT_WRITE_FAILED",
        "Failed to persist CRDT document snapshot.",
      );
    }

    await recordRoomActivity(c.env.DB, actor, "collab.doc.restored", doc.id);

    try {
      const updatedDoc: CollabDocRow | null = docUpdatedInPlace
        ? {
            ...doc,
            yjs_state_b64: synced.yjsStateB64,
            yjs_sv_b64: synced.stateVectorB64,
            plain_text: safePlainText,
            version: synced.version,
            r2_snapshot_key: prepared.r2SnapshotKey,
            yjs_byte_length: prepared.yjsByteLength,
            yjs_sha256: prepared.yjsSha256,
            updated_by_type: actor.actorType,
            updated_by_id: actor.actorId,
            updated_at: nowIso,
          }
        : await loadDoc(c.env.DB, actor.orgId, actor.roomId, doc.id, c.env);

      const newSnap: CollabSnapshotRow = {
        id: snapId,
        doc_id: doc.id,
        org_id: actor.orgId,
        room_id: actor.roomId,
        version: synced.version,
        yjs_state_b64: synced.yjsStateB64,
        plain_text: safePlainText,
        r2_snapshot_key: prepared.r2SnapshotKey,
        yjs_byte_length: prepared.yjsByteLength,
        yjs_sha256: prepared.yjsSha256,
        actor_type: actor.actorType,
        actor_id: actor.actorId,
        restored_from_version: version,
        created_at: nowIso,
      };

      return c.json({
        doc: updatedDoc ? serializeDoc(updatedDoc) : null,
        snapshot: serializeSnapshot(newSnap),
      });
    } catch (err) {
      if (err instanceof CollabHydrationError) {
        return jsonErr(c, err.status, err.code, err.message);
      }
      throw err;
    }
  });
}
