// Pure helpers for thread replies (split out of room-do.ts; behavior unchanged).

export const THREAD_WAKE_MAX_TARGETS = 10;
export const THREAD_WAKE_BODY_MAX = 1800;

export interface ThreadReplyBroadcastInput {
  roomId: string;
  threadId: string;
  parentSeq: number | null;
  message: Record<string, unknown>;
  messageCount: number;
}

export function threadWakeIdempotencyKey(messageId: string): string {
  return `thr_${messageId.slice(-24)}`;
}

export function buildThreadReplyBroadcast(
  input: ThreadReplyBroadcastInput,
  eventId: string,
  nowIso: string,
) {
  return {
    v: 1,
    type: "thread.reply.created",
    event_id: eventId,
    ts: nowIso,
    data: {
      room_id: input.roomId,
      thread_id: input.threadId,
      parent_seq: input.parentSeq,
      root_event_seq: input.parentSeq,
      message: input.message,
      message_count: input.messageCount,
    },
  };
}

export function selectThreadWakeTargets(
  targets: readonly string[],
  actorType: string,
  actorId: string,
): string[] {
  return targets
    .filter((id) => !(actorType === "employee" && id === actorId))
    .slice(0, THREAD_WAKE_MAX_TARGETS);
}

export function buildThreadWakePushData(input: {
  roomId: string;
  refSeq: number;
  threadId: string;
  messageId: string;
  actorType: string;
  actorId: string;
  body: string;
  nowIso: string;
}) {
  return {
    room_id: input.roomId,
    room_seq: input.refSeq,
    thread_id: input.threadId,
    message_id: input.messageId,
    event_type: "thread.reply.created",
    actor_type: input.actorType,
    actor_id: input.actorId,
    body: input.body.slice(0, THREAD_WAKE_BODY_MAX),
    at: input.nowIso,
  };
}
