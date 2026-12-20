import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import worker from "../src/index";
import { createStudio, hire, openBrowserSession, organizationStub, roomStub } from "./helpers";

async function setup() {
  const { org, store } = await createStudio("placeholder-templates");
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const stub = organizationStub(org.id);
  const session = await stub.issueHumanSession({ ...owner, ttlSeconds: 3600 });
  const headers = { authorization: `Bearer ${session.token}` };
  async function request(
    path: string,
    options: {
      orgId?: string;
      headers?: Record<string, string>;
      enabled?: string;
      billing?: string;
    } = {},
  ) {
    const ctx = createExecutionContext();
    const req = new Request(
      `https://placeholder-api.test/orgs/${options.orgId ?? org.id}/${path}`,
      {
        method: path.startsWith("room-templates/") ? "POST" : "GET",
        headers: options.headers ?? headers,
      },
    );
    const res = await worker.fetch(
      req,
      Object.create(env, {
        V7_GATEWAY_ENABLED: { value: options.enabled ?? "1" },
        BILLING_ENABLED: { value: options.billing ?? "0" },
      }),
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return res;
  }
  async function agent(role: string) {
    const employee = await hire(store, org.id, `placeholder-${role}`);
    const roleId = (await store.getRoleByCode(org.id, role))!.id;
    await stub.adoptEmployee({ ...owner, employeeId: employee.id });
    const assigned = await stub.assignRole({ ...owner, employeeId: employee.id, roleId });
    expect(assigned.decision, assigned.reason).toBe("ALLOW");
    const { token } = await openBrowserSession(org, employee.id);
    return { authorization: `Bearer ${token}`, "x-employee-id": employee.id };
  }
  async function human(role: "admin" | "member" | "viewer") {
    const { id } = await store.createHumanUser({ displayName: `placeholder-${role}` });
    const added = await stub.upsertHumanMember({ ...owner, targetUserId: id, role });
    expect(added.decision).toBe("ALLOW");
    const login = await stub.issueHumanSession({ ...owner, actorId: id, ttlSeconds: 3600 });
    expect(login.decision).toBe("ALLOW");
    return { id, headers: { authorization: `Bearer ${login.token}` } };
  }
  return { org, owner, request, agent, human, headers };
}

it("seeds each template with a searchable brief in its own room", async () => {
  const { request } = await setup();
  for (const [template, term] of Object.entries({
    dev: "ROLLBACK",
    design: "prototype",
    screenwriting: "logline",
    content: "audience",
  })) {
    const res = await request(`room-templates/${template}`);
    expect(res.status).toBe(201);
    const { id, brief } = await res.json<{ id: string; brief: string }>();
    expect(brief.toLowerCase()).toContain(term.toLowerCase());
    const search = await request(`rooms/${id}/ops/notes?q=${term}`);
    expect(search.status).toBe(200);
    expect(await search.json()).toMatchObject({ notes: [{ body: brief, kind: "fact" }] });
    if (template !== "dev") {
      expect(await (await request(`rooms/${id}/ops/notes?q=rollback`)).json()).toEqual({
        notes: [],
      });
    }
  }
});

it("matches literal LIKE characters and excludes superseded notes", async () => {
  const { request, org, owner } = await setup();
  const { id } = await (await request("room-templates/dev")).json<{ id: string }>();
  const room = roomStub(org.id, id);
  const note = { ...owner, roomId: id, kind: "decision" as const, body: "placeholder_old%" };
  const old = await room.note({ ...note, idempotencyKey: "placeholder-old" });
  const current = await room.note({
    ...note,
    body: 'placeholder_new%! "OR" (a+b)* : -x 100%_!',
    supersedes: old.id!,
    idempotencyKey: "placeholder-new",
  });
  expect(current.decision).toBe("ALLOW");
  const search = (q: string) => request(`rooms/${id}/ops/notes?q=${encodeURIComponent(q)}`);
  for (const q of ["%", "_", "!", "%!", "_new%!", '"OR"', "(a+b)*", ": -x", "100%_!"]) {
    expect(await (await search(q)).json(), q).toMatchObject({ notes: [{ id: current.id }] });
  }
  expect(await (await search('" OR rollback OR "')).json()).toEqual({ notes: [] });
  for (const q of [" ", "\0", "x".repeat(81)]) expect((await search(q)).status).toBe(400);
});

it("requires a human session with agent.invite, even for manager and executive agents", async () => {
  const { request, agent, human, org } = await setup();
  const other = await createStudio("placeholder-other");
  const path = "room-templates/dev";
  expect((await request(path, { enabled: "0" })).status).toBe(404);
  expect((await request(path, { headers: {} })).status).toBe(401);
  expect((await request(path, { orgId: other.org.id })).status).toBe(401);
  for (const role of ["employee", "manager", "executive"]) {
    expect((await request(path, { headers: await agent(role) })).status, role).toBe(401);
  }
  for (const role of ["member", "viewer"] as const) {
    expect((await request(path, await human(role))).status, role).toBe(403);
  }
  expect((await request("room-templates/unknown")).status).toBe(404);
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM rooms WHERE org_id IN (?,?)")
    .bind(org.id, other.org.id)
    .first("n");
  expect(count).toBe(0);
  await env.DB.prepare("UPDATE organizations SET status='suspended' WHERE id=?").bind(org.id).run();
  expect((await request(path)).status).toBe(401);
});

it("admits an admin to their new room only and records creation for the owner", async () => {
  const { request, human } = await setup();
  const admin = await human("admin");
  const existing = await (await request("room-templates/dev")).json<{ id: string }>();
  const created = await request("room-templates/design", admin);
  expect(created.status).toBe(201);
  const { id } = await created.json<{ id: string }>();
  expect((await request(`rooms/${existing.id}/ops/board`, admin)).status).toBe(403);
  expect((await request(`rooms/${id}/ops/board`, admin)).status).toBe(200);
  expect((await request(`rooms/${id}/ops/notes?q=prototype`, admin)).status).toBe(200);
  expect((await request(`rooms/${id}/ops/audit`, admin)).status).toBe(403);
  expect(await (await request(`rooms/${id}/ops/audit`)).json()).toMatchObject({
    events: [{ actor_id: admin.id, action: "room.create_from_template", subject: "design" }],
  });
});

it("keeps V6 human room creation available when templates are disabled", async () => {
  const { request, org, headers } = await setup();
  expect((await request("room-templates/dev", { enabled: "0" })).status).toBe(404);
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://placeholder-api.test/orgs/${org.id}/rooms`, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        "x-idempotency-key": "placeholder-room",
      },
      body: JSON.stringify({ name: "placeholder-room", department_id: null }),
    }),
    Object.create(env, { V7_GATEWAY_ENABLED: { value: "0" } }),
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(res.status).toBe(201);
  const activity = await env.DB.prepare("SELECT COUNT(*) AS n FROM room_activity WHERE org_id=?")
    .bind(org.id)
    .first("n");
  expect(activity).toBe(0);
});

it("finds older notes and caps the result size", async () => {
  const { request, org } = await setup();
  const { id } = await (await request("room-templates/dev")).json<{ id: string }>();
  await env.DB.prepare(
    `WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<200)
     INSERT INTO room_memory(id,org_id,room_id,kind,body,created_by,created_at,command_key)
     SELECT ?1 || n, ?2, ?1, 'fact', 'placeholder-recent', ?3, ?4, 'placeholder-' || n FROM numbers`,
  )
    .bind(id, org.id, org.createdByUserId, new Date().toISOString())
    .run();
  const search = async (q: string) =>
    (await request(`rooms/${id}/ops/notes?q=${q}`)).json<{ notes: unknown[] }>();
  expect((await search("rollback")).notes).toHaveLength(1);
  expect((await search("recent")).notes).toHaveLength(50);
});

it("reserves the last room once and respects the memory entitlement", async () => {
  const { request, org } = await setup();
  const create = () => request("room-templates/dev", { billing: "1" });
  const first = await create();
  expect(first.status).toBe(201);
  const { id } = await first.json<{ id: string }>();
  // Canonical Free plan (M1 T013 / migration 0131) includes basic room_memory and 3 active rooms.
  expect((await request(`rooms/${id}/ops/notes?q=rollback`, { billing: "1" })).status).toBe(200);
  const second = await create();
  expect(second.status).toBe(201);
  const pair = await Promise.all([create(), create()]);
  expect(pair.map((res) => res.status).sort()).toEqual([201, 402]);
  expect(await pair.find((res) => res.status === 402)!.json()).toMatchObject({
    error: { code: "PLAN_LIMIT_REACHED", resource: "rooms" },
  });
  const events = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM room_activity WHERE org_id=? AND action='room.create_from_template'",
  )
    .bind(org.id)
    .first("n");
  expect(events).toBe(3);
});
