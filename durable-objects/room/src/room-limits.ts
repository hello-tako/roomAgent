// Pure limits + history-cutoff helpers split out of room-do.ts (V14 S4). No behavior change.

export const MAX_WAITERS = 50;
export const MAX_WAITERS_PER_ACTOR = 4;
export const CANCELLED_WAITER_TTL_MS = 60_000;
export const MAX_CANCELLED_WAITERS = 256;
export const MAX_CANCELLED_WAITER_KEY_LENGTH = 256; // Actor prefix plus a gateway-generated UUID.
export const MIN_WAIT_TIMEOUT_MS = 100;
export const MAX_WAIT_TIMEOUT_MS = 50_000;

export function resolveHistoryCutoff(
  input: {
    minCreatedAt?: string;
    sinceIso?: string;
    historyDays?: number;
  },
  nowMs: number = Date.now(),
): string | undefined {
  if (typeof input.minCreatedAt === "string" && input.minCreatedAt.length > 0) {
    return input.minCreatedAt;
  }
  if (typeof input.sinceIso === "string" && input.sinceIso.length > 0) {
    return input.sinceIso;
  }
  if (
    typeof input.historyDays === "number" &&
    Number.isFinite(input.historyDays) &&
    input.historyDays > 0
  ) {
    return new Date(nowMs - input.historyDays * 86_400_000).toISOString();
  }
  return undefined;
}
