import { env } from "cloudflare:workers";
import { SELF, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { fixtureWithSession } from "./task-plan-fixture";
describe("room memory", () => {
  it("checks permissions, byte limits and secrets, replays writes, supersedes only within room and lists active context", async () => {
    const { fixture, call, roomId, orgId, humanHeaders } = await fixtureWithSession();
    const args = {
      room_id: roomId,
      kind: "fact",
      body: "current",
      idempotency_key: "memory_test_old",
    };
    const old = await call("room_note", args);
    expect(old.id).toBeTruthy();
    expect(await call("room_note", args)).toEqual(old);
    expect((await call("room_note", { ...args, body: "other" })).code).toBe("CONFLICT_IDEMPOTENCY");
    expect((await call("room_note", { ...args, room_id: fixture.rooms[1]!.id })).code).toBe(
      "FORBIDDEN",
    );
    expect((await call("room_note", { ...args, body: "界".repeat(1366) })).code).toBe("VALIDATION");
    expect((await call("room_note", { ...args, body: "Bearer " + "x".repeat(20) })).code).toBe(
      "SECRET_DETECTED",
    );
    expect(
      (
        await call("room_note", {
          ...args,
          supersedes: "missing",
          idempotency_key: "memory_missing",
        })
      ).code,
    ).toBe("VALIDATION");
    const fresh = await call("room_note", {
      ...args,
      supersedes: old.id,
      body: "updated",
      idempotency_key: "memory_test_fresh",
    });
    expect(fresh.id).toBeTruthy();
    const summary = await call("room_note", {
      ...args,
      kind: "summary",
      body: "recap",
      idempotency_key: "memory_test_summary",
    });
    expect(summary.id).toBeTruthy();
    const ctx = await call("room_context", { room_id: roomId });
    expect(ctx.summary).toMatchObject({ id: summary.id });
    expect(ctx.memory).toEqual([expect.objectContaining({ id: fresh.id })]);
    const url = `https://example.test/orgs/${orgId}/rooms/${roomId}/memory`;
    expect((await SELF.fetch(url)).status).toBe(401);
    const res = await SELF.fetch(url, { headers: humanHeaders });
    expect(await res.json()).toMatchObject({
      notes: expect.arrayContaining([
        expect.objectContaining({ id: old.id, superseded_by: fresh.id }),
      ]),
    });
  });
  it("emits summary_due at 201 messages only once, and resets the boundary after a summary", async () => {
    const { fixture, orgId, roomId, call } = await fixtureWithSession();
    const room = env.ROOM.getByName(`room:${orgId}:${roomId}`);
    const actor = { orgId, roomId, actorType: "human" as const, actorId: fixture.human.user_id };
    await room.memory(actor);
    await runInDurableObject(room, (_instance, state) => {
      const sql = state.storage.sql;
      let seq = sql.exec<{ seq: number }>("SELECT seq FROM meta").one().seq;
      for (let i = 0; i < 199; i++)
        sql.exec(
          "INSERT INTO events(seq,event_id,type,actor_type,actor_id,body,created_at) VALUES(?,?,'message.created','human','local','{}','2025-01-01')",
          ++seq,
          "seed" + seq,
        );
      sql.exec("UPDATE meta SET seq=?", seq);
    });
    const push = (i: number) =>
      room.postMessage({ ...actor, body: "test", idempotencyKey: "summary_threshold_" + i });
    const count = () =>
      runInDurableObject(
        room,
        (_i, s) =>
          s.storage.sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type='memory.summary_due'")
            .one().n,
      );
    await push(1);
    expect(await count()).toBe(0);
    await push(2);
    expect(await count()).toBe(1);
    await push(3);
    expect(await count()).toBe(1);
    await call("room_note", {
      room_id: roomId,
      kind: "summary",
      body: "checkpoint",
      idempotency_key: "summary_threshold_note",
    });
    await push(4);
    expect(await count()).toBe(1);
  });
});
