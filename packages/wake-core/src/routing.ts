import { evaluateWakeTargets } from "./eligibility.js";
import type { RoomWakeState, WakeEvent, WakeTarget } from "./types.js";
function strings(value: unknown): string[] {
  if (Array.isArray(value))
    return value
      .filter((v): v is string => typeof v === "string")
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean);
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? strings(parsed) : [];
    } catch {
      return [];
    }
  }
  return [];
}
function selectAgent(room: RoomWakeState, skills: string[], actor?: string): string | undefined {
  return room.agents
    ?.filter(
      (agent) =>
        agent.employee_id !== actor &&
        (agent.status === "idle" || agent.status === "online") &&
        skills.every((skill) =>
          agent.skills?.some((owned) => owned.trim().toLowerCase() === skill),
        ),
    )
    .sort(
      (a, b) =>
        (b.priority ?? 0) - (a.priority ?? 0) ||
        (a.active_work_count ?? 0) - (b.active_work_count ?? 0) ||
        a.employee_id.localeCompare(b.employee_id),
    )[0]?.employee_id;
}
export function routeWakeTargets(event: WakeEvent, room: RoomWakeState = {}): WakeTarget[] {
  const direct = evaluateWakeTargets(event, room);
  if (event.type === "task.completed") {
    const downstream = Array.isArray(event.data.downstream_tasks)
      ? event.data.downstream_tasks
      : [];
    const unowned = downstream.find((raw) => {
      if (!raw || typeof raw !== "object") return false;
      const item = raw as Record<string, unknown>;
      return (
        !item.assignee_id &&
        (item.ready === true || item.dependencies_completed === true) &&
        strings(item.skills_required ?? item.skills_required_json).length > 0
      );
    });
    if (unowned) {
      const item = unowned as Record<string, unknown>;
      const employee_id = selectAgent(
        room,
        strings(item.skills_required ?? item.skills_required_json),
        event.actor_id,
      );
      if (employee_id) return [{ employee_id, reason: "auto_claim", event }];
    }
  }
  if (direct.length > 0 && direct.some((target) => target.reason !== "auto_claim")) return direct;
  if (room.paused || !["task.created", "task.assigned", "task.completed"].includes(event.type))
    return [];
  if (typeof event.data.assignee_id === "string") return [];
  const employee_id = selectAgent(
    room,
    strings(event.data.skills_required ?? event.data.skills_required_json),
    event.actor_id,
  );
  return employee_id ? [{ employee_id, reason: "auto_claim", event }] : [];
}
