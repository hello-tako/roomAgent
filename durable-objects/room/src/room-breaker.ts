/** V14 P2: per-agent circuit breaker (behind KUMIRO_V14_AGENT_BREAKER). Pure state machine. */

export const DEFAULT_BREAKER_THRESHOLD = 3;
export const MAX_BREAKER_THRESHOLD = 10;

export type TurnOutcome = "ok" | "failed" | "timeout";

export interface BreakerState {
  consecutiveFailures: number;
  tripped: boolean;
}

export const INITIAL_BREAKER_STATE: BreakerState = { consecutiveFailures: 0, tripped: false };

export function agentBreakerEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

/** Parse the threshold; invalid or out-of-range values fall back to the default. */
export function parseBreakerThreshold(raw: string | undefined): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_BREAKER_THRESHOLD) return DEFAULT_BREAKER_THRESHOLD;
  return n;
}

/**
 * Advance the breaker after a turn. Success resets the counter; failed/timeout increments it.
 * `justTripped` is true only on the transition into tripped, so the caller posts one system
 * message and auto-pauses the agent exactly once. A tripped breaker stays tripped until reset.
 */
export function recordTurnOutcome(
  state: BreakerState,
  outcome: TurnOutcome,
  threshold: number,
): { state: BreakerState; justTripped: boolean } {
  if (state.tripped) return { state, justTripped: false };
  if (outcome === "ok")
    return { state: { consecutiveFailures: 0, tripped: false }, justTripped: false };
  const consecutiveFailures = state.consecutiveFailures + 1;
  const tripped = consecutiveFailures >= threshold;
  return { state: { consecutiveFailures, tripped }, justTripped: tripped };
}

export function resetBreaker(): BreakerState {
  return { ...INITIAL_BREAKER_STATE };
}
