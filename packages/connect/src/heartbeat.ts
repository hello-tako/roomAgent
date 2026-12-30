/**
 * V14 P5 (lane E13): local agent heartbeat scheduler. Pure module, not wired yet.
 * Computes the next heartbeat delay (jittered interval, exponential backoff on
 * failures) and builds a minimal heartbeat payload. No timers, no network.
 * Flag: KUMIRO_V14_HEARTBEAT=1 (default off).
 */
export const HEARTBEAT_FLAG = "KUMIRO_V14_HEARTBEAT";

export function heartbeatEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[HEARTBEAT_FLAG] === "1";
}

export interface HeartbeatPolicy {
  intervalMs: number;
  maxBackoffMs: number;
  jitterRatio: number;
}

export const DEFAULT_HEARTBEAT_POLICY: HeartbeatPolicy = {
  intervalMs: 30_000,
  maxBackoffMs: 300_000,
  jitterRatio: 0.2,
};

/** Delay before the next heartbeat. `rand` returns [0,1) (injectable for tests). */
export function nextHeartbeatDelayMs(
  consecutiveFailures: number,
  policy: HeartbeatPolicy = DEFAULT_HEARTBEAT_POLICY,
  rand: () => number = Math.random,
): number {
  const fails = Math.max(
    0,
    Math.floor(Number.isFinite(consecutiveFailures) ? consecutiveFailures : 0),
  );
  const base = Math.min(policy.maxBackoffMs, policy.intervalMs * 2 ** Math.min(fails, 20));
  const ratio = Math.min(1, Math.max(0, policy.jitterRatio));
  const r = Math.min(1, Math.max(0, rand()));
  const jitter = base * ratio * (r * 2 - 1);
  return Math.max(1, Math.round(base + jitter));
}

export interface HeartbeatPayload {
  agent: string;
  ts: number;
  status: "idle" | "busy";
  queued: number;
}

export function buildHeartbeat(input: {
  agent: string;
  now: number;
  busy: boolean;
  queued: number;
}): HeartbeatPayload {
  return {
    agent: input.agent,
    ts: input.now,
    status: input.busy ? "busy" : "idle",
    queued: Math.max(0, Math.floor(input.queued) || 0),
  };
}
