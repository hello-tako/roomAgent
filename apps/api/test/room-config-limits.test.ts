import { expect, it } from "vitest";
import { areRoomLimitsValid } from "../../../durable-objects/room/src/room-config";

const ok = { turnCap: 6, turnCapCooldownMs: 600_000, agentRatePerMin: 30 };

it("accepts valid limits and boundaries", () => {
  expect(areRoomLimitsValid(ok)).toBe(true);
  expect(areRoomLimitsValid({ ...ok, turnCap: 1 })).toBe(true);
  expect(areRoomLimitsValid({ ...ok, turnCap: 100 })).toBe(true);
});

it("rejects out-of-range or non-integer limits", () => {
  expect(areRoomLimitsValid({ ...ok, turnCap: 0 })).toBe(false);
  expect(areRoomLimitsValid({ ...ok, turnCap: 101 })).toBe(false);
  expect(areRoomLimitsValid({ ...ok, turnCap: 1.5 })).toBe(false);
  expect(areRoomLimitsValid({ ...ok, turnCapCooldownMs: 999 })).toBe(false);
  expect(areRoomLimitsValid({ ...ok, turnCapCooldownMs: 86_400_001 })).toBe(false);
  expect(areRoomLimitsValid({ ...ok, agentRatePerMin: 0 })).toBe(false);
  expect(areRoomLimitsValid({ ...ok, agentRatePerMin: 1001 })).toBe(false);
});

it("flag KUMIRO_V14_TURN_CAP=1 caps turnCap at 16; default keeps 100", () => {
  expect(areRoomLimitsValid({ ...ok, turnCap: 16 }, "1")).toBe(true);
  expect(areRoomLimitsValid({ ...ok, turnCap: 17 }, "1")).toBe(false);
  expect(areRoomLimitsValid({ ...ok, turnCap: 17 }, "0")).toBe(true);
  expect(areRoomLimitsValid({ ...ok, turnCap: 17 })).toBe(true);
  expect(areRoomLimitsValid({ ...ok, turnCap: 101 }, "1")).toBe(false);
});
