/**
 * Unified Nervous System helpers for RoomDO (V14-011 & V14-012):
 * - 3-lane wake coalescing (`P0` 100ms, `P1` 400ms, `P2` 1500ms)
 * - Progress-aware anti-loop (`idle_chatter_turns` vs `productive_mission_hops` + `REVIEW_DEADLOCK`)
 * - Room Autopilot modes (`L1` Assist, `L2` Guided, `L3` Autopilot)
 */

export type RoomAutopilotMode = "L1" | "L2" | "L3";
export type WakeLane = "P0" | "P1" | "P2";

export const DEFAULT_AUTOPILOT_MODE: RoomAutopilotMode = "L2";
export const DEFAULT_WAKES_PER_MIN_CAP = 30;
export const REVIEW_DEADLOCK_THRESHOLD = 4;

export const AUTOPILOT_MISSION_HOP_CAP: Readonly<Record<RoomAutopilotMode, number>> = {
  L1: 12,
  L2: 40,
  L3: 100,
};

export const AUTOPILOT_IDLE_CHAT_CAP: Readonly<Record<RoomAutopilotMode, number>> = {
  L1: 3,
  L2: 4,
  L3: 4,
};

export const WAKE_COALESCE_WINDOW_MS: Readonly<Record<WakeLane, number>> = {
  P0: 100,
  P1: 400,
  P2: 1_500,
};

export interface WakeOutboxEventItem {
  seq: number;
  event_id: string;
  actor_type: string;
  actor_id: string;
  body: string;
  mentioned: boolean;
  thread_id?: string | null;
  trigger_message_id?: string | null;
  at: string;
}

export interface RoomAutopilotStatus {
  turn_cap: number;
  turns: number;
  reason: string | null;
  cooldown_until: string | null;
  autopilot_mode: RoomAutopilotMode;
  idle_chatter_turns: number;
  idle_chat_cap: number;
  productive_mission_hops: number;
  mission_hop_cap: number;
  wakes_per_min_cap: number;
  review_deadlock_count: number;
}

export function isRoomAutopilotMode(value: unknown): value is RoomAutopilotMode {
  return value === "L1" || value === "L2" || value === "L3";
}

export function normalizeAutopilotMode(value: unknown): RoomAutopilotMode {
  return isRoomAutopilotMode(value) ? value : DEFAULT_AUTOPILOT_MODE;
}

export function classifyWakeLane(input: {
  mentioned: boolean;
  eventType?: string;
  actorType: string;
}): WakeLane {
  if (
    input.mentioned ||
    input.eventType === "task.assigned" ||
    input.eventType === "task.ready" ||
    input.eventType === "review.requested" ||
    input.eventType === "decision.resolved"
  ) {
    return "P0";
  }
  if (
    input.eventType === "schedule.fired" ||
    input.eventType === "artifact.created" ||
    input.eventType === "task.updated" ||
    input.actorType === "human"
  ) {
    return "P1";
  }
  return "P2";
}

/**
 * Formats 1 or more coalesced wake events into a concise body string for downstream
 * Cloud Runners, Push Webhooks, and Email Wakes.
 */
export function buildCoalescedWakeBody(items: readonly WakeOutboxEventItem[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0]!.body.slice(0, 1500);
  const firstSeq = items[0]!.seq;
  const lastSeq = items[items.length - 1]!.seq;
  const lines = items.map(
    (item) =>
      `[seq #${item.seq} ${item.actor_id}]: ${item.body.replace(/\s+/g, " ").slice(0, 260)}`,
  );
  return `[Coalesced ${items.length} events: seq #${firstSeq}..#${lastSeq}]\n${lines.join("\n")}`.slice(
    0,
    1500,
  );
}
