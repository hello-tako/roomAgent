import { sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { artifactStub, organizationStub, roomStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

async function setup() {
  const session = await fixtureWithSession();
  const { orgId, roomId, emp } = session;
  const actor = { orgId, actorType: "employee" as const, actorId: emp.id };
  const restrict = () =>
    env.DB.prepare(
      `INSERT INTO room_roles(org_id, room_id, actor_type, actor_id, role)
     VALUES (?, ?, 'employee', ?, 'agent_readonly')`,
    )
      .bind(orgId, roomId, emp.id)
      .run();
  return { ...session, actor, restrict, room: roomStub(orgId, roomId) };
}

it("applies a live room downgrade to MCP, socket, REST and A2A writes while preserving reads", async () => {
  const { orgId, roomId, emp, agentHeaders, call, restrict, room, actor } = await setup();
  const args = { room_id: roomId, text: "placeholder-message", idempotency_key: "placeholder-say" };
  expect(await call("room_say", args)).toHaveProperty("seq");
  const url = `https://example.test/orgs/${orgId}`;
  const ws = (
    await SELF.fetch(`${url}/rooms/${roomId}/socket`, { headers: { Upgrade: "websocket" } })
  ).webSocket!;
  const messages: string[] = [];
  ws.addEventListener("message", (e) => void messages.push(String(e.data)));
  ws.accept();
  const send = (type: string, data: object) => ws.send(JSON.stringify({ v: 1, type, data }));
  try {
    send("session.hello", { employee_id: emp.id, token: agentHeaders.authorization.slice(7) });
    await vi.waitFor(() => expect(messages.join()).toContain("session.ready"));
    await restrict();
    send("message.send", { body: args.text, idempotency_key: "placeholder-socket" });
    await vi.waitFor(() => expect(messages.join()).toContain("NO_PERMISSION"));
  } finally {
    ws.close();
  }
  expect((await call("room_say", { ...args, idempotency_key: "placeholder-denied" })).code).toBe(
    "FORBIDDEN",
  );
  expect(await call("task_list", { room_id: roomId })).toHaveProperty("tasks");
  const note = { ...actor, roomId, body: args.text, idempotencyKey: "placeholder-note" };
  expect((await room.note({ ...note, kind: "fact" })).reason).toBe("NO_PERMISSION");
  const pat = `kmr_bot_${await sha256Hex(emp.id)}`;
  await env.DB.prepare(
    `INSERT INTO gateway_tokens
    (id,org_id,actor_type,actor_id,token_kind,token_prefix,token_hash,scopes_json,created_at)
    VALUES (?,?,'employee',?,'bot_pat',?,?,'["room.message.send","task.create"]',datetime('now'))`,
  )
    .bind("placeholder-pat", orgId, emp.id, pat.slice(0, 12), await sha256Hex(pat))
    .run();
  const post = (path: string, body: object) =>
    SELF.fetch(path, {
      method: "POST",
      headers: { authorization: `Bearer ${pat}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const rest = await post(`https://example.test/v1/rooms/${roomId}/messages`, args);
  expect(rest.status).toBe(403);
  expect(await rest.json()).toMatchObject({ error: { code: "NO_PERMISSION" } });
  const params = { room_id: roomId, message: { parts: [] } };
  expect((await post(`${url}/a2a`, { method: "message/send", params })).status).toBe(403);
});

it("uses the stored task and artifact room even when commands omit it", async () => {
  const { orgId, roomId, actor, restrict, call } = await setup();
  const plan = {
    room_id: roomId,
    idempotency_key: "placeholder-plan",
    tasks: [{ key: "a", title: "placeholder", objective: "placeholder", depends_on: [] }],
  };
  const tasks = (await call("task_plan", plan)).tasks as { id: string }[];
  const taskId = tasks[0]!.id;
  const artifacts = artifactStub(orgId);
  const put = {
    ...actor,
    roomId,
    idempotencyKey: "placeholder-put",
    artifactId: null,
    taskId: null,
    mediaType: "text/plain",
    filename: "placeholder.txt",
    checksum: null,
    bodyBase64: btoa("placeholder"),
  };
  const { artifactId } = await artifacts.put(put);
  expect(artifactId).toBeTruthy();
  await restrict();
  expect((await call("task_plan", { ...plan, idempotency_key: "placeholder-another" })).code).toBe(
    "FORBIDDEN",
  );
  expect(
    (await call("task_claim", { task_id: taskId, idempotency_key: "placeholder-claim" })).code,
  ).toBe("FORBIDDEN");
  const create = {
    room_id: roomId,
    title: "placeholder",
    objective: "placeholder",
    idempotency_key: "placeholder-create",
  };
  expect((await call("task_create", create)).code).toBe("FORBIDDEN");
  const ack = { task_id: taskId, transition: "ack", idempotency_key: "placeholder-ack" };
  expect((await call("task_update", ack)).code).toBe("FORBIDDEN");
  expect(
    (await artifacts.read({ ...actor, artifactId: artifactId!, version: null })).decision,
  ).toBe("ALLOW");
  const revise = { ...put, artifactId, roomId: null, idempotencyKey: "placeholder-revise" };
  expect((await artifacts.put(revise)).reason).toBe("NO_PERMISSION");
});

it("keeps writes in another room and V6 writes available with the role present", async () => {
  const { orgId, roomId, room, actor, fixture, restrict } = await setup();
  const other = fixture.rooms[1]!.id;
  const second = roomStub(orgId, other);
  await second.join({
    orgId,
    roomId: other,
    actorType: "human",
    actorId: fixture.human.user_id,
    employeeId: actor.actorId,
  });
  await restrict();
  const msg = { ...actor, roomId, body: "placeholder", idempotencyKey: "placeholder-msg" };
  expect((await second.postMessage({ ...msg, roomId: other })).decision).toBe("ALLOW");
  expect((await room.postMessage(msg)).reason).toBe("NO_PERMISSION");
  await runInDurableObject(organizationStub(orgId), async (instance) => {
    const bindings = (instance as unknown as { env: Env }).env;
    const previous = bindings.V7_GATEWAY_ENABLED;
    try {
      bindings.V7_GATEWAY_ENABLED = "0";
      const local = bindings.ROOM.getByName(`room:${orgId}:${roomId}`);
      expect((await local.postMessage(msg)).decision).toBe("ALLOW");
    } finally {
      bindings.V7_GATEWAY_ENABLED = previous;
    }
  });
});
