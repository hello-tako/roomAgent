import { env } from "cloudflare:workers";
import { SELF, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { RECOVERY } from "@ai-company/policy";
import { taskStub, agentStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";
import { sweepRecovery } from "../src/recovery";
describe("runtime recovery", () => {
  it("deduplicates failure signals, denies claim and resets only for an authenticated manager", async () => {
    const { orgId, roomId, emp, humanHeaders, call } = await fixtureWithSession(),
      agent = agentStub(orgId, emp.id);
    const task = await call("task_plan", {
      room_id: roomId,
      idempotency_key: "recover_plan_1",
      tasks: [{ key: "a", title: "A", objective: "Test", depends_on: [], suggested_paths: [] }],
    });
    const id = (task.tasks as Array<{ id: string }>)[0]!.id;
    for (const source of ["task:1", "ci:2", "lease:3", "lease:3"])
      await agent.recordOutcome({
        orgId,
        employeeId: emp.id,
        outcome: "failure",
        eventKey: source,
      });
    const state = await agent.recoveryState({ orgId, employeeId: emp.id });
    expect(state.failureCount).toBe(3);
    expect(state.cooldownUntil).toBeGreaterThan(Date.now());
    expect(
      await call("task_claim", { task_id: id, idempotency_key: "cooldown_deny_claim" }),
    ).toMatchObject({ reason: "AGENT_COOLDOWN" });
    const url = `https://example.test/orgs/${orgId}/employees/${emp.id}/reset-breaker`;
    expect((await SELF.fetch(url, { method: "POST" })).status).toBe(401);
    const h = { ...humanHeaders, "x-idempotency-key": "manager_reset_breaker" };
    expect((await SELF.fetch(url, { method: "POST", headers: h })).status).toBe(200);
    expect(
      await call("task_claim", { task_id: id, idempotency_key: "after_reset_claim" }),
    ).toHaveProperty("state", "DELIVERED");
  });
  it("two concurrent ticks expire a lease once and requeue stale ACK ownership once; fresh heartbeat prevents reassignment", async () => {
    const { orgId, roomId, emp, call } = await fixtureWithSession();
    const stub = taskStub(orgId);
    const plan = await call("task_plan", {
      room_id: roomId,
      idempotency_key: "recover_stall_plan",
      tasks: [{ key: "a", title: "A", objective: "Stall", depends_on: [], suggested_paths: [] }],
    });
    const id = (plan.tasks as Array<{ id: string }>)[0]!.id;
    await call("task_claim", { task_id: id, idempotency_key: "recover_stall_claim" });
    const ack = await stub.execute({
      orgId,
      actorType: "employee",
      actorId: emp.id,
      taskId: id,
      command: "ack",
      roomId,
      assigneeId: null,
      title: null,
      objective: null,
      dependsOn: [],
      idempotencyKey: "recover_stall_ack",
    });
    expect(ack.state).toBe("ACKNOWLEDGED");
    const lease = await stub.acquireLease({
      orgId,
      employeeId: emp.id,
      taskId: id,
      repo: "acme/demoapp",
      paths: ["src/recovery/**"],
      ttlS: 300,
      idempotencyKey: "recovery_expiry_lease",
    });
    expect(lease.decision).toBe("ALLOW");
    await agentStub(orgId, emp.id).observeActivity({ orgId, employeeId: emp.id });
    const now = Date.now();
    const early = await sweepRecovery(env, now + RECOVERY.stallMs - 1000);
    expect(early.changed).toBe(1);
    const tick = now + RECOVERY.stallMs + 1000;
    const results = await Promise.all([sweepRecovery(env, tick), sweepRecovery(env, tick)]);
    expect(results.reduce((n, r) => n + r.changed, 0)).toBe(1);
    const row = await env.DB.prepare(
      "SELECT state,assignee_id,handoff_count,pause_reason FROM tasks WHERE org_id=? AND id=?",
    )
      .bind(orgId, id)
      .first();
    expect(row).toMatchObject({
      state: "QUEUED",
      assignee_id: null,
      handoff_count: 1,
      pause_reason: "STALLED",
    });
    expect((await sweepRecovery(env, tick)).changed).toBe(0);
    // At the SQLite CHECK ceiling a stalled worker must fail, never write nine.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE tasks SET state='WORKING',assignee_id=?,handoff_count=7,updated_at=? WHERE id=?",
        emp.id,
        new Date(now - 2 * RECOVERY.stallMs).toISOString(),
        id,
      );
    });
    expect((await stub.recoverCandidate({ orgId, kind: "task", id, now: tick })).changed).toBe(
      true,
    );
    expect(
      await env.DB.prepare("SELECT state,handoff_count,pause_reason FROM tasks WHERE id=?")
        .bind(id)
        .first(),
    ).toMatchObject({ state: "FAILED", handoff_count: 8, pause_reason: "HANDOFF_LIMIT" });
  });
});
