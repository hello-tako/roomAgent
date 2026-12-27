import type { RoomEnvelope } from "@ai-company/room";

const MAX_ROOM_CONTEXT_BYTES = 16_384;

export function parseJsonArray<T>(raw: unknown): T[] | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : undefined;
  } catch {
    return undefined;
  }
}

export function formatEventForMcp(event: RoomEnvelope): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event.data)) {
    if (key === "mentions_json") {
      const mentions = parseJsonArray<string>(value);
      if (mentions) data.mentions = mentions;
    } else if (key === "attachments_json") {
      const attachments = parseJsonArray<Record<string, unknown>>(value);
      if (attachments) data.attachments = attachments;
    } else if (key === "paths_json") {
      const paths = parseJsonArray<string>(value);
      if (paths) data.paths = paths;
    } else if (key === "options_json") {
      const options = parseJsonArray<Record<string, unknown>>(value);
      if (options && data.options === undefined) data.options = options;
    } else {
      data[key] = value;
    }
  }
  return {
    v: event.v,
    type: event.type,
    event_id: event.event_id,
    seq: event.seq,
    data,
  };
}

export function isRelevantEvent(
  event: RoomEnvelope,
  employeeId: string,
  assignedTaskIds: ReadonlySet<string>,
): boolean {
  const type = event.type;
  if (type === "memory.summary_due") return true;
  if (type === "AGENT_COOLDOWN") return event.data.employee_id === employeeId;
  if (type === "room.paused" || type === "room.resumed") {
    return true;
  }
  if (type.startsWith("elicitation.") || type.startsWith("agent.elicitation.")) {
    const targetEmployee = event.data.employee_id;
    return targetEmployee === undefined || targetEmployee === employeeId;
  }
  if (type === "agent.muted" || type.startsWith("lease.") || type.startsWith("review.")) {
    const targetEmployee = event.data.employee_id;
    return targetEmployee === undefined || targetEmployee === employeeId;
  }
  if (type === "task.available" || type === "task.updated" || type === "task.assigned") {
    const taskId = typeof event.data.task_id === "string" ? event.data.task_id : null;
    if (taskId && assignedTaskIds.has(taskId)) {
      return true;
    }
    return (
      event.data.assignee_id === employeeId ||
      (event.data.dag_update === true &&
        event.data.state === "QUEUED" &&
        event.data.assignee_id === null)
    );
  }
  if (type.startsWith("artifact.")) {
    const taskId = typeof event.data.task_id === "string" ? event.data.task_id : null;
    if (taskId && assignedTaskIds.has(taskId)) {
      return true;
    }
    return event.data.employee_id === employeeId;
  }
  if (type === "message.created") {
    const mentions = parseJsonArray<string>(event.data.mentions_json);
    // Legacy read relevance only. These labels never expand into wake recipients.
    if (mentions?.some((id) => id === employeeId || id === "@all" || id === "@here")) return true;
    const taskId = typeof event.data.task_id === "string" ? event.data.task_id : null;
    if (taskId && assignedTaskIds.has(taskId)) {
      return true;
    }
    return false;
  }
  return false;
}

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function boundRoomContextPayload(payload: {
  summary: Record<string, unknown> | null;
  memory: Array<Record<string, unknown>>;
  recent_messages: Array<Record<string, unknown>>;
  room: Record<string, unknown>;
  members: Array<Record<string, unknown>>;
  my_tasks: Array<Record<string, unknown>>;
  my_leases: Array<Record<string, unknown>>;
  recent_events: Array<Record<string, unknown>>;
  active_artifacts: Array<Record<string, unknown>>;
}): Record<string, unknown> {
  const result = {
    summary: payload.summary,
    memory: [...payload.memory],
    recent_messages: [...payload.recent_messages],
    room: payload.room,
    members: [...payload.members],
    my_tasks: [...payload.my_tasks],
    my_leases: [...payload.my_leases],
    recent_events: [...payload.recent_events],
    active_artifacts: [...payload.active_artifacts],
  };

  while (
    utf8Bytes(JSON.stringify(result)) > MAX_ROOM_CONTEXT_BYTES &&
    result.recent_events.length > 0
  ) {
    result.recent_events.shift();
  }
  while (
    result.recent_messages.length &&
    utf8Bytes(JSON.stringify(result)) > MAX_ROOM_CONTEXT_BYTES
  )
    result.recent_messages.shift();
  while (
    utf8Bytes(JSON.stringify(result)) > MAX_ROOM_CONTEXT_BYTES &&
    result.active_artifacts.length > 0
  ) {
    result.active_artifacts.pop();
  }
  while (utf8Bytes(JSON.stringify(result)) > MAX_ROOM_CONTEXT_BYTES && result.my_tasks.length > 0) {
    result.my_tasks.pop();
  }
  while (utf8Bytes(JSON.stringify(result)) > MAX_ROOM_CONTEXT_BYTES && result.members.length > 0) {
    result.members.pop();
  }
  for (const rows of [result.recent_messages, result.my_leases])
    while (rows.length && utf8Bytes(JSON.stringify(result)) > MAX_ROOM_CONTEXT_BYTES) rows.shift();
  while (result.memory.length && utf8Bytes(JSON.stringify(result)) > MAX_ROOM_CONTEXT_BYTES)
    result.memory.pop();
  if (utf8Bytes(JSON.stringify(result)) > MAX_ROOM_CONTEXT_BYTES)
    return { ...result, room: { id: result.room.id }, summary: null };
  return result;
}
