import { evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createStudio, organizationStub, testStore } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

async function setup() {
  const session = await fixtureWithSession();
  const { orgId, roomId, humanHeaders, call } = session;
  const node = (key: string, depends_on: string[]) => ({
    key,
    title: key,
    objective: "Implement",
    depends_on,
    suggested_paths: [],
  });
  const plan = await call("task_plan", {
    room_id: roomId,
    idempotency_key: "board_test_plan",
    tasks: [node("parent", []), node("child", ["parent"])],
  });
  const nodes = plan.tasks as { id: string; key: string }[];
  const parent = nodes.find((n) => n.key === "parent")!.id;
  const child = nodes.find((n) => n.key === "child")!.id;
  const ops = `https://example.test/orgs/${orgId}/rooms/${roomId}/ops`;
  const url = `${ops}/board`;
  const list = async () => {
    const res = await SELF.fetch(url, { headers: humanHeaders });
    expect(res.status).toBe(200);
    return (await res.json<{ tasks: { task_id: string }[] }>()).tasks;
  };
  const put = (id: string, data: unknown, headers: Record<string, string> = humanHeaders) =>
    SELF.fetch(`${url}/${id}`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(data),
    });
  return { ...session, parent, child, ops, list, put };
}

describe("G4 room board", () => {
  it("orders tasks and patches or clears metadata independently of TaskDO assignment", async () => {
    const { parent, child, emp, fixture, list, put } = await setup();
    const due_at = "2027-02-21T13:45:00Z";
    const human_id = fixture.human.user_id;
    expect((await put(parent, { rank: 7, due_at, human_id, assignee_id: emp.id })).status).toBe(
      200,
    );
    expect(await list()).toMatchObject([
      { task_id: child, rank: 0, status: "BLOCKED", human_id: null },
      { task_id: parent, rank: 7, due_at, human_id, assignee_id: emp.id, status: "QUEUED" },
    ]);
    expect((await put(parent, { rank: -1 })).status).toBe(200);
    expect((await list())[0]).toMatchObject({ task_id: parent, rank: -1, due_at, human_id });
    expect((await put(parent, { due_at: null, human_id: null })).status).toBe(200);
    expect((await list())[0]).toMatchObject({
      rank: -1,
      due_at: null,
      human_id: null,
      assignee_id: emp.id,
    });
  });

  it("rejects QUEUED → COMPLETED on the V7 board and still allows QUEUED → DELIVERED", async () => {
    const { parent, emp, list, put } = await setup();
    expect((await put(parent, { assignee_id: emp.id })).status).toBe(200);
    const before = await list();
    expect(before).toContainEqual(
      expect.objectContaining({ task_id: parent, status: "QUEUED", assignee_id: emp.id }),
    );

    const rejected = await put(parent, { status: "COMPLETED" });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: { code: "INVALID_TRANSITION" } });
    expect(await list()).toEqual(before);

    const accepted = await put(parent, { status: "DELIVERED" });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ task_id: parent, status: "DELIVERED" });
    expect((await list()).find((task) => task.task_id === parent)).toMatchObject({
      status: "DELIVERED",
      assignee_id: emp.id,
    });
  });

  it("moves via TaskDO, checks actor scopes, and releases the child only after completion", async () => {
    const { parent, child, emp, agentHeaders, list, put } = await setup();
    const childCard = async () => (await list()).find((t) => t.task_id === child);
    expect(await childCard()).toMatchObject({
      node_key: "child",
      plan_id: expect.any(String),
      depends_on: [parent],
      blocked_by: [parent],
      status: "BLOCKED",
    });
    const early = await put(child, { status: "QUEUED", assignee_id: emp.id, rank: 99 });
    expect(early.status).toBe(400);
    expect((await put(child, { status: "QUEUED" })).status).toBe(400);
    expect(await childCard()).toMatchObject({ rank: 0, assignee_id: null });
    expect((await put(child, { assignee_id: emp.id, rank: 7 })).status).toBe(200);
    expect(await childCard()).toMatchObject({
      status: "BLOCKED",
      rank: 7,
      assignee_id: emp.id,
      blocked_by: [parent],
      pause_reason: "DEPENDENCY_PENDING",
    });
    expect((await put(child, { status: "DELIVERED" })).status).toBe(400);
    expect((await put(parent, { status: "QUEUED", assignee_id: emp.id })).status).toBe(200);
    expect((await put(parent, { status: "DELIVERED" })).status).toBe(200);
    expect((await put(parent, { status: "ACKNOWLEDGED" })).status).toBe(403);
    expect((await put(parent, { status: "ACKNOWLEDGED", rank: 1 }, agentHeaders)).status).toBe(403);
    for (const status of ["ACKNOWLEDGED", "WORKING", "REVIEW"]) {
      const res = await put(parent, { status }, agentHeaders);
      expect(await res.json()).toMatchObject({ task_id: parent, status });
    }
    expect((await put(parent, { status: "APPROVED" })).status).toBe(200);
    expect(await childCard()).toMatchObject({ blocked_by: [parent] });
    expect((await put(parent, { status: "COMPLETED" })).status).toBe(200);
    expect(await childCard()).toMatchObject({
      status: "QUEUED",
      assignee_id: emp.id,
      pause_reason: null,
      depends_on: [parent],
      blocked_by: [],
    });
  });

  it("blocks standalone MCP tasks and rejects forced queue moves without changing metadata", async () => {
    const { call, roomId, put, list, emp } = await setup();
    const create = (key: string, depends_on: string[]) =>
      call("task_create", {
        room_id: roomId,
        title: key,
        objective: "placeholder",
        depends_on,
        idempotency_key: key,
      });
    const parent = (await create("placeholder_root", [])).task_id as string;
    const child = await create("placeholder_leaf", [parent]);
    const id = child.task_id as string;
    expect.soft(child).toMatchObject({ state: "BLOCKED" });
    expect
      .soft(await create("placeholder_leaf", [parent]))
      .toMatchObject({ state: "BLOCKED", duplicate: true, task_id: id });
    expect
      .soft((await put(id, { status: "QUEUED", assignee_id: emp.id, rank: 6 })).status)
      .toBe(400);
    expect
      .soft((await list()).find((t) => t.task_id === id))
      .toMatchObject({ status: "BLOCKED", rank: 0, assignee_id: null, blocked_by: [parent] });
    expect((await put(id, { assignee_id: emp.id })).status).toBe(200);
    expect((await list()).find((t) => t.task_id === id)).toMatchObject({
      status: "BLOCKED",
      assignee_id: emp.id,
      blocked_by: [parent],
    });
    expect((await put(id, { status: "QUEUED" })).status).toBe(400);
    expect((await put(id, { status: "DELIVERED" })).status).toBe(400);
    expect((await put(parent, { status: "CANCELLED" })).status).toBe(200);
    expect((await list()).find((t) => t.task_id === id)).toMatchObject({
      status: "BLOCKED",
      pause_reason: "UPSTREAM_FAILED",
    });
  });

  it("releases assigned and unassigned tasks on the final standalone completion and allows claims", async () => {
    const { roomId, call, parent, put, list, emp, agentHeaders } = await setup();
    const create = async (key: string, depends_on: string[]) =>
      (
        await call("task_create", {
          room_id: roomId,
          title: key,
          objective: "placeholder",
          depends_on,
          idempotency_key: key,
        })
      ).task_id as string;
    const root = await create("placeholder_root", []);
    const free = await create("placeholder_free", [root, parent]);
    const assigned = await create("placeholder_assigned", [root, parent]);
    expect((await put(assigned, { assignee_id: emp.id })).status).toBe(200);
    const complete = async (id: string) => {
      expect((await put(id, { assignee_id: emp.id })).status).toBe(200);
      for (const status of [
        "DELIVERED",
        "ACKNOWLEDGED",
        "WORKING",
        "REVIEW",
        "APPROVED",
        "COMPLETED",
      ]) {
        const employee = ["ACKNOWLEDGED", "WORKING", "REVIEW"].includes(status);
        expect(
          (await put(id, { status }, employee ? agentHeaders : undefined)).status,
          status,
        ).toBe(200);
      }
    };
    await complete(parent);
    const card = async (id: string) => (await list()).find((t) => t.task_id === id);
    for (const id of [assigned, free])
      expect.soft(await card(id)).toMatchObject({ status: "BLOCKED", blocked_by: [root] });
    await complete(root);
    expect
      .soft(await card(assigned))
      .toMatchObject({ status: "QUEUED", assignee_id: emp.id, blocked_by: [], pause_reason: null });
    expect
      .soft(await card(free))
      .toMatchObject({ status: "QUEUED", assignee_id: null, blocked_by: [], pause_reason: null });
    expect(
      await call("task_claim", { task_id: free, idempotency_key: "placeholder_claim" }),
    ).toMatchObject({ state: "DELIVERED" });
    expect((await put(assigned, { status: "DELIVERED" })).status).toBe(200);
    expect(await card(await create("placeholder_late", [root]))).toMatchObject({
      status: "CREATED",
      blocked_by: [],
    });
  });

  it("normalizes legacy queued rows in TaskDO before a resumed object accepts delivery", async () => {
    const { orgId, roomId, emp, parent, call, put } = await setup();
    const result = await call("task_create", {
      room_id: roomId,
      title: "placeholder",
      objective: "placeholder",
      depends_on: [parent],
      idempotency_key: "placeholder_old",
    });
    const id = result.task_id as string;
    const stub = env.TASK.getByName(`tasks:${orgId}`);
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec(
        "UPDATE tasks SET state='QUEUED',pause_reason=NULL,assignee_id=? WHERE id=?",
        emp.id,
        id,
      );
    });
    await evictDurableObject(stub, { webSockets: "hibernate" });
    const row = await runInDurableObject(stub, (_, state) =>
      state.storage.sql
        .exec("SELECT state,pause_reason,assignee_id FROM tasks WHERE id=?", id)
        .one(),
    );
    expect(row).toMatchObject({
      state: "BLOCKED",
      pause_reason: "DEPENDENCY_PENDING",
      assignee_id: emp.id,
    });
    expect((await put(id, { status: "DELIVERED" })).status).toBe(400);
  });

  it("returns the repaired state on an old create replay and preserves assignment on subtree cancellation", async () => {
    const { orgId, roomId, emp, child, call, put, list, humanHeaders } = await setup();
    const args = {
      room_id: roomId,
      title: "placeholder",
      objective: "placeholder",
      depends_on: [child],
      idempotency_key: "placeholder_replay",
    };
    const id = (await call("task_create", args)).task_id as string;
    const stub = env.TASK.getByName(`tasks:${orgId}`);
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec(
        "UPDATE task_commands SET state='CREATED', pause_reason=NULL WHERE task_id=? AND command_name='create'",
        id,
      );
    });
    expect
      .soft(await call("task_create", args))
      .toMatchObject({ state: "BLOCKED", duplicate: true });
    expect((await put(id, { assignee_id: emp.id })).status).toBe(200);
    const res = await SELF.fetch(
      `https://example.test/orgs/${orgId}/tasks/${child}/cancel-subtree`,
      {
        method: "POST",
        headers: { ...humanHeaders, "x-idempotency-key": "placeholder_subtree" },
      },
    );
    expect(res.status).toBe(200);
    expect((await list()).find((t) => t.task_id === id)).toMatchObject({
      status: "BLOCKED",
      assignee_id: emp.id,
      blocked_by: [child],
      pause_reason: "UPSTREAM_FAILED",
    });
  });

  it("accepts valid dependencies through the control plane and rejects malformed lists", async () => {
    const { orgId, roomId, parent, humanHeaders } = await setup();
    const create = (depends_on: unknown) =>
      SELF.fetch(`https://example.test/orgs/${orgId}/tasks`, {
        method: "POST",
        headers: {
          ...humanHeaders,
          "content-type": "application/json",
          "x-idempotency-key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          title: "placeholder",
          objective: "placeholder",
          room_id: roomId,
          assignee_id: null,
          depends_on,
          completion_policy: "NONE",
        }),
      });
    expect(await (await create([parent])).json()).toMatchObject({ state: "BLOCKED" });
    expect((await create(parent)).status).toBe(400);
  });

  it("keeps the dependency edge when a manager waives a cancelled parent", async () => {
    const { parent, child, orgId, humanHeaders, list, put } = await setup();
    expect((await put(parent, { status: "CANCELLED" })).status).toBe(200);
    const childCard = async () => (await list()).find((t) => t.task_id === child);
    expect(await childCard()).toMatchObject({
      status: "BLOCKED",
      pause_reason: "UPSTREAM_FAILED",
      blocked_by: [parent],
    });
    const waived = await SELF.fetch(`https://example.test/orgs/${orgId}/tasks/${child}/unblock`, {
      method: "POST",
      headers: { ...humanHeaders, "x-idempotency-key": "board_waive_parent" },
    });
    expect(waived.status).toBe(200);
    expect(await childCard()).toMatchObject({
      status: "QUEUED",
      depends_on: [parent],
      blocked_by: [],
    });
  });

  it("rejects invalid inputs and out-of-room targets before mutating either store", async () => {
    const { parent, fixture, emp, list, put } = await setup();
    const before = await list();
    for (const data of [
      undefined,
      null,
      {},
      { rank: 1.2 },
      { rank: "1" },
      { due_at: "2027-02-30T00:00:00Z" },
      { status: "PAUSED" },
      { status: "unknown" },
      { status: "CANCELLED", assignee_id: emp.id },
      { status: "CANCELLED", actor_id: emp.id },
      { human_id: emp.id },
      { assignee_id: null },
    ]) {
      expect((await put(parent, data)).status).toBe(400);
    }
    const outsider = fixture.employees.find((e) => !fixture.rooms[0]!.member_ids.includes(e.id))!;
    expect((await put(parent, { assignee_id: outsider.id })).status).toBe(404);
    expect((await put(parent, { rank: 3, status: "COMPLETED" })).status).toBe(400);
    expect(await list()).toEqual(before);
  });

  it("keeps board reads, moves and metadata within the task's room and organization", async () => {
    const { parent, orgId, fixture, humanHeaders, list } = await setup();
    const before = await list();
    const foreign = await createStudio("placeholder-foreign");
    const { id } = await foreign.store.createRoom(foreign.org.id, {
      name: "placeholder-room",
      departmentId: null,
    });
    for (const roomId of [fixture.rooms[1]!.id, id]) {
      const url = `https://example.test/orgs/${orgId}/rooms/${roomId}/ops/board`;
      const board = await SELF.fetch(url, { headers: humanHeaders });
      expect(board.status).toBe(roomId === id ? 404 : 200);
      if (board.ok) {
        const { tasks } = await board.json<{ tasks: { task_id: string }[] }>();
        expect(tasks.map((task) => task.task_id)).not.toContain(parent);
      }
      const res = await SELF.fetch(`${url}/${parent}`, {
        method: "PUT",
        headers: { ...humanHeaders, "content-type": "application/json" },
        body: JSON.stringify({ status: "CANCELLED", rank: 12 }),
      });
      expect(res.status).toBe(404);
    }
    expect(await list()).toEqual(before);
  });

  it("allows room approvers to approve, but only the owner can set roles", async () => {
    const { orgId, fixture, ops, parent, put, humanHeaders, agentHeaders, emp } = await setup();
    const stub = organizationStub(orgId);
    const owner = { orgId, actorType: "human" as const, actorId: fixture.human.user_id };
    const { id } = await testStore().createHumanUser({ displayName: "placeholder-admin" });
    const added = await stub.upsertHumanMember({ ...owner, targetUserId: id, role: "admin" });
    expect(added.decision).toBe("ALLOW");
    const login = await stub.issueHumanSession({ ...owner, actorId: id, ttlSeconds: 3600 });
    const headers = { authorization: `Bearer ${login.token}` };
    const setRole = (role: string | null, auth = humanHeaders, target = id) =>
      SELF.fetch(`${ops}/roles/${target}`, {
        method: "PUT",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ role }),
      });
    const read = async (path: string) => (await SELF.fetch(`${ops}/${path}`, { headers })).status;
    expect(await read("board")).toBe(403);
    expect((await setRole("member")).status).toBe(200);
    expect(await read("board")).toBe(200);
    expect(await read("audit")).toBe(403);
    expect((await setRole("agent_readonly", headers, emp.id)).status).toBe(403);
    expect((await put(parent, { assignee_id: emp.id }, headers)).status).toBe(200);
    expect((await put(parent, { status: "DELIVERED" })).status).toBe(200);
    for (const status of ["ACKNOWLEDGED", "WORKING", "REVIEW"]) {
      expect((await put(parent, { status }, agentHeaders)).status).toBe(200);
    }
    expect((await put(parent, { status: "APPROVED" }, headers)).status).toBe(403);
    expect((await setRole("approver")).status).toBe(200);
    expect(await read("audit")).toBe(200);
    expect((await setRole("agent_readonly", headers, emp.id)).status).toBe(403);
    expect((await put(parent, { status: "APPROVED" }, headers)).status).toBe(200);
    expect((await setRole(null)).status).toBe(200);
    expect(await read("board")).toBe(403);
    expect(await read("audit")).toBe(403);
  });

  it("requires both active workspace membership and explicit room membership for other humans", async () => {
    const { parent, orgId, ops, humanHeaders, put, list } = await setup();
    const { id: human_id } = await testStore().createHumanUser({ displayName: "Board member" });
    const headers = { ...humanHeaders, "content-type": "application/json" };
    const added = await SELF.fetch(`https://example.test/v1/orgs/${orgId}/members`, {
      method: "POST",
      headers,
      body: JSON.stringify({ user_id: human_id, role: "member" }),
    });
    expect(added.status).toBe(201);
    expect((await put(parent, { human_id, status: "CANCELLED" })).status).toBe(404);
    const joined = await SELF.fetch(`${ops}/roles/${human_id}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ role: "member" }),
    });
    expect(joined.status).toBe(200);
    expect((await put(parent, { human_id })).status).toBe(200);
    expect((await list()).find((t) => t.task_id === parent)).toMatchObject({
      human_id,
      status: "QUEUED",
    });
    await env.DB.prepare(
      "UPDATE organization_human_memberships SET status='suspended' WHERE org_id=? AND user_id=?",
    )
      .bind(orgId, human_id)
      .run();
    expect((await put(parent, { human_id })).status).toBe(404);
  });
});
