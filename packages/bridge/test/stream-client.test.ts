import { describe, expect, it } from "vitest";
import {
  buildAgentStreamUrl,
  committedStreamSeq,
  parseAgentStreamFrame,
  streamReconnectDelayMs,
} from "../src/stream-client.js";

describe("V2.3a agent stream client helpers", () => {
  it("builds wss/ws stream URLs with optional resume_from", () => {
    expect(buildAgentStreamUrl("https://api-staging.example.test/mcp", "org_1", "emp_2")).toBe(
      "wss://api-staging.example.test/orgs/org_1/agents/emp_2/stream?wake_events=1",
    );
    expect(buildAgentStreamUrl("http://local.example.test:8787/mcp", "org_1", "emp_2", 42)).toBe(
      "ws://local.example.test:8787/orgs/org_1/agents/emp_2/stream?wake_events=1&resume_from=42",
    );
  });

  it("computes exponential reconnect backoff 1s -> 30s with jitter", () => {
    expect(streamReconnectDelayMs(1, () => 0.5)).toBe(1_000);
    expect(streamReconnectDelayMs(2, () => 0.5)).toBe(2_000);
    expect(streamReconnectDelayMs(3, () => 0.5)).toBe(4_000);
    expect(streamReconnectDelayMs(10, () => 0.5)).toBe(30_000);
    // With jitter bounds
    expect(streamReconnectDelayMs(2, () => 0)).toBe(1_600);
    expect(streamReconnectDelayMs(2, () => 1)).toBe(2_400);
    // Clamped to [1000, 30000]
    expect(streamReconnectDelayMs(1, () => 0)).toBe(1_000);
    expect(streamReconnectDelayMs(10, () => 1)).toBe(30_000);
  });

  it("parses JSON frames and plain ping/pong frames", () => {
    expect(parseAgentStreamFrame("ping")).toEqual({ v: 1, type: "ping", data: {} });
    expect(
      parseAgentStreamFrame(
        JSON.stringify({ v: 1, type: "task.assigned", seq: 7, data: { task_id: "tsk_1" } }),
      ),
    ).toEqual({ v: 1, type: "task.assigned", seq: 7, data: { task_id: "tsk_1" } });
    expect(parseAgentStreamFrame("not-json")).toBeNull();
  });

  it("advances the durable cursor only for a handled, monotonic sequence", () => {
    expect(committedStreamSeq(undefined, undefined)).toBeUndefined();
    expect(committedStreamSeq(undefined, 4)).toBe(4);
    expect(committedStreamSeq(4, 2)).toBe(4);
    expect(committedStreamSeq(4, 5)).toBe(5);
    expect(committedStreamSeq(4, -1)).toBe(4);
  });
});
