import { describe, expect, it } from "vitest";
import {
  buildHeartbeat,
  DEFAULT_HEARTBEAT_POLICY,
  heartbeatEnabled,
  nextHeartbeatDelayMs,
} from "../src/heartbeat.ts";

describe("heartbeat", () => {
  it("flag default off", () => {
    expect(heartbeatEnabled({})).toBe(false);
    expect(heartbeatEnabled({ KUMIRO_V14_HEARTBEAT: "1" })).toBe(true);
  });
  it("backs off exponentially and caps", () => {
    const mid = () => 0.5;
    expect(nextHeartbeatDelayMs(0, DEFAULT_HEARTBEAT_POLICY, mid)).toBe(30_000);
    expect(nextHeartbeatDelayMs(2, DEFAULT_HEARTBEAT_POLICY, mid)).toBe(120_000);
    expect(nextHeartbeatDelayMs(50, DEFAULT_HEARTBEAT_POLICY, mid)).toBe(300_000);
    expect(nextHeartbeatDelayMs(Number.NaN, DEFAULT_HEARTBEAT_POLICY, mid)).toBe(30_000);
  });
  it("jitter stays within bounds", () => {
    expect(nextHeartbeatDelayMs(0, DEFAULT_HEARTBEAT_POLICY, () => 0)).toBe(24_000);
    expect(nextHeartbeatDelayMs(0, DEFAULT_HEARTBEAT_POLICY, () => 1)).toBe(36_000);
  });
  it("builds payload", () => {
    expect(buildHeartbeat({ agent: "a", now: 5, busy: true, queued: -3 })).toEqual({
      agent: "a",
      ts: 5,
      status: "busy",
      queued: 0,
    });
  });
});
