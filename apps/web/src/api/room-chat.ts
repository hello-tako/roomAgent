import { normalizeRoomEvent, requestJson, type RawRoomEvent, type RoomEvent } from "./kumiro";

const AUTH_OPTIONS = { auth: true, credentials: "include" as const };

function roomPath(orgId: string, roomId: string, suffix = ""): string {
  return `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}${suffix}`;
}

function taskPath(orgId: string, taskId: string, suffix = ""): string {
  return `/orgs/${encodeURIComponent(orgId)}/tasks/${encodeURIComponent(taskId)}${suffix}`;
}

export interface RoomMessageSearchHit {
  seq: number;
  body: string;
  snippet: string;
}

export interface RoomMessageSearchResponse {
  items: RoomMessageSearchHit[];
  query: string;
}

export interface RoomMessagesPageResponse {
  room_id: string;
  head_seq: number;
  events: RoomEvent[];
  has_more: boolean;
}

export interface RoomReactionGroup {
  seq: number;
  emoji: string;
  count: number;
  actor_ids: string[];
  reacted: boolean;
}

export interface RoomReactionMutationResponse {
  ok: boolean;
  seq: number;
  emoji: string;
}

export interface RoomReadReceipt {
  user_id: string;
  display_name: string | null;
  last_read_seq: number;
  updated_at: string;
}

export interface PutRoomReadReceiptResponse {
  ok: boolean;
  room_id: string;
  user_id: string;
  last_read_seq: number;
}

export interface RoomTypingResponse {
  ok: boolean;
  throttled: boolean;
}

export interface TaskComment {
  id: string;
  org_id: string;
  room_id: string;
  task_id: string;
  actor_type: "human" | "agent" | "system";
  actor_id: string;
  actor_name: string | null;
  body: string;
  created_at: string;
}

export interface ListTaskCommentsResponse {
  items: TaskComment[];
  next_cursor: string | null;
}

export function searchRoomMessages(
  orgId: string,
  roomId: string,
  q: string,
  limit = 20,
): Promise<RoomMessageSearchResponse> {
  const params = new URLSearchParams({ q, limit: String(limit) });
  return requestJson<RoomMessageSearchResponse>(
    roomPath(orgId, roomId, `/messages/search?${params.toString()}`),
    AUTH_OPTIONS,
  );
}

export async function listRoomMessagesPage(
  orgId: string,
  roomId: string,
  opts?: { before?: number; sinceSeq?: number; limit?: number },
): Promise<RoomMessagesPageResponse> {
  const params = new URLSearchParams();
  if (opts?.before !== undefined) {
    params.set("before", String(opts.before));
  }
  if (opts?.sinceSeq !== undefined) {
    params.set("since_seq", String(opts.sinceSeq));
  }
  if (opts?.limit !== undefined) {
    params.set("limit", String(opts.limit));
  }
  const qs = params.toString();
  const res = await requestJson<{
    room_id: string;
    head_seq: number;
    events: RawRoomEvent[];
    has_more?: boolean;
  }>(roomPath(orgId, roomId, `/messages${qs ? `?${qs}` : ""}`), AUTH_OPTIONS);
  return {
    room_id: res.room_id ?? roomId,
    head_seq: res.head_seq,
    events: (res.events ?? []).map((e) => normalizeRoomEvent(e, roomId)),
    has_more: Boolean(res.has_more),
  };
}

export function listRoomReactions(
  orgId: string,
  roomId: string,
  opts: { seqs?: number[]; sinceSeq?: number; limit?: number },
): Promise<{ items: RoomReactionGroup[] }> {
  if (opts.seqs !== undefined) {
    if (opts.seqs.length === 0) {
      return Promise.resolve({ items: [] });
    }
    const seqsParam = opts.seqs.map((n) => encodeURIComponent(String(n))).join(",");
    return requestJson<{ items: RoomReactionGroup[] }>(
      roomPath(orgId, roomId, `/reactions?seqs=${seqsParam}`),
      AUTH_OPTIONS,
    );
  }
  const params = new URLSearchParams();
  if (opts.sinceSeq !== undefined) {
    params.set("since_seq", String(opts.sinceSeq));
  }
  if (opts.limit !== undefined) {
    params.set("limit", String(opts.limit));
  }
  const qs = params.toString();
  return requestJson<{ items: RoomReactionGroup[] }>(
    roomPath(orgId, roomId, `/reactions${qs ? `?${qs}` : ""}`),
    AUTH_OPTIONS,
  );
}

export function addRoomReaction(
  orgId: string,
  roomId: string,
  seq: number,
  emoji: string,
): Promise<RoomReactionMutationResponse> {
  return requestJson<RoomReactionMutationResponse>(
    roomPath(orgId, roomId, `/messages/${encodeURIComponent(String(seq))}/reactions`),
    {
      ...AUTH_OPTIONS,
      method: "POST",
      body: { emoji },
    },
  );
}

export function removeRoomReaction(
  orgId: string,
  roomId: string,
  seq: number,
  emoji: string,
): Promise<RoomReactionMutationResponse> {
  return requestJson<RoomReactionMutationResponse>(
    roomPath(
      orgId,
      roomId,
      `/messages/${encodeURIComponent(String(seq))}/reactions/${encodeURIComponent(emoji)}`,
    ),
    {
      ...AUTH_OPTIONS,
      method: "DELETE",
    },
  );
}

export function putRoomReadReceipt(
  orgId: string,
  roomId: string,
  lastReadSeq: number,
): Promise<PutRoomReadReceiptResponse> {
  return requestJson<PutRoomReadReceiptResponse>(roomPath(orgId, roomId, "/read-receipt"), {
    ...AUTH_OPTIONS,
    method: "PUT",
    body: { last_read_seq: lastReadSeq },
  });
}

export function listRoomReadReceipts(
  orgId: string,
  roomId: string,
): Promise<{ items: RoomReadReceipt[] }> {
  return requestJson<{ items: RoomReadReceipt[] }>(
    roomPath(orgId, roomId, "/read-receipts"),
    AUTH_OPTIONS,
  );
}

export function postRoomTyping(
  orgId: string,
  roomId: string,
  isTyping: boolean,
): Promise<RoomTypingResponse> {
  return requestJson<RoomTypingResponse>(roomPath(orgId, roomId, "/typing"), {
    ...AUTH_OPTIONS,
    method: "POST",
    body: { is_typing: isTyping },
  });
}

export function listTaskComments(
  orgId: string,
  taskId: string,
  opts?: { limit?: number; cursor?: string },
): Promise<ListTaskCommentsResponse> {
  const params = new URLSearchParams();
  if (opts?.limit !== undefined) {
    params.set("limit", String(opts.limit));
  }
  if (opts?.cursor !== undefined) {
    params.set("cursor", opts.cursor);
  }
  const qs = params.toString();
  return requestJson<ListTaskCommentsResponse>(
    taskPath(orgId, taskId, `/comments${qs ? `?${qs}` : ""}`),
    AUTH_OPTIONS,
  );
}

export function createTaskComment(
  orgId: string,
  taskId: string,
  body: string,
): Promise<{ comment: TaskComment }> {
  return requestJson<{ comment: TaskComment }>(taskPath(orgId, taskId, "/comments"), {
    ...AUTH_OPTIONS,
    method: "POST",
    body: { body },
  });
}

export function deleteTaskComment(
  orgId: string,
  taskId: string,
  commentId: string,
): Promise<{ ok: boolean; id: string }> {
  return requestJson<{ ok: boolean; id: string }>(
    taskPath(orgId, taskId, `/comments/${encodeURIComponent(commentId)}`),
    {
      ...AUTH_OPTIONS,
      method: "DELETE",
    },
  );
}
