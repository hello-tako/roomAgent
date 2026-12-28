/** V14 P0/S4: presence rules split out of room-do.ts (pure move, no behavior change). */

export type Presence = "online" | "busy" | "idle" | "away" | "offline" | "overloaded";

/** No heartbeat for this long moves an online member to idle. */
export const IDLE_DECAY_MS = 90_000;
/** No heartbeat for this long moves an online/idle/overloaded member to offline. */
export const OFFLINE_DECAY_MS = 300_000;

/** Rows that can still decay (have a heartbeat and are not already idle-terminal). */
export const PRESENCE_DECAY_CANDIDATES_SQL = `SELECT employee_id, state, last_heartbeat_at_ms FROM presence WHERE last_heartbeat_at_ms > 0 AND state IN ('online', 'idle', 'overloaded')`;

/**
 * Next presence after `ageMs` without a heartbeat, or null when nothing changes.
 * Offline wins once the offline window passes; only `online` decays to `idle`.
 */
export function decayedPresence(state: Presence, ageMs: number): Presence | null {
  const next: Presence | null =
    ageMs >= OFFLINE_DECAY_MS
      ? "offline"
      : ageMs >= IDLE_DECAY_MS && state === "online"
        ? "idle"
        : null;
  if (!next || next === state) return null;
  return next;
}

/** When the next decay step for this row is due (epoch ms), for alarm scheduling. */
export function presenceDecayDueAt(state: string, lastHeartbeatAtMs: number): number {
  return lastHeartbeatAtMs + (state === "online" ? IDLE_DECAY_MS : OFFLINE_DECAY_MS);
}
