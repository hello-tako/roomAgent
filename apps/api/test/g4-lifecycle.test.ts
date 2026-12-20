import { artifactObjectKey, createId } from "@ai-company/domain";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import worker from "../src/index";
import { purgeDeletedRooms } from "../src/room-lifecycle";
import {
  agentStub,
  artifactStub,
  claimWorkflowStart,
  createStudio,
  hire,
  openBrowserSession,
  organizationStub,
  roomStub,
  taskStub,
} from "./helpers";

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
  return { org, orgId, roomId, actor, token, orgDo, store, stub, api, session, room, row, post };
}

it("isolates every operation by flag, room membership, organization and owner role", async () => {
  const s = await seed();
  const other = await seed();
  const { id } = await s.store.createHumanUser({ displayName: "placeholder-member" });
  await s.orgDo.upsertHumanMember({ ...s.actor, targetUserId: id, role: "member" });
  const member = await s.session(id);
  for (const op of ["export", "export?format=markdown", "archive", "delete", "restore"]) {
    expect((await s.api(op, s.token, s.roomId, off)).status).toBe(404);
    expect((await s.api(op, member)).status).toBe(403);
    expect((await s.api(op, s.token, other.roomId)).status).toBe(404);
    expect((await s.api(op, other.token)).status).toBe(401);
  }
  await db
    .prepare("INSERT INTO room_roles VALUES(?,?,'human',?,'member')")
    .bind(s.orgId, s.roomId, id)
    .run();
  expect((await s.api("export", member)).status).toBe(403);
  expect((await s.api("export?format=markdown", member)).status).toBe(403);
  await runInDurableObject(s.stub, async (instance) => {
    await expect(
      instance.exportRoomEvents({ ...s.actor, actorId: id }, 0, null, ""),
    ).rejects.toThrow("FORBIDDEN");
  });
  expect((await s.api("archive", member)).status).toBe(403);
  expect((await s.api("delete", member)).status).toBe(403);
  expect(await (await s.api("approvals")).json()).toEqual({ approvals: [] });
  expect(await s.row()).toEqual({ status: "active", deleted_at_ms: null });
});

it("denies joined agents and agent_readonly at both the HTTP and RoomDO gates", async () => {
  const s = await seed();
  const { org, orgId, roomId, actor, orgDo, store, stub } = s;
  const employeeId = (await hire(store, orgId, "placeholder-agent")).id;
  const role = await store.getRoleByCode(orgId, "employee");
  await orgDo.adoptEmployee({ ...actor, employeeId });
  await orgDo.assignRole({ ...actor, employeeId, roleId: role!.id });
  const { token } = await openBrowserSession(org, employeeId);
  expect((await stub.join({ ...actor, employeeId })).decision).toBe("ALLOW");
  for (const role of ["member", "agent_readonly"]) {
    await db
      .prepare("INSERT OR REPLACE INTO room_roles VALUES(?,?,'employee',?,?)")
      .bind(orgId, roomId, employeeId, role)
      .run();
    for (const path of ["export", "export?format=markdown", "restore"]) {
      const res = await worker.fetch(
        new Request(`https://placeholder.test/orgs/${orgId}/rooms/${roomId}/ops/${path}`, {
          method: path === "restore" ? "POST" : "GET",
          headers: { authorization: `Bearer ${token}`, "x-employee-id": employeeId },
        }),
        env,
      );
      expect(res.status).toBe(403);
    }
    await runInDurableObject(stub, async (instance) => {
      await expect(
        instance.exportRoomEvents(
          { ...actor, actorType: "employee", actorId: employeeId },
          0,
          null,
          "",
        ),
      ).rejects.toThrow("FORBIDDEN");
    });
  }
});

it("returns an explicit failure without headers or success audit if a later page fails", async () => {
  const s = await seed();
  const exportRoomEvents = vi
    .fn()
    .mockResolvedValueOnce({
      through: 101,
      events: Array.from({ length: 100 }, (_, i) => ({ seq: i + 1 })),
    })
    .mockRejectedValue(new Error("placeholder-private"));
  const broken = Object.create(env, {
    ROOM: { value: { getByName: () => ({ exportRoomEvents }) } },
  });
  const result = await s.api("export", s.token, s.roomId, broken);
  expect(exportRoomEvents).toHaveBeenCalledTimes(2);
  expect(result.status).toBe(503);
  expect(result.headers.get("content-disposition")).toBeNull();
  expect(await result.json()).toEqual({ error: { code: "EXPORT_FAILED" } });
  expect(
    await db
      .prepare("SELECT 1 FROM room_activity WHERE room_id=? AND action='room.export'")
      .bind(s.roomId)
      .first(),
  ).toBeNull();
});

it("only allows an exact owner restore during retention and preserves history", async () => {
  const s = await seed();
  await s.post();
  const member = (await s.store.createHumanUser({ displayName: "placeholder-member" })).id;
  await s.orgDo.upsertHumanMember({ ...s.actor, targetUserId: member, role: "member" });
  const token = await s.session(member);
  await db
    .prepare("INSERT INTO room_roles VALUES(?,?,'human',?,'member')")
    .bind(s.orgId, s.roomId, member)
    .run();
  const softDelete = (at: number) =>
    db
      .prepare("UPDATE rooms SET status='archived',deleted_at_ms=? WHERE id=?")
      .bind(at, s.roomId)
      .run();
  const unarchive = (extra = "") =>
    db
      .prepare(`UPDATE rooms SET status='active',deleted_at_ms=NULL${extra} WHERE id=?`)
      .bind(s.roomId)
      .run();
  await softDelete(Date.now() - retention + 60000);
  await expect(unarchive(",name='placeholder-changed'")).rejects.toThrow("ROOM_DELETED");
  for (const op of ["restore", "export"]) expect((await s.api(op, token)).status).toBe(403);
  expect(await (await s.api("export?format=markdown")).text()).toContain("placeholder-message");
  expect(await (await s.api("restore")).json()).toEqual({ status: "active" });
  expect(await s.row()).toEqual({ status: "active", deleted_at_ms: null });
  expect((await s.stub.snapshot(s.actor)).decision).toBe("ALLOW");
  expect(await (await s.api("export")).text()).toContain("placeholder-message");
  expect((await s.api("restore")).status).toBe(404);
  expect(
    await db
      .prepare("SELECT actor_id FROM room_activity WHERE room_id=? AND action='room.restored'")
      .bind(s.roomId)
      .first(),
  ).toEqual({ actor_id: s.actor.actorId });
  await softDelete(Date.now() - retention);
  for (const op of ["restore", "export"]) expect((await s.api(op)).status).toBe(404);
  await expect(unarchive()).rejects.toThrow("ROOM_DELETED");
  expect(await purgeDeletedRooms(env, Date.now())).toBe(1);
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
  expect(await (await s.api("export")).text()).toContain("placeholder-message");
  expect((await s.api("restore")).status).toBe(404);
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
  expect(await (await api("export")).text()).toContain("placeholder-message");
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
  const audit = await db
    .prepare("SELECT * FROM audit_events WHERE org_id=? ORDER BY type")
    .bind(orgId)
    .all();
  expect(audit.results).toHaveLength(2);
  expect(audit.results[0]).toMatchObject({
    event_id: artifactId,
    type: "placeholder-event",
    actor_id: actor.actorId,
  });
  expect(audit.results[1]).toMatchObject({ type: "room.deleted", actor_id: actor.actorId });
  for (const entry of audit.results) {
    expect(Object.keys(entry).filter((k) => entry[k] !== null)).toEqual([
      "event_id",
      "org_id",
      "type",
      "actor_type",
      "actor_id",
      "occurred_at",
    ]);
  }
  expect(
    await db.prepare("SELECT 1 FROM artifacts WHERE id=?").bind(artifactId).first(),
  ).toBeNull();
  expect((await api("approvals", s.token, sibling)).status).toBe(200);
});

it("retries after storage failure and removes dependent room projections together", async () => {
  const { orgId, roomId, row, actor, post, room } = await seed();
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
  expect(list).toHaveBeenCalledOnce();
  const next = await room();
  await db
    .prepare("UPDATE rooms SET status='archived',deleted_at_ms=? WHERE id=?")
    .bind(now - retention, next)
    .run();
  expect(await purgeDeletedRooms(env, now)).toBe(1);
  expect(await row()).toBeTruthy();
  expect(await purgeDeletedRooms(env, now + 59999)).toBe(0);
  const repeated = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await purgeDeletedRooms(failed, now + 60000)).toBe(0);
    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    repeated.mockRestore();
  }
  expect(await purgeDeletedRooms(env, now + 179999)).toBe(0);
  expect(await purgeDeletedRooms(env, now + 180000)).toBe(1);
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

it("fences restoration while a truncated R2 page drains and writes one deletion marker", async () => {
  const { orgId, roomId, api, row } = await seed();
  const deleted = Date.now();
  await db
    .prepare("UPDATE rooms SET status='archived',deleted_at_ms=? WHERE id=?")
    .bind(deleted, roomId)
    .run();
  const prefix = `org/${orgId}/project/${roomId}/`;
  const key = prefix + "artifact/placeholder-object";
  const list = vi
    .fn()
    .mockResolvedValueOnce({ objects: [{ key }], truncated: true })
    .mockResolvedValueOnce({ objects: [], truncated: false });
  const remove = vi.fn();
  const paged = Object.create(env, { ARTIFACTS: { value: { list, delete: remove } } });
  const due = deleted + retention;
  expect(await purgeDeletedRooms(paged, due)).toBe(0);
  expect(list).toHaveBeenCalledWith({ prefix, limit: 500 });
  expect(remove).toHaveBeenCalledWith([key]);
  expect(await row()).toBeTruthy();
  for (const path of ["restore", "export"]) expect((await api(path)).status).toBe(404);
  await expect(
    db.prepare("UPDATE rooms SET status='active',deleted_at_ms=NULL WHERE id=?").bind(roomId).run(),
  ).rejects.toThrow("ROOM_DELETED");
  expect(await purgeDeletedRooms(paged, due + 60000)).toBe(1);
  expect(await row()).toBeNull();
  expect(
    (await db.prepare("SELECT type FROM audit_events WHERE org_id=?").bind(orgId).all()).results,
  ).toEqual([{ type: "room.deleted" }]);
});

it("purges workflow-linked task and artifact stores, event bodies, inboxes and incoming DAG edges", async () => {
  const { orgId, roomId, actor, store, room, orgDo } = await seed();
  const sibling = await room();
  const taskDO = taskStub(orgId);
  const art = artifactStub(orgId);
  const taskId = (
    await taskDO.execute({
      ...actor,
      command: "create",
      idempotencyKey: "placeholder-linked",
      title: "placeholder-title",
      objective: "placeholder-objective",
      taskId: null,
      assigneeId: null,
      dependsOn: [],
    })
  ).taskId!;
  const otherTask = (
    await taskDO.execute({
      ...actor,
      roomId: sibling,
      command: "create",
      idempotencyKey: "placeholder-sibling",
      title: "placeholder-sibling",
      objective: "placeholder-objective",
      taskId: null,
      assigneeId: null,
      dependsOn: [],
    })
  ).taskId!;
  await db
    .prepare("INSERT INTO task_dependencies VALUES(?,?,?)")
    .bind(orgId, otherTask, taskId)
    .run();
  await runInDurableObject(taskDO, (_, state) => {
    state.storage.sql.exec("INSERT INTO task_dependencies VALUES(?,?)", otherTask, taskId);
  });
  const artifact = await art.put({
    ...actor,
    taskId,
    artifactId: null,
    idempotencyKey: "placeholder-artifact",
    mediaType: "text/plain",
    filename: "placeholder-file.txt",
    checksum: null,
    bodyBase64: btoa("placeholder-content"),
  });
  expect(artifact.decision).toBe("ALLOW");
  const artifactId = artifact.artifactId!;
  await claimWorkflowStart(createId("wfr"), { orgId, taskId, artifactId, version: 1 });
  const draftKey = `org/${orgId}/project/${roomId}/draft/placeholder-draft`;
  await env.ARTIFACTS.put(draftKey, "placeholder-draft");
  const employeeId = (await hire(store, orgId, "placeholder-agent")).id;
  await orgDo.adoptEmployee({ ...actor, employeeId });
  const agent = agentStub(orgId, employeeId);
  for (const id of [roomId, sibling]) {
    const inbox = await agent.enqueue({
      orgId,
      employeeId,
      roomId: id,
      taskId: null,
      priority: 1,
      type: "message",
      body: "placeholder-body",
      idempotencyKey: id,
    });
    expect(inbox.decision).toBe("ALLOW");
  }
  const block = await orgDo.createSecurityBlock({
    ...actor,
    resourceType: "artifact",
    resourceId: artifactId,
    severity: "high",
    reason: "placeholder-reason",
  });
  expect(block.decision).toBe("ALLOW");
  await db
    .prepare(
      `INSERT INTO domain_events VALUES(?,?,NULL,'placeholder-event','human',?,'task',?,1,'placeholder-corr','placeholder-cause','placeholder-key',datetime('now'),'placeholder-body',datetime('now'))`,
    )
    .bind(taskId, orgId, actor.actorId, taskId)
    .run();
  await db
    .prepare(
      `INSERT INTO audit_events(event_id,org_id,type,actor_type,actor_id,subject_type,subject_id,seq,occurred_at,recorded_at,correlation_id,authorization_decision,policy_version,after_digest) VALUES(?,?,'placeholder-event','human',?,'task',?,1,datetime('now'),datetime('now'),'placeholder-corr','ALLOW',1,?)`,
    )
    .bind(taskId, orgId, actor.actorId, taskId, "a".repeat(64))
    .run();
  const now = Date.now();
  await db
    .prepare("UPDATE rooms SET status='archived',deleted_at_ms=? WHERE id=?")
    .bind(now - retention, roomId)
    .run();
  await expect(db.prepare("DELETE FROM rooms WHERE id=?").bind(roomId).run()).rejects.toThrow(
    "ROOM_DELETED",
  );
  await expect(
    db.prepare("DELETE FROM domain_events WHERE event_id=?").bind(taskId).run(),
  ).rejects.toThrow("AUDIT_IMMUTABLE");
  expect(await art.purgeRoomArtifacts(orgId, roomId, now)).toBe(false);
  expect(await purgeDeletedRooms(env, now)).toBe(1);
  expect(await env.ARTIFACTS.head(draftKey)).toBeNull();
  expect(await env.ARTIFACTS.head(artifactObjectKey(orgId, roomId, artifactId, 1))).toBeNull();
  for (const table of [
    "artifacts",
    "artifact_versions",
    "workflow_start_claims",
    "security_blocks",
    "task_dependencies",
    "room_purge_jobs",
  ]) {
    expect(
      await db.prepare(`SELECT 1 FROM ${table} WHERE org_id=?`).bind(orgId).first(),
      table,
    ).toBeNull();
  }
  expect(
    (
      await db
        .prepare("SELECT subject_id,room_id FROM domain_events WHERE org_id=? AND subject_id<>?")
        .bind(orgId, otherTask)
        .all()
    ).results,
  ).toEqual([]);
  expect(
    (await db.prepare("SELECT id FROM tasks WHERE org_id=?").bind(orgId).all()).results,
  ).toEqual([{ id: otherTask }]);
  expect(
    await db
      .prepare(
        "SELECT subject_id,correlation_id,policy_version,authorization_decision,after_digest FROM audit_events WHERE event_id=?",
      )
      .bind(taskId)
      .first(),
  ).toEqual({
    subject_id: null,
    correlation_id: null,
    policy_version: null,
    authorization_decision: null,
    after_digest: null,
  });
  await runInDurableObject(agent, (_, state) => {
    expect(state.storage.sql.exec("SELECT room_id FROM inbox").toArray()).toEqual([
      { room_id: sibling },
    ]);
  });
  await runInDurableObject(orgDo, (_, state) => {
    expect(state.storage.sql.exec("SELECT 1 FROM security_blocks").toArray()).toEqual([]);
  });
  await runInDurableObject(art, (_, state) => {
    for (const table of ["artifacts", "artifact_versions", "artifact_commands", "event_outbox"])
      expect(state.storage.sql.exec(`SELECT 1 FROM ${table}`).toArray(), table).toEqual([]);
  });
  await runInDurableObject(taskDO, (_, state) => {
    expect(state.storage.sql.exec("SELECT id FROM tasks").toArray()).toEqual([{ id: otherTask }]);
    expect(state.storage.sql.exec("SELECT 1 FROM task_dependencies").toArray()).toEqual([]);
  });
});
