export const RECOVERY = Object.freeze({
  stallMs: 15 * 60_000,
  maxHandoffs: 8,
  failureWindowMs: 60 * 60_000,
  failureThreshold: 3,
  cooldownMs: 30 * 60_000,
  batchSize: 100,
  heartbeatProjectionMs: 60_000,
});
export function recoverStalled(
  state: string,
  handoffs: number,
  updatedAt: number,
  lastActivity: number | null,
  now: number,
) {
  if (
    !["WORKING", "ACKNOWLEDGED"].includes(state) ||
    now - Math.max(updatedAt, lastActivity ?? 0) <= RECOVERY.stallMs
  )
    return null;
  const count = Math.min(RECOVERY.maxHandoffs, handoffs + 1);
  return count === RECOVERY.maxHandoffs
    ? { state: "FAILED" as const, reason: "HANDOFF_LIMIT", count }
    : { state: "QUEUED" as const, reason: "STALLED", count };
}
export function breakerAfter(
  failures: number[],
  cooldownUntil: number,
  outcome: "success" | "failure",
  now: number,
) {
  const recent =
    outcome === "success"
      ? []
      : [...failures.filter((ts) => now - ts <= RECOVERY.failureWindowMs), now].slice(
          -RECOVERY.failureThreshold,
        );
  return {
    failures: recent,
    cooldownUntil:
      cooldownUntil > now
        ? cooldownUntil
        : recent.length >= RECOVERY.failureThreshold
          ? now + RECOVERY.cooldownMs
          : 0,
  };
}
