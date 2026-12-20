import { themes } from "../../../../packages/brand/src/tokens";
import { inspectApiErrorResponse } from "./errors";
import { ApiError, makeIdempotencyKey, readCsrfCookie, requestJson } from "./kumiro";
import { apiHref } from "./origin";
import { getHuman, notifyUnauthorized } from "./session";

export type W3ActorType = "human" | "employee";
export type CollabCursorStatus = "viewing" | "editing" | "idle";
export type RichArtifactKind = "doc" | "board" | "code" | "canvas" | "media" | "sheet";
export type ArtifactReviewStatus =
  "draft" | "in_review" | "changes_requested" | "approved" | "published";
export type ArtifactReviewAction = "submit_review" | "request_changes" | "approve" | "publish";
export type ArtifactCommentAnchorKind = "line" | "region" | "cell" | "pin";
export type ArtifactExportFormat = "pdf" | "md" | "zip";

export interface CollabCursor {
  doc_id: string;
  org_id: string;
  room_id: string;
  actor_type: W3ActorType;
  actor_id: string;
  display_name: string;
  color: string;
  anchor: number;
  head: number;
  status: CollabCursorStatus;
  updated_at: string;
}

export interface CollabDocRecord {
  id: string;
  org_id: string;
  room_id: string;
  title: string;
  yjs_state_b64: string;
  yjs_sv_b64: string;
  plain_text: string;
  version: number;
  updated_by_type: W3ActorType;
  updated_by_id: string;
  created_at: string;
  updated_at: string;
  cursors: CollabCursor[];
}

export interface CollabVersionSnapshot {
  id: string;
  doc_id: string;
  org_id: string;
  room_id: string;
  version: number;
  yjs_state_b64: string;
  plain_text: string;
  actor_type: W3ActorType;
  actor_id: string;
  restored_from_version: number | null;
  created_at: string;
}

export interface ArtifactReviewRecord {
  id: string;
  artifact_id: string;
  org_id: string;
  room_id: string;
  version: number;
  action: ArtifactReviewAction;
  from_status: string;
  to_status: string;
  reviewer_type: W3ActorType;
  reviewer_id: string;
  note: string | null;
  created_at: string;
}

export interface ArtifactCommentRecord {
  id: string;
  artifact_id: string;
  org_id: string;
  room_id: string;
  anchor_kind: ArtifactCommentAnchorKind;
  anchor_ref: string;
  body: string;
  resolved: boolean;
  resolved_by: string | null;
  resolved_at: string | null;
  author_type: W3ActorType;
  author_id: string;
  created_at: string;
  updated_at: string;
}

export interface RichArtifactRecord {
  id: string;
  org_id: string;
  room_id: string;
  kind: RichArtifactKind;
  title: string;
  doc_id: string | null;
  content_json: string;
  content: Record<string, unknown>;
  r2_key: string | null;
  mime_type: string | null;
  byte_size: number | null;
  sha256: string | null;
  linked_pr_url: string | null;
  review_status: ArtifactReviewStatus;
  current_version: number;
  created_by_type: W3ActorType;
  created_by_id: string;
  created_at: string;
  updated_at: string;
  reviews?: ArtifactReviewRecord[];
  comments?: ArtifactCommentRecord[];
  collab_plain_text?: string | null;
  computed_cells?: Record<string, unknown> | null;
}

export interface ThreadMessageRecord {
  id: string;
  thread_id: string;
  org_id: string;
  room_id: string;
  author_type: W3ActorType;
  author_id: string;
  body: string;
  linked_task_id: string | null;
  created_at: string;
}

export interface MessageThreadRecord {
  id: string;
  org_id: string;
  room_id: string;
  root_event_seq: number | null;
  title: string;
  linked_task_id: string | null;
  summary_text: string | null;
  summarized_at: string | null;
  message_count: number;
  created_by_type: W3ActorType;
  created_by_id: string;
  created_at: string;
  updated_at: string;
  messages: ThreadMessageRecord[];
}

export interface ExternalShareRecord {
  id: string;
  org_id: string;
  room_id: string;
  artifact_id: string;
  share_token?: string;
  share_path?: string;
  allow_export: boolean;
  has_password: boolean;
  expires_at: string;
  revoked_at: string | null;
  view_count: number;
  last_viewed_at: string | null;
  created_by_type: W3ActorType;
  created_by_id: string;
  created_at: string;
}

export { isFeatureDisabledError } from "./errors";

const EXPLICIT_CURSOR_DOCS = new WeakSet<CollabDocRecord>();

/** Returns true when the normalized doc payload explicitly included a `cursors` array. */
export function hasExplicitCursors(doc: CollabDocRecord): boolean {
  return EXPLICIT_CURSOR_DOCS.has(doc);
}

/**
 * Computes the minimal UTF-16 `{ index, delete_count, insert }` delta between two strings,
 * trimming common prefix and suffix without splitting UTF-16 surrogate pairs.
 */
export function computeMinimalTextDelta(
  previousText: string,
  nextText: string,
): { index: number; delete_count: number; insert: string } {
  if (previousText === nextText) {
    return { index: 0, delete_count: 0, insert: "" };
  }
  const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
  const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

  const prevLen = previousText.length;
  const nextLen = nextText.length;
  const minLen = Math.min(prevLen, nextLen);

  let start = 0;
  while (start < minLen && previousText.charCodeAt(start) === nextText.charCodeAt(start)) {
    start += 1;
  }
  if (
    start > 0 &&
    isHighSurrogate(previousText.charCodeAt(start - 1)) &&
    ((start < prevLen && isLowSurrogate(previousText.charCodeAt(start))) ||
      (start < nextLen && isLowSurrogate(nextText.charCodeAt(start))))
  ) {
    start -= 1;
  }

  let prevEnd = prevLen;
  let nextEnd = nextLen;
  while (
    prevEnd > start &&
    nextEnd > start &&
    previousText.charCodeAt(prevEnd - 1) === nextText.charCodeAt(nextEnd - 1)
  ) {
    prevEnd -= 1;
    nextEnd -= 1;
  }
  if (
    (prevEnd < prevLen &&
      isLowSurrogate(previousText.charCodeAt(prevEnd)) &&
      prevEnd > 0 &&
      isHighSurrogate(previousText.charCodeAt(prevEnd - 1))) ||
    (nextEnd < nextLen &&
      isLowSurrogate(nextText.charCodeAt(nextEnd)) &&
      nextEnd > 0 &&
      isHighSurrogate(nextText.charCodeAt(nextEnd - 1)))
  ) {
    prevEnd += 1;
    nextEnd += 1;
  }

  return {
    index: start,
    delete_count: prevEnd - start,
    insert: nextText.slice(start, nextEnd),
  };
}

async function parseFetchError(
  res: Response,
  fallbackCode: string,
  fallbackMessage: string,
): Promise<ApiError> {
  const errText = await res.text().catch(() => "");
  let code = fallbackCode;
  let message = errText || fallbackMessage;
  let parsed: unknown = null;
  if (errText.trim()) {
    try {
      parsed = JSON.parse(errText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const root = parsed as Record<string, unknown>;
        const errObj =
          root.error && typeof root.error === "object" && !Array.isArray(root.error)
            ? (root.error as Record<string, unknown>)
            : root;
        if (typeof errObj.code === "string" && errObj.code.trim()) {
          code = errObj.code;
        }
        if (typeof errObj.message === "string" && errObj.message.trim()) {
          message = errObj.message;
        }
      }
    } catch {
      parsed = null;
      // Keep fallbackCode and raw errText || fallbackMessage
    }
  }
  inspectApiErrorResponse(res.status, parsed);
  return new ApiError(res.status, code, message);
}

function asObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function asRows(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object",
  );
}

function normalizeCursor(row: Record<string, unknown>): CollabCursor {
  return {
    doc_id: String(row.doc_id ?? ""),
    org_id: String(row.org_id ?? ""),
    room_id: String(row.room_id ?? ""),
    actor_type: row.actor_type === "employee" ? "employee" : "human",
    actor_id: String(row.actor_id ?? ""),
    display_name: String(row.display_name ?? row.actor_id ?? "Collaborator"),
    color: String(row.color ?? themes.light.accent),
    anchor: Number(row.anchor ?? 0),
    head: Number(row.head ?? 0),
    status:
      row.status === "viewing" || row.status === "idle" || row.status === "editing"
        ? row.status
        : "editing",
    updated_at: String(row.updated_at ?? ""),
  };
}

function normalizeCollabDoc(row: Record<string, unknown>, extraCursors?: unknown): CollabDocRecord {
  const explicitCursors = Array.isArray(row.cursors) || Array.isArray(extraCursors);
  const cursorsRaw = Array.isArray(row.cursors)
    ? row.cursors
    : Array.isArray(extraCursors)
      ? extraCursors
      : [];
  const record: CollabDocRecord = {
    id: String(row.id ?? ""),
    org_id: String(row.org_id ?? ""),
    room_id: String(row.room_id ?? ""),
    title: String(row.title ?? "Untitled Document"),
    yjs_state_b64: String(row.yjs_state_b64 ?? ""),
    yjs_sv_b64: String(row.yjs_sv_b64 ?? ""),
    plain_text: String(row.plain_text ?? ""),
    version: Number(row.version ?? 1),
    updated_by_type: row.updated_by_type === "employee" ? "employee" : "human",
    updated_by_id: String(row.updated_by_id ?? ""),
    created_at: String(row.created_at ?? ""),
    updated_at: String(row.updated_at ?? ""),
    cursors: asRows(cursorsRaw).map(normalizeCursor),
  };
  if (explicitCursors) {
    EXPLICIT_CURSOR_DOCS.add(record);
  }
  return record;
}

function normalizeSnapshot(row: Record<string, unknown>): CollabVersionSnapshot {
  return {
    id: String(row.id ?? ""),
    doc_id: String(row.doc_id ?? ""),
    org_id: String(row.org_id ?? ""),
    room_id: String(row.room_id ?? ""),
    version: Number(row.version ?? 1),
    yjs_state_b64: String(row.yjs_state_b64 ?? ""),
    plain_text: String(row.plain_text ?? ""),
    actor_type: row.actor_type === "employee" ? "employee" : "human",
    actor_id: String(row.actor_id ?? ""),
    restored_from_version:
      typeof row.restored_from_version === "number" ? row.restored_from_version : null,
    created_at: String(row.created_at ?? ""),
  };
}

function normalizeReview(row: Record<string, unknown>): ArtifactReviewRecord {
  return {
    id: String(row.id ?? ""),
    artifact_id: String(row.artifact_id ?? ""),
    org_id: String(row.org_id ?? ""),
    room_id: String(row.room_id ?? ""),
    version: Number(row.version ?? 1),
    action: (row.action as ArtifactReviewAction) ?? "submit_review",
    from_status: String(row.from_status ?? "draft"),
    to_status: String(row.to_status ?? "in_review"),
    reviewer_type: row.reviewer_type === "employee" ? "employee" : "human",
    reviewer_id: String(row.reviewer_id ?? ""),
    note: typeof row.note === "string" ? row.note : null,
    created_at: String(row.created_at ?? ""),
  };
}

function normalizeComment(row: Record<string, unknown>): ArtifactCommentRecord {
  return {
    id: String(row.id ?? ""),
    artifact_id: String(row.artifact_id ?? ""),
    org_id: String(row.org_id ?? ""),
    room_id: String(row.room_id ?? ""),
    anchor_kind: (row.anchor_kind as ArtifactCommentAnchorKind) ?? "line",
    anchor_ref: String(row.anchor_ref ?? ""),
    body: String(row.body ?? ""),
    resolved: row.resolved === true || row.resolved === 1,
    resolved_by: typeof row.resolved_by === "string" ? row.resolved_by : null,
    resolved_at: typeof row.resolved_at === "string" ? row.resolved_at : null,
    author_type: row.author_type === "employee" ? "employee" : "human",
    author_id: String(row.author_id ?? ""),
    created_at: String(row.created_at ?? ""),
    updated_at: String(row.updated_at ?? ""),
  };
}

function normalizeRichArtifact(
  row: Record<string, unknown>,
  reviewsRaw?: unknown,
  commentsRaw?: unknown,
  topLevel?: Record<string, unknown>,
): RichArtifactRecord {
  const contentObj =
    row.content && typeof row.content === "object" && !Array.isArray(row.content)
      ? (row.content as Record<string, unknown>)
      : asObject(row.content_json);
  const contentJson =
    typeof row.content_json === "string" ? row.content_json : JSON.stringify(contentObj);
  const reviewsList = Array.isArray(row.reviews)
    ? row.reviews
    : Array.isArray(reviewsRaw)
      ? reviewsRaw
      : undefined;
  const commentsList = Array.isArray(row.comments)
    ? row.comments
    : Array.isArray(commentsRaw)
      ? commentsRaw
      : undefined;
  const collabPlainText =
    typeof row.collab_plain_text === "string"
      ? row.collab_plain_text
      : typeof topLevel?.collab_plain_text === "string"
        ? topLevel.collab_plain_text
        : undefined;
  const computedCells =
    row.computed_cells &&
    typeof row.computed_cells === "object" &&
    !Array.isArray(row.computed_cells)
      ? (row.computed_cells as Record<string, unknown>)
      : topLevel?.computed_cells &&
          typeof topLevel.computed_cells === "object" &&
          !Array.isArray(topLevel.computed_cells)
        ? (topLevel.computed_cells as Record<string, unknown>)
        : undefined;

  return {
    id: String(row.id ?? ""),
    org_id: String(row.org_id ?? ""),
    room_id: String(row.room_id ?? ""),
    kind: (row.kind as RichArtifactKind) ?? "doc",
    title: String(row.title ?? "Untitled Artifact"),
    doc_id: typeof row.doc_id === "string" ? row.doc_id : null,
    content_json: contentJson,
    content: contentObj,
    r2_key: typeof row.r2_key === "string" ? row.r2_key : null,
    mime_type: typeof row.mime_type === "string" ? row.mime_type : null,
    byte_size: typeof row.byte_size === "number" ? row.byte_size : null,
    sha256: typeof row.sha256 === "string" ? row.sha256 : null,
    linked_pr_url: typeof row.linked_pr_url === "string" ? row.linked_pr_url : null,
    review_status: (row.review_status as ArtifactReviewStatus) ?? "draft",
    current_version: Number(row.current_version ?? 1),
    created_by_type: row.created_by_type === "employee" ? "employee" : "human",
    created_by_id: String(row.created_by_id ?? ""),
    created_at: String(row.created_at ?? ""),
    updated_at: String(row.updated_at ?? ""),
    ...(reviewsList ? { reviews: asRows(reviewsList).map(normalizeReview) } : {}),
    ...(commentsList ? { comments: asRows(commentsList).map(normalizeComment) } : {}),
    ...(collabPlainText !== undefined ? { collab_plain_text: collabPlainText } : {}),
    ...(computedCells !== undefined ? { computed_cells: computedCells } : {}),
  };
}

function normalizeThreadMessage(row: Record<string, unknown>): ThreadMessageRecord {
  return {
    id: String(row.id ?? ""),
    thread_id: String(row.thread_id ?? ""),
    org_id: String(row.org_id ?? ""),
    room_id: String(row.room_id ?? ""),
    author_type: row.author_type === "employee" ? "employee" : "human",
    author_id: String(row.author_id ?? ""),
    body: String(row.body ?? ""),
    linked_task_id: typeof row.linked_task_id === "string" ? row.linked_task_id : null,
    created_at: String(row.created_at ?? ""),
  };
}

function normalizeThread(
  row: Record<string, unknown>,
  extraMessages?: unknown,
): MessageThreadRecord {
  const msgList = Array.isArray(row.messages)
    ? row.messages
    : Array.isArray(extraMessages)
      ? extraMessages
      : [];
  const messages = asRows(msgList).map(normalizeThreadMessage);
  return {
    id: String(row.id ?? ""),
    org_id: String(row.org_id ?? ""),
    room_id: String(row.room_id ?? ""),
    root_event_seq: typeof row.root_event_seq === "number" ? row.root_event_seq : null,
    title: String(row.title ?? "Untitled Thread"),
    linked_task_id: typeof row.linked_task_id === "string" ? row.linked_task_id : null,
    summary_text: typeof row.summary_text === "string" ? row.summary_text : null,
    summarized_at: typeof row.summarized_at === "string" ? row.summarized_at : null,
    message_count: Number(row.message_count ?? messages.length),
    created_by_type: row.created_by_type === "employee" ? "employee" : "human",
    created_by_id: String(row.created_by_id ?? ""),
    created_at: String(row.created_at ?? ""),
    updated_at: String(row.updated_at ?? ""),
    messages,
  };
}

function normalizeShare(
  row: Record<string, unknown>,
  topLevel?: Record<string, unknown>,
): ExternalShareRecord {
  const token =
    typeof row.share_token === "string"
      ? row.share_token
      : typeof topLevel?.share_token === "string"
        ? topLevel.share_token
        : undefined;
  const path =
    typeof row.share_path === "string"
      ? row.share_path
      : typeof row.share_url === "string"
        ? row.share_url
        : typeof topLevel?.share_path === "string"
          ? topLevel.share_path
          : typeof topLevel?.share_url === "string"
            ? topLevel.share_url
            : token
              ? `/v1/shares/${token}`
              : undefined;
  return {
    id: String(row.id ?? ""),
    org_id: String(row.org_id ?? ""),
    room_id: String(row.room_id ?? ""),
    artifact_id: String(row.artifact_id ?? ""),
    ...(token ? { share_token: token } : {}),
    ...(path ? { share_path: path } : {}),
    allow_export: row.allow_export === true || row.allow_export === 1,
    has_password: Boolean(row.has_password || row.password_protected || row.password_hash),
    expires_at: String(row.expires_at ?? ""),
    revoked_at: typeof row.revoked_at === "string" ? row.revoked_at : null,
    view_count: Number(row.view_count ?? 0),
    last_viewed_at: typeof row.last_viewed_at === "string" ? row.last_viewed_at : null,
    created_by_type: row.created_by_type === "employee" ? "employee" : "human",
    created_by_id: String(row.created_by_id ?? ""),
    created_at: String(row.created_at ?? ""),
  };
}

function roomCollabBase(orgId: string, roomId: string): string {
  return `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/collab`;
}

// ---------------------------------------------------------------------------
// 1. Collaborative CRDT Documents
// ---------------------------------------------------------------------------

export async function listCollabDocs(
  orgId: string,
  roomId: string,
): Promise<{ items: CollabDocRecord[] }> {
  const res = await requestJson<Record<string, unknown>>(`${roomCollabBase(orgId, roomId)}/docs`);
  const raw = res.docs ?? res.items ?? [];
  return { items: asRows(raw).map((r) => normalizeCollabDoc(r)) };
}

export async function createCollabDoc(
  orgId: string,
  roomId: string,
  input: { title: string; initial_text?: string },
): Promise<CollabDocRecord> {
  const res = await requestJson<Record<string, unknown>>(`${roomCollabBase(orgId, roomId)}/docs`, {
    method: "POST",
    body: input,
    idempotencyKey: makeIdempotencyKey("w3doc"),
  });
  const docObj =
    res.doc && typeof res.doc === "object" ? (res.doc as Record<string, unknown>) : res;
  return normalizeCollabDoc(docObj, res.cursors);
}

export async function getCollabDoc(
  orgId: string,
  roomId: string,
  docId: string,
): Promise<CollabDocRecord> {
  const res = await requestJson<Record<string, unknown>>(
    `${roomCollabBase(orgId, roomId)}/docs/${encodeURIComponent(docId)}`,
  );
  const docObj =
    res.doc && typeof res.doc === "object" ? (res.doc as Record<string, unknown>) : res;
  return normalizeCollabDoc(docObj, res.cursors);
}

export async function syncCollabDoc(
  orgId: string,
  roomId: string,
  docId: string,
  input: {
    update_b64?: string;
    text_delta?: { index: number; insert?: string; delete_count?: number };
    replace_text?: string;
    previous_text?: string;
    previous_length?: number;
  },
): Promise<CollabDocRecord> {
  const payload =
    input.update_b64 !== undefined
      ? { update_b64: input.update_b64 }
      : input.text_delta !== undefined
        ? { text_delta: input.text_delta }
        : input.previous_text !== undefined && input.replace_text !== undefined
          ? { text_delta: computeMinimalTextDelta(input.previous_text, input.replace_text) }
          : {
              text_delta: {
                index: 0,
                delete_count: input.previous_length ?? 0,
                insert: input.replace_text ?? "",
              },
            };
  const res = await requestJson<Record<string, unknown>>(
    `${roomCollabBase(orgId, roomId)}/docs/${encodeURIComponent(docId)}/sync`,
    {
      method: "POST",
      body: payload,
      idempotencyKey: makeIdempotencyKey("w3sync"),
    },
  );
  const docObj =
    res.doc && typeof res.doc === "object" ? (res.doc as Record<string, unknown>) : res;
  return normalizeCollabDoc(docObj, res.cursors);
}

export async function updateCollabCursor(
  orgId: string,
  roomId: string,
  docId: string,
  input: {
    anchor: number;
    head: number;
    color?: string;
    status?: CollabCursorStatus;
    display_name?: string;
  },
): Promise<{ cursors: CollabCursor[] }> {
  const res = await requestJson<Record<string, unknown>>(
    `${roomCollabBase(orgId, roomId)}/docs/${encodeURIComponent(docId)}/awareness`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w3cur"),
    },
  );
  const list = Array.isArray(res.cursors) ? res.cursors : res.cursor ? [res.cursor] : [];
  return { cursors: asRows(list).map(normalizeCursor) };
}

export async function listDocVersions(
  orgId: string,
  roomId: string,
  docId: string,
): Promise<{ items: CollabVersionSnapshot[] }> {
  const res = await requestJson<Record<string, unknown>>(
    `${roomCollabBase(orgId, roomId)}/docs/${encodeURIComponent(docId)}/versions`,
  );
  const raw = res.versions ?? res.items ?? [];
  return { items: asRows(raw).map(normalizeSnapshot) };
}

export async function restoreDocVersion(
  orgId: string,
  roomId: string,
  docId: string,
  version: number,
): Promise<CollabDocRecord> {
  const res = await requestJson<Record<string, unknown>>(
    `${roomCollabBase(orgId, roomId)}/docs/${encodeURIComponent(docId)}/restore`,
    {
      method: "POST",
      body: { version },
      idempotencyKey: makeIdempotencyKey("w3rst"),
    },
  );
  const docObj =
    res.doc && typeof res.doc === "object" ? (res.doc as Record<string, unknown>) : res;
  return normalizeCollabDoc(docObj, res.cursors);
}

export const restoreCollabSnapshot = restoreDocVersion;

// ---------------------------------------------------------------------------
// 2. Rich Artifacts & Review Workflow
// ---------------------------------------------------------------------------

export async function listRichArtifacts(
  orgId: string,
  roomId: string,
  opts: { kind?: RichArtifactKind | "all"; review_status?: ArtifactReviewStatus | "all" } = {},
): Promise<{ items: RichArtifactRecord[] }> {
  const params = new URLSearchParams();
  if (opts.kind && opts.kind !== "all") params.set("kind", opts.kind);
  if (opts.review_status && opts.review_status !== "all") {
    params.set("review_status", opts.review_status);
  }
  const qs = params.toString();
  const res = await requestJson<Record<string, unknown>>(
    `${roomCollabBase(orgId, roomId)}/artifacts${qs ? `?${qs}` : ""}`,
  );
  const raw = res.artifacts ?? res.items ?? [];
  return { items: asRows(raw).map((r) => normalizeRichArtifact(r)) };
}

export async function createRichArtifact(
  orgId: string,
  roomId: string,
  input: {
    kind: RichArtifactKind;
    title: string;
    doc_id?: string | null;
    content?: Record<string, unknown>;
    linked_pr_url?: string | null;
    mime_type?: string | null;
  },
  signal?: AbortSignal,
): Promise<RichArtifactRecord> {
  const path = `${roomCollabBase(orgId, roomId)}/artifacts`;
  const idempotencyKey = makeIdempotencyKey("w3art");
  let res: Record<string, unknown>;
  if (signal) {
    if (signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const human = getHuman();
    if (!human) {
      throw new ApiError(401, "SESSION_INVALID", "Not signed in.");
    }
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-idempotency-key": idempotencyKey,
    };
    if (human.token) headers.authorization = `Bearer ${human.token}`;
    const csrf = readCsrfCookie();
    if (csrf) headers["x-csrf-token"] = csrf;
    const rawRes = await fetch(apiHref(path), {
      method: "POST",
      headers,
      body: JSON.stringify(input),
      credentials: "include",
      signal,
    });
    if (rawRes.status === 401) notifyUnauthorized();
    if (!rawRes.ok) {
      throw await parseFetchError(rawRes, "REQUEST_FAILED", `Request failed (${rawRes.status})`);
    }
    res = asObject(await rawRes.text());
  } else {
    res = await requestJson<Record<string, unknown>>(path, {
      method: "POST",
      body: input,
      idempotencyKey,
    });
  }
  const obj =
    res.artifact && typeof res.artifact === "object"
      ? (res.artifact as Record<string, unknown>)
      : res;
  return normalizeRichArtifact(obj, res.reviews, res.comments, res);
}

export async function getRichArtifact(
  orgId: string,
  roomId: string,
  artifactId: string,
): Promise<{
  artifact: RichArtifactRecord;
  reviews: ArtifactReviewRecord[];
  comments: ArtifactCommentRecord[];
}> {
  const res = await requestJson<Record<string, unknown>>(
    `${roomCollabBase(orgId, roomId)}/artifacts/${encodeURIComponent(artifactId)}`,
  );
  const obj =
    res.artifact && typeof res.artifact === "object"
      ? (res.artifact as Record<string, unknown>)
      : res;
  const artifact = normalizeRichArtifact(obj, res.reviews, res.comments, res);
  return {
    artifact,
    reviews: artifact.reviews ?? [],
    comments: artifact.comments ?? [],
  };
}

export async function updateRichArtifact(
  orgId: string,
  roomId: string,
  artifactId: string,
  input: {
    title?: string;
    content?: Record<string, unknown>;
    linked_pr_url?: string | null;
  },
): Promise<RichArtifactRecord> {
  const res = await requestJson<Record<string, unknown>>(
    `${roomCollabBase(orgId, roomId)}/artifacts/${encodeURIComponent(artifactId)}`,
    {
      method: "PUT",
      body: input,
      idempotencyKey: makeIdempotencyKey("w3artupd"),
    },
  );
  const obj =
    res.artifact && typeof res.artifact === "object"
      ? (res.artifact as Record<string, unknown>)
      : res;
  return normalizeRichArtifact(obj, res.reviews, res.comments, res);
}

export async function reviewRichArtifact(
  orgId: string,
  roomId: string,
  artifactId: string,
  input: { action: ArtifactReviewAction; note?: string },
): Promise<{ artifact: RichArtifactRecord; review?: ArtifactReviewRecord }> {
  const res = await requestJson<Record<string, unknown>>(
    `${roomCollabBase(orgId, roomId)}/artifacts/${encodeURIComponent(artifactId)}/review`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w3rev"),
    },
  );
  const obj =
    res.artifact && typeof res.artifact === "object"
      ? (res.artifact as Record<string, unknown>)
      : res;
  const review =
    res.review && typeof res.review === "object"
      ? normalizeReview(res.review as Record<string, unknown>)
      : undefined;
  return {
    artifact: normalizeRichArtifact(obj, res.reviews, res.comments, res),
    ...(review ? { review } : {}),
  };
}

export async function addArtifactComment(
  orgId: string,
  roomId: string,
  artifactId: string,
  input: { anchor_kind: ArtifactCommentAnchorKind; anchor_ref: string; body: string },
): Promise<ArtifactCommentRecord> {
  const res = await requestJson<Record<string, unknown>>(
    `${roomCollabBase(orgId, roomId)}/artifacts/${encodeURIComponent(artifactId)}/comments`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w3cmt"),
    },
  );
  const obj =
    res.comment && typeof res.comment === "object" ? (res.comment as Record<string, unknown>) : res;
  return normalizeComment(obj);
}

export async function resolveArtifactComment(
  orgId: string,
  roomId: string,
  artifactId: string,
  commentId: string,
): Promise<ArtifactCommentRecord> {
  const res = await requestJson<Record<string, unknown>>(
    `${roomCollabBase(orgId, roomId)}/artifacts/${encodeURIComponent(artifactId)}/comments/${encodeURIComponent(commentId)}/resolve`,
    {
      method: "POST",
      body: {},
      idempotencyKey: makeIdempotencyKey("w3cmtr"),
    },
  );
  const obj =
    res.comment && typeof res.comment === "object" ? (res.comment as Record<string, unknown>) : res;
  return normalizeComment(obj);
}

export function exportArtifactUrl(
  orgId: string,
  roomId: string,
  artifactId: string,
  format: ArtifactExportFormat,
): string {
  return apiHref(
    `${roomCollabBase(orgId, roomId)}/artifacts/${encodeURIComponent(artifactId)}/export?format=${encodeURIComponent(format)}`,
  );
}

/** Downloads an artifact export (PDF, Markdown, or ZIP) using Bearer token + credentials. */
export async function downloadArtifactExport(
  orgId: string,
  roomId: string,
  artifactId: string,
  format: ArtifactExportFormat,
  filenameBase?: string,
): Promise<{ filename: string; contentType: string; sizeBytes: number }> {
  const href = exportArtifactUrl(orgId, roomId, artifactId, format);
  const human = getHuman();
  const headers: Record<string, string> = {};
  if (human?.token) {
    headers.authorization = `Bearer ${human.token}`;
  }
  const res = await fetch(href, {
    method: "GET",
    headers,
    credentials: "include",
  });
  if (!res.ok) {
    throw await parseFetchError(res, "EXPORT_FAILED", "Export download failed.");
  }
  const blob = await res.blob();
  const ext = format === "md" ? "md" : format;
  const cleanBase = (filenameBase ?? artifactId)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const filename = `${cleanBase || artifactId}.${ext}`;
  if (
    typeof document !== "undefined" &&
    document.body &&
    typeof document.body.appendChild === "function" &&
    typeof URL.createObjectURL === "function"
  ) {
    const objUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objUrl);
  }
  return {
    filename,
    contentType: res.headers.get("content-type") ?? "application/octet-stream",
    sizeBytes: blob.size,
  };
}

export function artifactMediaUrl(orgId: string, roomId: string, artifactId: string): string {
  return apiHref(
    `${roomCollabBase(orgId, roomId)}/artifacts/${encodeURIComponent(artifactId)}/media`,
  );
}

/** Uploads binary content for a `'media'` artifact using Bearer token + credentials. */
export async function uploadArtifactMedia(
  orgId: string,
  roomId: string,
  artifactId: string,
  fileOrBytes: Blob | ArrayBuffer | ArrayBufferView,
  mimeType?: string,
  signal?: AbortSignal,
): Promise<RichArtifactRecord> {
  const href = artifactMediaUrl(orgId, roomId, artifactId);
  const human = getHuman();
  const resolvedMime =
    (mimeType && mimeType.trim()) ||
    (fileOrBytes instanceof Blob && fileOrBytes.type
      ? fileOrBytes.type
      : "application/octet-stream");
  const headers: Record<string, string> = {
    "content-type": resolvedMime,
    "x-kumiro-raw-media": "1",
    "idempotency-key": makeIdempotencyKey("w3med"),
  };
  if (human?.token) {
    headers.authorization = `Bearer ${human.token}`;
  }
  const csrf = readCsrfCookie();
  if (csrf) {
    headers["x-csrf-token"] = csrf;
  }
  let body: BodyInit;
  if (fileOrBytes instanceof Blob || fileOrBytes instanceof ArrayBuffer) {
    body = fileOrBytes;
  } else {
    const copy = new Uint8Array(fileOrBytes.byteLength);
    copy.set(new Uint8Array(fileOrBytes.buffer, fileOrBytes.byteOffset, fileOrBytes.byteLength));
    body = copy.buffer;
  }
  const res = await fetch(href, {
    method: "POST",
    headers,
    body,
    credentials: "include",
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    throw await parseFetchError(res, "MEDIA_UPLOAD_FAILED", "Media upload failed.");
  }
  const rawText = await res.text();
  const parsed = asObject(rawText);
  const obj =
    parsed.artifact && typeof parsed.artifact === "object"
      ? (parsed.artifact as Record<string, unknown>)
      : parsed;
  return normalizeRichArtifact(obj, parsed.reviews, parsed.comments, parsed);
}

/** Downloads binary content for a `'media'` artifact using Bearer token + credentials. */
export async function downloadArtifactMedia(
  orgId: string,
  roomId: string,
  artifactId: string,
  filenameFallback?: string,
): Promise<{ blob: Blob; filename: string; contentType: string; sizeBytes: number }> {
  const href = artifactMediaUrl(orgId, roomId, artifactId);
  const human = getHuman();
  const headers: Record<string, string> = {};
  if (human?.token) {
    headers.authorization = `Bearer ${human.token}`;
  }
  const res = await fetch(href, {
    method: "GET",
    headers,
    credentials: "include",
  });
  if (!res.ok) {
    throw await parseFetchError(res, "MEDIA_DOWNLOAD_FAILED", "Media download failed.");
  }
  const blob = await res.blob();
  const filename = filenameFallback?.trim() || `${artifactId}.bin`;
  if (
    filenameFallback &&
    typeof document !== "undefined" &&
    document.body &&
    typeof document.body.appendChild === "function" &&
    typeof URL.createObjectURL === "function"
  ) {
    const objUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objUrl);
  }
  return {
    blob,
    filename,
    contentType: res.headers.get("content-type") ?? "application/octet-stream",
    sizeBytes: blob.size,
  };
}

// ---------------------------------------------------------------------------
// 3. Message Threads & Summarization
// ---------------------------------------------------------------------------

export async function listThreads(
  orgId: string,
  roomId: string,
): Promise<{ items: MessageThreadRecord[] }> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/threads`,
  );
  const raw = res.threads ?? res.items ?? [];
  return { items: asRows(raw).map((r) => normalizeThread(r)) };
}

export async function createThread(
  orgId: string,
  roomId: string,
  input: {
    title: string;
    root_event_seq?: number | null;
    linked_task_id?: string | null;
    body?: string;
    initial_message?: string;
  },
): Promise<MessageThreadRecord> {
  const bodyText = input.body ?? input.initial_message;
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/threads`,
    {
      method: "POST",
      body: {
        title: input.title,
        ...(input.root_event_seq !== undefined ? { root_event_seq: input.root_event_seq } : {}),
        ...(input.linked_task_id !== undefined ? { linked_task_id: input.linked_task_id } : {}),
        ...(bodyText ? { body: bodyText } : {}),
      },
      idempotencyKey: makeIdempotencyKey("w3thr"),
    },
  );
  const obj =
    res.thread && typeof res.thread === "object" ? (res.thread as Record<string, unknown>) : res;
  return normalizeThread(obj, res.messages);
}

export async function getThread(
  orgId: string,
  roomId: string,
  threadId: string,
): Promise<MessageThreadRecord> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/threads/${encodeURIComponent(threadId)}`,
  );
  const obj =
    res.thread && typeof res.thread === "object" ? (res.thread as Record<string, unknown>) : res;
  return normalizeThread(obj, res.messages);
}

export async function replyThread(
  orgId: string,
  roomId: string,
  threadId: string,
  input: {
    body: string;
    linked_task_id?: string | null;
    create_task?: { title: string; objective?: string };
  },
): Promise<{ message: ThreadMessageRecord; thread?: MessageThreadRecord }> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/threads/${encodeURIComponent(threadId)}/replies`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w3msg"),
    },
  );
  const msgObj =
    res.message && typeof res.message === "object" ? (res.message as Record<string, unknown>) : res;
  const threadObj =
    res.thread && typeof res.thread === "object" ? (res.thread as Record<string, unknown>) : null;
  return {
    message: normalizeThreadMessage(msgObj),
    ...(threadObj ? { thread: normalizeThread(threadObj, res.messages) } : {}),
  };
}

export async function summarizeThread(
  orgId: string,
  roomId: string,
  threadId: string,
): Promise<MessageThreadRecord> {
  const res = await requestJson<Record<string, unknown>>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/threads/${encodeURIComponent(threadId)}/summarize`,
    {
      method: "POST",
      body: {},
      idempotencyKey: makeIdempotencyKey("w3sum"),
    },
  );
  const obj =
    res.thread && typeof res.thread === "object" ? (res.thread as Record<string, unknown>) : res;
  return normalizeThread(obj, res.messages);
}

// ---------------------------------------------------------------------------
// 4. External Shares
// ---------------------------------------------------------------------------

export async function listArtifactShares(
  orgId: string,
  roomId: string,
  artifactId: string,
): Promise<{ items: ExternalShareRecord[] }> {
  const res = await requestJson<Record<string, unknown>>(
    `${roomCollabBase(orgId, roomId)}/artifacts/${encodeURIComponent(artifactId)}/shares`,
  );
  const raw = res.shares ?? res.items ?? [];
  return { items: asRows(raw).map((r) => normalizeShare(r)) };
}

export async function createArtifactShare(
  orgId: string,
  roomId: string,
  artifactId: string,
  input: { ttl_hours?: number; ttl_seconds?: number; password?: string; allow_export?: boolean },
): Promise<ExternalShareRecord> {
  const ttlHours =
    input.ttl_hours ??
    (input.ttl_seconds !== undefined ? Math.max(1, Math.round(input.ttl_seconds / 3600)) : 24);
  const res = await requestJson<Record<string, unknown>>(
    `${roomCollabBase(orgId, roomId)}/artifacts/${encodeURIComponent(artifactId)}/shares`,
    {
      method: "POST",
      body: {
        ttl_hours: ttlHours,
        ...(input.password ? { password: input.password } : {}),
        ...(input.allow_export !== undefined ? { allow_export: input.allow_export } : {}),
      },
      idempotencyKey: makeIdempotencyKey("w3shr"),
    },
  );
  const obj =
    res.share && typeof res.share === "object" ? (res.share as Record<string, unknown>) : res;
  return normalizeShare(obj, res);
}

export async function revokeShare(
  orgId: string,
  roomId: string,
  shareId: string,
): Promise<ExternalShareRecord> {
  const res = await requestJson<Record<string, unknown>>(
    `${roomCollabBase(orgId, roomId)}/shares/${encodeURIComponent(shareId)}/revoke`,
    {
      method: "POST",
      body: {},
      idempotencyKey: makeIdempotencyKey("w3revshr"),
    },
  );
  const obj =
    res.share && typeof res.share === "object" ? (res.share as Record<string, unknown>) : res;
  return normalizeShare(obj, res);
}
