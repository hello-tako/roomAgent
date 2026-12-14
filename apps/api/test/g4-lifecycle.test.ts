import { artifactObjectKey, createId } from "@ai-company/domain";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import worker from "../src/index";
import { purgeDeletedRooms } from "../src/room-lifecycle";
import { createStudio, organizationStub, roomStub, taskStub } from "./helpers";

const off = { ...env, V7_GATEWAY_ENABLED: "0" } as Env;
const db = env.DB;
const retention = 30 * 86_400_000;

async function seed() {
  const { org, store } = await createStudio("placeholder-lifecycle");
  const orgId = org.id;
  const orgDo = organizationStub(orgId);
  const owner = { orgId, actorType: "human" as const, actorId: org.createdByUserId };
  const session = async (actorId: string) =>
    (await orgDo.issueHumanSession({ ...owner, actorId, ttlSeconds: 3600 })).token!;
  const token = await session(owner.actorId);
  const room = async () =>
    (await store.createRoom(orgId, { name: "placeholder-room", departmentId: null })).id;
  const roomId = await room();
  const stub = roomStub(orgId, roomId);
  const actor = { ...owner, roomId };
  function api(path: string, bearer = token, id = roomId, e: Env = env, body?: unknown) {
    return worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${orgId}/rooms/${id}/ops/${path}`, {
        method: path.startsWith("export") || path === "approvals" ? "GET" : "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      e,
    );
  }
  const row = () =>
    db
      .prepare("SELECT status,deleted_at_ms FROM rooms WHERE org_id=? AND id=?")
      .bind(orgId, roomId)
      .first();
  async function post() {
    const result = await stub.postMessage({
      ...actor,
      body: "placeholder-message",
      mentionsJson: "[]",
      idempotencyKey: "placeholder-post",
    });
    expect(result.decision).toBe("ALLOW");
  }
  return { orgId, roomId, actor, token, orgDo, store, stub, api, session, room, row, post };
}

it("isolates every operation by flag, room membership, organization and owner role", async () => {
  const s = await seed();
  const other = await seed();
  const { id } = await s.store.createHumanUser({ displayName: "placeholder-member" });
  await s.orgDo.upsertHumanMember({ ...s.actor, targetUserId: id, role: "member" });
  const member = await s.session(id);
  for (const op of ["export", "export?format=markdown", "archive", "delete"]) {
    expect((await s.api(op, s.token, s.roomId, off)).status).toBe(404);
    expect((await s.api(op, member)).status).toBe(403);
    expect((await s.api(op, s.token, other.roomId)).status).toBe(404);
    expect((await s.api(op, other.token)).status).toBe(401);
  }
  await db
    .prepare("INSERT INTO room_roles VALUES(?,?,'human',?,'member')")
    .bind(s.orgId, s.roomId, id)
    .run();
  expect((await s.api("export", member)).status).toBe(200);
  expect((await s.api("archive", member)).status).toBe(403);
  expect((await s.api("delete", member)).status).toBe(403);
  expect(await (await s.api("approvals")).json()).toEqual({ approvals: [] });
  expect(await s.row()).toEqual({ status: "active", deleted_at_ms: null });
});

it("exports paged history and room content in both formats and keeps plain archives", async () => {
  const s = await seed();
  await s.post();
  await runInDurableObject(s.stub, (_, state) => {
    state.storage.sql
      .exec(`WITH RECURSIVE n(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM n WHERE i<101)
      INSERT INTO events SELECT i,'evt'||i,type,actor_type,actor_id,NULL,body,created_at FROM n,events WHERE seq=1`);
    state.storage.sql.exec("UPDATE meta SET seq=101");
  });
  for (const id of [s.roomId, await s.room()]) {
    await db
      .prepare(
        `INSERT INTO room_memory(id,org_id,room_id,kind,body,created_by,created_at,command_key)
      VALUES (?,?,?,'fact',?,?,datetime('now'),'placeholder-private-key')`,
      )
      .bind(
        id,
        s.orgId,
        id,
        id === s.roomId ? "placeholder-note" : "placeholder-unrelated",
        s.actor.actorId,
      )
      .run();
  }
  const response = await s.api("export?format=json");
  expect(response.headers.get("cache-control")).toContain("no-store");
  const data = await response.json<{ events: unknown[] }>();
  expect(data.events).toHaveLength(101);
  expect(data.events.at(-1)).toMatchObject({ seq: 101, data: { body: "placeholder-message" } });
  expect(data).toMatchObject({ room: { id: s.roomId }, notes: [{ body: "placeholder-note" }] });
  const md = await s.api("export?format=markdown");
  expect(md.headers.get("content-type")).toContain("text/markdown");
  const text = await md.text();
  expect(text).toContain("placeholder-message");
  expect(text).toContain("placeholder-note");
  expect(text).not.toMatch(/placeholder-unrelated|placeholder-private-key/);
  await db
    .prepare("INSERT INTO platform_org_controls(org_id,memory) VALUES(?,0)")
    .bind(s.orgId)
    .run();
  expect(await (await s.api("export")).text()).not.toContain("placeholder-note");
  expect((await s.api("export?format=xml")).status).toBe(400);
  const legacy = await s.room();
  await db.prepare("UPDATE rooms SET status='archived' WHERE id=?").bind(legacy).run();
  expect(
    await db.prepare("SELECT 1 FROM room_activity WHERE room_id=?").bind(legacy).first(),
  ).toBeNull();
  expect((await s.api("archive")).status).toBe(200);
  expect((await s.api("export")).status).toBe(404);
  expect(await purgeDeletedRooms(env, Date.now() + retention)).toBe(0);
  expect(await s.row()).toEqual({ status: "archived", deleted_at_ms: null });
});

it("binds approval to the exact owner, action, room and target, then purges at 30 days", async () => {
  const s = await seed();
  const { orgId, roomId, actor, api } = s;
  const sibling = await s.room();
  const other = await seed();
  await s.post();
  const artifactId = createId("art");
  const keys = [
    artifactObjectKey(orgId, roomId, artifactId, 1),
    artifactObjectKey(orgId, sibling, artifactId, 1),
    artifactObjectKey(other.orgId, roomId, artifactId, 1),
  ];
  for (const key of keys) await env.ARTIFACTS.put(key, "placeholder-content");
  await db
    .prepare(
      `INSERT INTO artifacts(id,org_id,room_id,creator_type,creator_id,canonical_version,created_at,updated_at)
    VALUES(?,?,?,'human',?,1,datetime('now'),datetime('now'))`,
    )
    .bind(artifactId, orgId, roomId, actor.actorId)
    .run();
  await db
    .prepare(
      `INSERT INTO audit_events(event_id,org_id,type,actor_type,actor_id,subject_type,subject_id,seq,occurred_at,recorded_at)
       VALUES(?,?,'placeholder-event','human',?,'artifact',?,1,datetime('now'),datetime('now'))`,
    )
    .bind(artifactId, orgId, actor.actorId, artifactId)
    .run();
  for (const [who, action, target] of [
    [actor.actorId, "delete", sibling],
    [actor.actorId, "merge", roomId],
    [other.actor.actorId, "delete", roomId],
  ]) {
    await db
      .prepare(
        `INSERT INTO room_approvals(id,org_id,room_id,actor_id,action,target,job_hash,status,created_at)
      VALUES(?,?,?,?,?,?,'','approved',datetime('now'))`,
      )
      .bind(crypto.randomUUID(), orgId, roomId, who, action, target)
      .run();
  }
  expect(
    (await api("delete", s.token, roomId, env, { target: sibling, approved: true })).status,
  ).toBe(202);
  expect((await api("delete")).status).toBe(202);
  expect(await s.row()).toMatchObject({ status: "active" });
  const { approvals } = await (
    await api("approvals")
  ).json<{ approvals: { id: string; status: string }[] }>();
  const pending = approvals.filter((a) => a.status === "pending");
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({ action: "delete", actor_id: actor.actorId, target: roomId });
  const decision = `approvals/${pending[0]!.id}/decision`;
  expect((await api(decision, s.token, roomId, env, { decision: "approve" })).status).toBe(200);
  expect((await api("delete", s.token, sibling)).status).toBe(202);
  const deletion = await (
    await api("delete")
  ).json<{ deleted_at_ms: number; purge_at_ms: number }>();
  const due = deletion.deleted_at_ms + retention;
  expect(deletion).toMatchObject({ status: "deleted", purge_at_ms: due });
  expect((await api("delete")).status).toBe(404);
  expect((await api("export")).status).toBe(404);
  expect((await s.stub.snapshot(actor)).decision).toBe("DENY");
  expect(await purgeDeletedRooms(off, due)).toBe(0);
  expect(await purgeDeletedRooms(env, due - 1)).toBe(0);
  expect(await env.ARTIFACTS.head(keys[0]!)).toBeTruthy();
  expect(await s.row()).toMatchObject({ deleted_at_ms: deletion.deleted_at_ms });
  expect(await purgeDeletedRooms(env, due)).toBe(1);
  expect(await purgeDeletedRooms(env, due)).toBe(0);
  expect(await s.row()).toBeNull();
  expect(
    await runInDurableObject(s.stub, (_, state) =>
      state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name='events'").toArray(),
    ),
  ).toEqual([]);
  expect(await env.ARTIFACTS.head(keys[0]!)).toBeNull();
  for (const key of keys.slice(1)) expect(await env.ARTIFACTS.head(key)).toBeTruthy();
  expect(
    await db.prepare("SELECT event_id FROM audit_events WHERE event_id=?").bind(artifactId).first(),
  ).toBeTruthy();
  expect((await api("approvals", s.token, sibling)).status).toBe(200);
});

it("retries after storage failure and removes dependent room projections together", async () => {
  const { orgId, roomId, row, actor, post } = await seed();
  await post();
  const tasks = taskStub(orgId);
  const { taskId: task } = await tasks.execute({
    ...actor,
    command: "create",
    idempotencyKey: "placeholder-task",
    title: "placeholder-title",
    objective: "placeholder-objective",
    taskId: null,
    assigneeId: null,
    dependsOn: [],
  });
  await db
    .prepare("INSERT INTO room_board(org_id,room_id,task_id) VALUES(?,?,?)")
    .bind(orgId, roomId, task)
    .run();
  await db
    .prepare(
      `INSERT INTO room_memory(id,org_id,room_id,kind,body,created_by,created_at,command_key)
    VALUES (?,?,?,'fact','placeholder-note',?,datetime('now'),'placeholder-command')`,
    )
    .bind(roomId, orgId, roomId, actor.actorId)
    .run();
  const now = Date.now();
  await db
    .prepare("UPDATE rooms SET status='archived',deleted_at_ms=? WHERE org_id=? AND id=?")
    .bind(now - retention, orgId, roomId)
    .run();
  const list = vi.fn().mockRejectedValue(new Error("placeholder-storage"));
  const failed = Object.create(env, { ARTIFACTS: { value: { list } } });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await purgeDeletedRooms(failed as Env, now)).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("room_purge_failed"));
  } finally {
    log.mockRestore();
  }
  expect(await row()).toBeTruthy();
  expect(await purgeDeletedRooms(env, now)).toBe(1);
  expect(
    await runInDurableObject(tasks, (_, state) =>
      state.storage.sql.exec("SELECT 1 FROM tasks WHERE room_id=?", roomId).toArray(),
    ),
  ).toEqual([]);
  for (const table of ["tasks", "room_board", "room_memory", "room_sequences"]) {
    expect(
      await db
        .prepare(`SELECT 1 FROM ${table} WHERE org_id=? AND room_id=?`)
        .bind(orgId, roomId)
        .first(),
    ).toBeNull();
  }
});
