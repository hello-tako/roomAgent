import { expect, it } from "vitest";
import {
  INITIAL_BREAKER_STATE,
  agentBreakerEnabled,
  parseBreakerThreshold,
  recordTurnOutcome,
  resetBreaker,
} from "../../../durable-objects/room/src/room-breaker";

it("flag is on only for exactly '1'", () => {
  expect(agentBreakerEnabled(undefined)).toBe(false);
  expect(agentBreakerEnabled("0")).toBe(false);
  expect(agentBreakerEnabled("1")).toBe(true);
});

it("threshold parsing falls back to 3 outside 1..10", () => {
  expect(parseBreakerThreshold(undefined)).toBe(3);
  expect(parseBreakerThreshold("abc")).toBe(3);
  expect(parseBreakerThreshold("0")).toBe(3);
  expect(parseBreakerThreshold("11")).toBe(3);
  expect(parseBreakerThreshold("2.5")).toBe(3);
  expect(parseBreakerThreshold("5")).toBe(5);
});

it("trips once after N consecutive failures/timeouts", () => {
  let s = INITIAL_BREAKER_STATE;
  let r = recordTurnOutcome(s, "failed", 3);
  expect(r.justTripped).toBe(false);
  r = recordTurnOutcome(r.state, "timeout", 3);
  expect(r.justTripped).toBe(false);
  r = recordTurnOutcome(r.state, "failed", 3);
  expect(r.justTripped).toBe(true);
  expect(r.state.tripped).toBe(true);
  const again = recordTurnOutcome(r.state, "failed", 3);
  expect(again.justTripped).toBe(false);
  expect(again.state).toEqual(r.state);
  s = resetBreaker();
  expect(s).toEqual(INITIAL_BREAKER_STATE);
});

it("a success resets the failure streak", () => {
  let r = recordTurnOutcome(INITIAL_BREAKER_STATE, "failed", 3);
  r = recordTurnOutcome(r.state, "failed", 3);
  r = recordTurnOutcome(r.state, "ok", 3);
  expect(r.state.consecutiveFailures).toBe(0);
  r = recordTurnOutcome(r.state, "failed", 3);
  expect(r.justTripped).toBe(false);
});

it("resetBreaker does not alias the initial state", () => {
  const s = resetBreaker();
  expect(s).not.toBe(INITIAL_BREAKER_STATE);
});
