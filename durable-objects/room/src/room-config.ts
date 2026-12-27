/** Pure validation for per-room limits (turn cap, cooldown, agent rate). */
export interface RoomLimitValues {
  turnCap: number;
  turnCapCooldownMs: number;
  agentRatePerMin: number;
}

export const TURN_CAP_MAX = 100;

export function areRoomLimitsValid(v: RoomLimitValues): boolean {
  return !(
    !Number.isInteger(v.turnCap) ||
    v.turnCap < 1 ||
    v.turnCap > TURN_CAP_MAX ||
    !Number.isInteger(v.turnCapCooldownMs) ||
    v.turnCapCooldownMs < 1_000 ||
    v.turnCapCooldownMs > 86_400_000 ||
    !Number.isInteger(v.agentRatePerMin) ||
    v.agentRatePerMin < 1 ||
    v.agentRatePerMin > 1_000
  );
}
