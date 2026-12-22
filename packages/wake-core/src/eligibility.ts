import type { RoomWakeState, WakeEvent, WakeTarget } from "./types.js";

const asStrings = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  if (typeof value === "string") {
    try {
      const list: unknown = JSON.parse(value);
      return Array.isArray(list) ? asStrings(list) : [];
    } catch {
      return [];
    }
  }
  return [];
};
const state = (event: WakeEvent) =>
  String(event.data.state ?? event.data.status ?? "").toUpperCase();
const target = (
  event: WakeEvent,
  employee_id: string,
  reason: WakeTarget["reason"],
): WakeTarget => ({ employee_id, reason, event });

export function evaluateWakeTargets(event: WakeEvent, room: RoomWakeState = {}): WakeTarget[] {
  if (room.paused) return [];
  const d = event.data;
  const actor = event.actor_id ?? d.actor_id;
  if (
    d.agent_turn_paused ||
    (event.actor_type === "external_chat" && !d.bridge_allow_agent_trigger)
  )
    return [];
  switch (event.type) {
    case "message.created": {
      if (d.no_wake === true || d.intent === "ack") return [];
      return [...new Set(asStrings(d.mentions ?? d.mentions_json))]
        .filter((id) => id && !id.startsWith("@") && id !== actor)
        .map((id) => target(event, id, "message.created"));
    }
    case "task.created":
    case "task.assigned": {
      const id = typeof d.assignee_id === "string" ? d.assignee_id : "";
      const deps = Array.isArray(d.depends_on) ? d.depends_on : asStrings(d.depends_on_json);
      const completed = new Set([
        ...(room.completed_task_ids ?? []),
        ...asStrings(d.completed_task_ids),
      ]);
      const depsReady =
        d.dependencies_completed !== false &&
        deps.every((x) => typeof x === "string" && completed.has(x));
      return id && depsReady && ["CREATED", "IN_PROGRESS"].includes(state(event)) && id !== actor
        ? [target(event, id, event.type as "task.created" | "task.assigned")]
        : [];
    }
    case "task.handoff": {
      const id = typeof d.to_employee_id === "string" ? d.to_employee_id : "";
      const from = typeof d.from_employee_id === "string" ? d.from_employee_id : actor;
      const count = Number(d.handoff_count ?? 0);
      return id &&
        id !== from &&
        count <= Math.min(8, room.max_handoffs ?? 8) &&
        !["CANCELLED", "BLOCKED_HUMAN"].includes(state(event))
        ? [target(event, id, "task.handoff")]
        : [];
    }
    case "task.completed": {
      const downstream = Array.isArray(d.downstream_tasks) ? d.downstream_tasks : [];
      const out: WakeTarget[] = [];
      for (const raw of downstream) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        if (item.ready !== true && item.dependencies_completed !== true) continue;
        if (typeof item.assignee_id === "string" && item.assignee_id !== actor)
          out.push(target(event, item.assignee_id, "task.completed"));
        else if (
          !item.assignee_id &&
          asStrings(item.skills_required ?? item.skills_required_json).length
        ) {
          const skills = asStrings(item.skills_required ?? item.skills_required_json);
          const candidate = (room.agents ?? []).find(
            (a) =>
              a.employee_id !== actor &&
              a.status === "idle" &&
              skills.every((s) => a.skills?.includes(s)),
          );
          if (candidate && candidate.employee_id !== actor)
            out.push(target(event, candidate.employee_id, "auto_claim"));
        }
      }
      return out;
    }
    case "artifact.submitted": {
      const reviewer =
        typeof d.reviewer_employee_id === "string"
          ? d.reviewer_employee_id
          : room.reviewer_employee_id;
      const author = typeof d.author_employee_id === "string" ? d.author_employee_id : actor;
      return reviewer && reviewer !== author ? [target(event, reviewer, "artifact.submitted")] : [];
    }
    case "review.submitted": {
      if (d.verdict !== "changes_requested") return [];
      const id = typeof d.assignee_id === "string" ? d.assignee_id : "";
      return id && id !== actor ? [target(event, id, "review.submitted")] : [];
    }
    default:
      return [];
  }
}

export function normalizeWake(e: WakeEvent): WakeEvent {
  const data = { ...e.data };
  let type = e.type;
  if (type === "room.message" || type === "mention.created" || type === "wake.dispatch") {
    if (
      data.mentions === undefined &&
      data.mentions_json === undefined &&
      typeof data.target_employee_id === "string"
    ) {
      data.mentions = [data.target_employee_id];
    }
    type = "message.created";
  } else if (type === "ambient.wake" || type === "task.ready") {
    const targetEmp =
      typeof data.target_employee_id === "string"
        ? data.target_employee_id
        : typeof data.assignee_id === "string"
          ? data.assignee_id
          : null;
    if (targetEmp && data.mentions === undefined && data.mentions_json === undefined) {
      data.mentions = [targetEmp];
    }
    type = "message.created";
  }
  if (
    type === "message.created" &&
    data.mentions === undefined &&
    data.mentions_json === undefined
  ) {
    if (typeof data.target_employee_id === "string") {
      data.mentions = [data.target_employee_id];
    }
  }
  if (type === "task.handoff_note") type = "task.handoff";
  if (type === "task.updated" && data.dag_update && data.state === "QUEUED") type = "task.assigned";
  if (type === "task.assigned" && data.state === "QUEUED") data.state = "CREATED";
  if (type === "task.updated" && data.state === "COMPLETED") type = "task.completed";
  if (type === "artifact.review_note" && data.assignee_id) type = "review.submitted";
  if (type === "review.submitted" && data.verdict === "request_changes")
    data.verdict = "changes_requested";
  const actor_id = String(data.actor_id ?? e.actor_id ?? "");
  const actor_type = String(
    data.actor_type ?? e.actor_type ?? (actor_id.startsWith("emp_") ? "employee" : "system"),
  );
  return { ...e, data, type, actor_id, actor_type };
}
