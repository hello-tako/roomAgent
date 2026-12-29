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

/** In-memory registry of recently enqueued wakes (best-effort; lost on DO eviction). */
export class InflightWakeRegistry {
  private readonly wakes = new Map<string, InflightWake>();

  constructor(
    private readonly ttlMs = 120_000,
    private readonly maxSize = 256,
  ) {}

  record(wake: InflightWake): void {
    this.prune(wake.startedAtMs);
    this.wakes.delete(wake.agentId);
    if (this.wakes.size >= this.maxSize) {
      this.wakes.delete(this.wakes.keys().next().value!);
    }
    this.wakes.set(wake.agentId, wake);
  }

  prune(nowMs: number): void {
    for (const [id, w] of this.wakes) {
      if (w.startedAtMs + this.ttlMs <= nowMs) this.wakes.delete(id);
    }
  }

  /** Select, remove and return the agent ids a message cancels. */
  cancel(msg: InterruptMessage, scope: InterruptScope, nowMs: number): string[] {
    this.prune(nowMs);
    const ids = selectWakesToCancel(msg, [...this.wakes.values()], scope);
    for (const id of ids) this.wakes.delete(id);
    return ids;
  }

  get size(): number {
    return this.wakes.size;
  }
}
