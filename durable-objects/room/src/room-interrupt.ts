/** V14 P2: human interrupt (behind KUMIRO_V14_HUMAN_INTERRUPT). Pure decision helpers. */

export type InterruptScope = "room" | "thread";

export interface InflightWake {
  agentId: string;
  threadId: string | null;
  /** Turn-chain depth of the in-flight wake (0 = woken directly by a human). */
  chainDepth: number;
  startedAtMs: number;
}

export interface InterruptMessage {
  senderKind: "human" | "agent" | "system";
  threadId: string | null;
  /** Explicit stop intent, e.g. a "/stop" command; cancels across threads. */
  stop?: boolean;
}

export function humanInterruptEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

export function parseInterruptScope(raw: string | undefined): InterruptScope {
  return raw === "room" ? "room" : "thread";
}

/** True when the text is exactly a stop command (case-insensitive, surrounding space ignored). */
export function isStopCommand(text: string): boolean {
  return /^\/(stop|cancel)$/i.test(text.trim());
}

/**
 * Which in-flight wakes a new message cancels. Only human messages interrupt. Default scope is the
 * message's own thread (room-level messages, threadId null, cancel room-level wakes); scope "room"
 * or an explicit stop cancels every in-flight wake in the room. Returns agent ids, sorted, unique.
 */
export function selectWakesToCancel(
  msg: InterruptMessage,
  inflight: readonly InflightWake[],
  scope: InterruptScope,
): string[] {
  if (msg.senderKind !== "human") return [];
  const all = scope === "room" || msg.stop === true;
  const ids = new Set<string>();
  for (const w of inflight) {
    if (all || w.threadId === msg.threadId) ids.add(w.agentId);
  }
  return [...ids].sort();
}
