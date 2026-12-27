/** Pure validation for per-room limits (turn cap, cooldown, agent rate). */
export interface RoomLimitValues {
  turnCap: number;
  turnCapCooldownMs: number;
  agentRatePerMin: number;
}

export const TURN_CAP_MAX = 100;
/** V14 owner decision: turn cap upper bound 16 behind KUMIRO_V14_TURN_CAP. */
export const TURN_CAP_MAX_V14 = 16;

export function turnCapMax(flag?: string): number {
  return flag === "1" ? TURN_CAP_MAX_V14 : TURN_CAP_MAX;
}

export function areRoomLimitsValid(v: RoomLimitValues, turnCapFlag?: string): boolean {
  return !(
    !Number.isInteger(v.turnCap) ||
    v.turnCap < 1 ||
    v.turnCap > turnCapMax(turnCapFlag) ||
    !Number.isInteger(v.turnCapCooldownMs) ||
    v.turnCapCooldownMs < 1_000 ||
    v.turnCapCooldownMs > 86_400_000 ||
    !Number.isInteger(v.agentRatePerMin) ||
    v.agentRatePerMin < 1 ||
    v.agentRatePerMin > 1_000
  );
}
