import type { TaskCommandName } from "@ai-company/domain";
import type { RoomData } from "./protocol";

interface RoomDecisionShape {
  decision: "ALLOW" | "DENY";
  reason: string;
  seq: number;
}

// System events that have a first-class MCP wake contract. Keep this allowlist
// tight so internal timeline notes never become unsolicited agent executions.
export const MCP_WAKE_EVENT_TYPES = new Set(["task.created", "review.requested", "lease.expiring"]);

export function isMcpWakeEventType(type: string): boolean {
  return MCP_WAKE_EVENT_TYPES.has(type);
}

export const WS_AUTH_TIMEOUT_MS = 10_000;
export const TYPING_THROTTLE_MS = 800;
export const TYPING_TTL_MS = 5_000;

export const TASK_PERMISSION = {
  "task.available": "task.create",
  "task.updated": "task.assign",
} as const;

export function clientTaskCommand(type: string): TaskCommandName | null {
  if (type === "task.ack") {
    return "ack";
  }
  if (type === "task.start") {
    return "start";
  }
  if (type === "task.submit") {
    return "submit";
  }
  return null;
}

export function deny(reason: string, seq: number): RoomDecisionShape {
  return { decision: "DENY", reason, seq };
}

export function allow(seq: number): RoomDecisionShape {
  return { decision: "ALLOW", reason: "ALLOWED", seq };
}

export function parseData(body: string): RoomData {
  const value: unknown = JSON.parse(body);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const data: RoomData = {};
  for (const [key, item] of Object.entries(value)) {
    if (
      typeof item === "string" ||
      typeof item === "number" ||
      typeof item === "boolean" ||
      item === null
    ) {
      data[key] = item;
    } else if (key === "options" && Array.isArray(item)) {
      (data as Record<string, unknown>)[key] = item;
    }
  }
  return data;
}

export function alreadyMember(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("room_memberships.org_id");
}

export function tenantMismatch(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("TENANT_MISMATCH");
}
