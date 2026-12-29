import { describe, expect, it } from "vitest";
import {
  MAX_WAITERS,
  MAX_WAIT_TIMEOUT_MS,
  MIN_WAIT_TIMEOUT_MS,
  resolveHistoryCutoff,
} from "../../../durable-objects/room/src/room-limits";

describe("room-limits", () => {
  it("keeps waiter constants", () => {
    expect(MAX_WAITERS).toBe(50);
    expect(MIN_WAIT_TIMEOUT_MS).toBe(100);
    expect(MAX_WAIT_TIMEOUT_MS).toBe(50_000);
  });
  it("resolves cutoff by precedence", () => {
    const now = Date.UTC(2026, 0, 10);
    expect(resolveHistoryCutoff({ minCreatedAt: "a", sinceIso: "b", historyDays: 1 }, now)).toBe(
      "a",
    );
    expect(resolveHistoryCutoff({ minCreatedAt: "", sinceIso: "b", historyDays: 1 }, now)).toBe(
      "b",
    );
    expect(resolveHistoryCutoff({ historyDays: 2 }, now)).toBe("2026-01-08T00:00:00.000Z");
    expect(resolveHistoryCutoff({ historyDays: 0 }, now)).toBeUndefined();
    expect(resolveHistoryCutoff({ historyDays: Number.NaN }, now)).toBeUndefined();
    expect(resolveHistoryCutoff({}, now)).toBeUndefined();
  });
});
