import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildTurnTraceRecord,
  newTurnTraceId,
  persistTurnCost,
  recordTurnTrace,
  turnTraceEnabled,
  turnTraceIdFrom,
} from "../src/telemetry";

afterEach(() => vi.restoreAllMocks());

describe("V14 per-turn trace (KUMIRO_V14_TURN_TRACE)", () => {
  it("is off by default and only on for exactly '1'", () => {
    expect(turnTraceEnabled({})).toBe(false);
    expect(turnTraceEnabled(undefined)).toBe(false);
    expect(turnTraceEnabled({ KUMIRO_V14_TURN_TRACE: "0" })).toBe(false);
    expect(turnTraceEnabled({ KUMIRO_V14_TURN_TRACE: "true" })).toBe(false);
    expect(turnTraceEnabled({ KUMIRO_V14_TURN_TRACE: "1" })).toBe(true);
  });

  it("mints unique well-formed ids and keeps a valid inbound one", () => {
    const a = newTurnTraceId();
    expect(a).toMatch(/^trn_[0-9a-f]{32}$/);
    expect(newTurnTraceId()).not.toBe(a);
    expect(turnTraceIdFrom(a)).toBe(a);
    expect(turnTraceIdFrom("Bearer secret")).toMatch(/^trn_[0-9a-f]{32}$/);
    expect(turnTraceIdFrom(undefined)).not.toBe(a);
  });

  it("hashes ids, clamps numbers, never echoes raw ids", async () => {
    const rec = await buildTurnTraceRecord({
      traceId: "bad id",
      roomId: "room_raw_123",
      agentId: "agent_raw_456",
      turnIndex: 2.4,
      durationMs: -5,
      inputTokens: 120.6,
      outputTokens: Number.NaN,
      costMicros: 1500,
      outcome: "ok",
    });
    expect(rec.trace_id).toMatch(/^trn_[0-9a-f]{32}$/);
    expect(rec.room_hash).toMatch(/^[0-9a-f]{24}$/);
    expect(rec.agent_hash).toMatch(/^[0-9a-f]{24}$/);
    expect(rec).toMatchObject({
      event: "room.turn",
      turn_index: 2,
      duration_ms: 0,
      input_tokens: 121,
      output_tokens: 0,
      cost_micros: 1500,
      outcome: "ok",
    });
    expect(JSON.stringify(rec)).not.toContain("room_raw_123");
    expect(JSON.stringify(rec)).not.toContain("agent_raw_456");
  });

  it("logs nothing when off and one line when on", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const turn = {
      traceId: newTurnTraceId(),
      roomId: "r1",
      durationMs: 10,
      outcome: "ok" as const,
    };
    expect(await recordTurnTrace({}, turn)).toBeNull();
    expect(log).not.toHaveBeenCalled();
    const rec = await recordTurnTrace({ KUMIRO_V14_TURN_TRACE: "1" }, turn);
    expect(rec?.trace_id).toBe(turn.traceId);
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe("persistTurnCost", () => {
  const turn = {
    traceId: "trn_" + "a".repeat(32),
    roomId: "room-1",
    durationMs: 5,
    costMicros: 42,
    outcome: "ok" as const,
  };
  function fakeDb() {
    const calls: unknown[][] = [];
    return {
      calls,
      DB: {
        prepare: () => ({
          bind: (...v: unknown[]) => ({
            run: async () => {
              calls.push(v);
            },
          }),
        }),
      },
    };
  }
  it("does nothing when the flag is off", async () => {
    const f = fakeDb();
    expect(await persistTurnCost({ DB: f.DB }, turn)).toBe(false);
    expect(f.calls).toHaveLength(0);
  });
  it("writes hashed ids and cost when on", async () => {
    const f = fakeDb();
    expect(await persistTurnCost({ KUMIRO_V14_TURN_TRACE: "1", DB: f.DB }, turn, 100)).toBe(true);
    expect(f.calls[0]![0]).toBe(turn.traceId);
    expect(f.calls[0]![1]).not.toContain("room-1");
    expect(f.calls[0]![8]).toBe(42);
    expect(f.calls[0]![9]).toBe(100);
  });
  it("swallows DB errors", async () => {
    const DB = {
      prepare: () => ({
        bind: () => ({
          run: async () => {
            throw new Error("x");
          },
        }),
      }),
    };
    expect(await persistTurnCost({ KUMIRO_V14_TURN_TRACE: "1", DB }, turn)).toBe(false);
  });
});
