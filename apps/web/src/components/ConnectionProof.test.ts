import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApiError, type RoomDetailResponse } from "../api";
import { type RoomEvent } from "@ai-company/agent-client";
import {
  checkConnection,
  ConnectionProof,
  type ConnectionTarget,
  evaluateConnection,
  proofFreshMs,
} from "./ConnectionProof";
const now = 1_700_000_000_000;
const t: ConnectionTarget = {
  employeeId: "first",
  name: "First employee",
  roomId: "room-target",
  expiresAt: now + 30_000,
  startSeq: 7,
};
const room: RoomDetailResponse = {
  room: { id: t.roomId, name: "Target", department_id: null, status: "active", created_at: "" },
  presence: [],
  members: [{ employee_id: t.employeeId, display_name: t.name, status: "active", joined_at: "" }],
  head_seq: 10,
  task_counts: [],
};
const msg = (employee = t.employeeId, seq = 9, age = 0): RoomEvent => ({
  v: 1,
  type: "message.created",
  event_id: "test",
  seq,
  data: {
    actor_type: "employee",
    actor_id: employee,
    at: new Date(now - age).toISOString(),
    body: "Do not expose private room content.",
  },
});
const online = (id = t.employeeId): RoomEvent => ({
  ...msg(id),
  type: "presence.updated",
  data: { employee_id: id, state: "online", at: new Date(now).toISOString() },
});
const withPresence = { ...room, presence: [{ employee_id: t.employeeId, state: "online" }] };
describe("first-room read-only connection diagnostics", () => {
  it("cannot turn green from a command copy, membership, old online flag, or another identity", () => {
    const html = renderToStaticMarkup(
      h(ConnectionProof, {
        orgId: "org",
        target: { ...t, expiresAt: Date.now() + 60_000 },
        roomName: "Target",
      }),
    );
    expect(html).toContain("Not checked yet");
    expect(html).not.toContain("Room presence verified");
    expect(evaluateConnection(t, room, [], now).kind).toBe("idle");
    expect(
      evaluateConnection(
        t,
        withPresence,
        [online("other"), msg("other"), msg(t.employeeId, 7)],
        now,
      ).kind,
    ).toBe("stale");
  });
  it("requires exact room, active employee membership, actor type and server sequence", () => {
    const event = msg();
    expect(
      evaluateConnection(t, { ...room, room: { ...room.room, id: "different" } }, [event], now)
        .kind,
    ).toBe("wrong-room");
    expect(evaluateConnection(t, { ...room, members: [] }, [event], now).kind).toBe("wrong-room");
    expect(
      evaluateConnection(
        t,
        { ...room, members: [{ ...room.members[0]!, status: "suspended" }] },
        [event],
        now,
      ).kind,
    ).toBe("inactive");
    expect(
      evaluateConnection(t, room, [{ ...event, data: { ...event.data, actor_type: "human" } }], now)
        .kind,
    ).toBe("idle");
    expect(evaluateConnection(t, room, [msg(t.employeeId, 11)], now).kind).toBe("idle");
  });
  it("checks time, sequence and latest reported disconnect; expires positive UI evidence", () => {
    expect(evaluateConnection(t, withPresence, [online()], now)).toEqual({
      kind: "ready",
      checkedAt: now,
      at: now,
      validUntil: now + 30_000,
    });
    expect(evaluateConnection(t, room, [msg()], now).kind).toBe("activity");
    expect(evaluateConnection(t, room, [msg(t.employeeId, 9, proofFreshMs + 1)], now).kind).toBe(
      "stale",
    );
    expect(evaluateConnection(t, room, [msg(t.employeeId, 9, -20_000)], now).kind).toBe("unknown");
    expect(
      evaluateConnection(
        t,
        { ...room, presence: [{ employee_id: t.employeeId, state: "offline" }] },
        [msg()],
        now,
      ).kind,
    ).toBe("away");
    const stop = online();
    stop.seq = 10;
    stop.data.state = "offline";
    expect(evaluateConnection(t, withPresence, [stop, msg()], now).kind).toBe("away");
  });
  it("distinguishes an expired unused invitation window from a subsequently verified runtime", () => {
    expect(evaluateConnection({ ...t, expiresAt: now }, room, [], now).kind).toBe("expired");
    expect(evaluateConnection({ ...t, expiresAt: now }, room, [msg()], now).kind).toBe("activity");
  });
  it("requests only recent events in the selected room and returns metadata, not room messages", async () => {
    const getRoom = vi.fn().mockResolvedValue({ ...room, head_seq: 100 });
    const listRoomEvents = vi
      .fn()
      .mockResolvedValue({ head_seq: 100, events: [msg(t.employeeId, 98)] });
    const result = await checkConnection("org", t, { getRoom, listRoomEvents }, () => now);
    expect(getRoom).toHaveBeenCalledWith("org", t.roomId);
    expect(listRoomEvents).toHaveBeenCalledWith("org", t.roomId, 84);
    expect(result.kind).toBe("activity");
    expect(JSON.stringify(result)).not.toContain("private");
    listRoomEvents.mockResolvedValue({ head_seq: 101, events: [msg(t.employeeId, 99)] });
    expect((await checkConnection("org", t, { getRoom, listRoomEvents }, () => now)).kind).toBe(
      "unknown",
    );
  });
  it("takes a clean baseline on retry if the first snapshot was unavailable and never scans other rooms", async () => {
    const getRoom = vi.fn().mockResolvedValue(room),
      listRoomEvents = vi.fn().mockRejectedValue(new Error("should not read"));
    expect(
      await checkConnection(
        "org",
        { ...t, startSeq: null },
        { getRoom, listRoomEvents },
        () => now,
      ),
    ).toMatchObject({ kind: "idle", newFloor: 10 });
    getRoom.mockResolvedValue({ ...room, members: [] });
    expect((await checkConnection("org", t, { getRoom, listRoomEvents }, () => now)).kind).toBe(
      "wrong-room",
    );
    expect(listRoomEvents).not.toHaveBeenCalled();
  });
  it("fails closed for denied, missing and network errors (no raw response displayed)", async () => {
    for (const [sc, kind] of [
      [403, "forbidden"],
      [404, "missing"],
      [503, "unknown"],
    ] as const) {
      const result = await checkConnection(
        "org",
        t,
        {
          getRoom: vi
            .fn()
            .mockRejectedValue(new ApiError(sc, "code", "sensitive diagnostic detail")),
          listRoomEvents: vi.fn(),
        },
        () => now,
      );
      expect(result).toEqual({ kind, checkedAt: now });
    }
  });
});
