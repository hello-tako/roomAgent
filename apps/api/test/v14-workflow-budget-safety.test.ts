import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished } from "vitest";
import { executeAgentTool } from "../src/agent-turn-workflow";
import worker from "../src/index";
import {
  getUnifiedRoomBudgetSummary,
  reapStaleBudgetReservations,
  refundUnifiedBudget,
  reserveUnifiedBudget,
  settleUnifiedBudget,
} from "../src/unified-budget";
import { createStudio, hire, organizationStub, roomStub, taskStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function withEnv(overrides: Record<string, unknown>): Env {
  const descriptors: PropertyDescriptorMap = {};
  for (const [key, value] of Object.entries(overrides)) {
    descriptors[key] = { value, enumerable: true, configurable: true };
  }
  return Object.create(env, descriptors) as Env;
}

async function setup(title: string) {
  const { store, org } = await createStudio(title);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const room = await store.createRoom(org.id, { name: `${title} room`, departmentId: null });
  const employee = await hire(store, org.id, "Safety Agent");
  const role = await store.getRoleByCode(org.id, "employee");
  const od = organizationStub(org.id);
  await od.adoptEmployee({ ...owner, employeeId: employee.id });
  await od.assignRole({ ...owner, employeeId: employee.id, roleId: role!.id });
  await roomStub(org.id, room.id).join({ ...owner, roomId: room.id, employeeId: employee.id });
  const token = (await od.issueHumanSession({ ...owner, ttlSeconds: 600 })).token!;
  onTestFinished(async () => {
    await env.DB.prepare(`DELETE FROM v14_agent_turn_runs WHERE org_id = ?`).bind(org.id).run();
    await env.DB.prepare(`DELETE FROM v14_budget_reservations WHERE org_id = ?`).bind(org.id).run();
    await env.DB.prepare(`DELETE FROM w7_usage_events WHERE org_id = ? AND event_kind = 'monetary'`)
      .bind(org.id)
      .run();
  });
  return { org, room, employee, token, owner };
}

describe("workflow and budget safety regressions", () => {
  it("bounds inflated actual settlement by the reservation and reports overage", async () => {
    const { org, room, employee } = await setup("inflated settlement");
    const e = withEnv({});
    const reserved = await reserveUnifiedBudget(e, {
      orgId: org.id,
      roomId: room.id,
      employeeId: employee.id,
      sourceKind: "agent_turn",
      sourceRefId: "safety-inflated-1",
      provider: "openai",
      model: "gpt-4o-mini",
      explicitEstimatedCents: 5,
    });
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;
    const settled = await settleUnifiedBudget(e, {
      orgId: org.id,
      reservationId: reserved.reservationId,
      promptTokens: 1,
      completionTokens: 1,
      actualCents: 500000,
    });
    expect(settled.ok).toBe(true);
    expect(settled.settledCents).toBe(5);
    expect(settled.overage).toBe(true);
    const replayedSettlement = await settleUnifiedBudget(e, {
      orgId: org.id,
      reservationId: reserved.reservationId,
      promptTokens: 1,
      completionTokens: 1,
      actualCents: 500000,
    });
    expect(replayedSettlement).toEqual(settled);
    const row = await env.DB.prepare(
      `SELECT status, settled_cents FROM v14_budget_reservations WHERE id = ?`,
    )
      .bind(reserved.reservationId)
      .first<{ status: string; settled_cents: number }>();
    expect(row).toEqual({ status: "settled", settled_cents: 5 });
    const canonical = await env.DB.prepare(
      `SELECT money_status, requested_cents, accepted_cents, overage_cents
       FROM w7_usage_events WHERE event_id = ? AND event_kind = 'monetary'`,
    )
      .bind(reserved.reservationId)
      .first<{
        money_status: string;
        requested_cents: number;
        accepted_cents: number;
        overage_cents: number;
      }>();
    expect(canonical).toEqual({
      money_status: "settlement_review_required",
      requested_cents: 500000,
      accepted_cents: 5,
      overage_cents: 499995,
    });
    const summary = await getUnifiedRoomBudgetSummary(e, org.id, room.id, reserved.periodKey);
    expect(summary.settled_cents).toBe(5);
    expect(summary.total_committed_cents).toBe(5);
  });

  it("confirms repeated refunds without treating an already-refunded reservation as unresolved", async () => {
    const { org, room, employee } = await setup("idempotent refund");
    const reserved = await reserveUnifiedBudget(withEnv({}), {
      orgId: org.id,
      roomId: room.id,
      employeeId: employee.id,
      sourceKind: "agent_turn",
      sourceRefId: "safety-refund-replay-1",
      provider: "openai",
      model: "gpt-4o-mini",
      explicitEstimatedCents: 2,
    });
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;
    expect(await refundUnifiedBudget(withEnv({}), org.id, reserved.reservationId)).toBe(true);
    expect(await refundUnifiedBudget(withEnv({}), org.id, reserved.reservationId)).toBe(true);
  });

  it("reports an atomic duplicate reservation as duplicate rather than budget exceeded", async () => {
    const { org, room, employee } = await setup("atomic duplicate reservation");
    const input = {
      orgId: org.id,
      roomId: room.id,
      employeeId: employee.id,
      sourceKind: "agent_turn" as const,
      sourceRefId: "safety-atomic-duplicate-1",
      provider: "openai",
      model: "gpt-4o-mini",
      explicitEstimatedCents: 2,
    };
    const first = await reserveUnifiedBudget(withEnv({}), input);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await reserveUnifiedBudget(withEnv({}), input);
    expect(second).toMatchObject({
      ok: false,
      code: "DUPLICATE_RESERVATION",
      reservedCents: 2,
    });
    const canonicalCount = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM w7_usage_events
       WHERE org_id = ? AND event_kind = 'monetary' AND source_kind = ? AND source_ref_id = ?`,
    )
      .bind(org.id, input.sourceKind, input.sourceRefId)
      .first<{ count: number }>();
    expect(canonicalCount?.count).toBe(1);
  });

  it("keeps concurrent reservations for one source identity canonical and idempotent", async () => {
    const { org, room, employee } = await setup("concurrent duplicate reservation");
    const input = {
      orgId: org.id,
      roomId: room.id,
      employeeId: employee.id,
      sourceKind: "agent_turn" as const,
      sourceRefId: "safety-concurrent-duplicate-1",
      provider: "openai",
      model: "gpt-4o-mini",
      explicitEstimatedCents: 2,
    };
    const outcomes = await Promise.all([
      reserveUnifiedBudget(withEnv({}), input),
      reserveUnifiedBudget(withEnv({}), input),
    ]);
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(outcomes.filter((outcome) => !outcome.ok)).toHaveLength(1);
    expect(outcomes.find((outcome) => !outcome.ok)).toMatchObject({
      ok: false,
      code: "DUPLICATE_RESERVATION",
    });
    const [legacyCount, canonicalCount] = await Promise.all([
      env.DB.prepare(
        `SELECT COUNT(*) AS count FROM v14_budget_reservations
         WHERE org_id = ? AND source_kind = ? AND source_ref_id = ?`,
      )
        .bind(org.id, input.sourceKind, input.sourceRefId)
        .first<{ count: number }>(),
      env.DB.prepare(
        `SELECT COUNT(*) AS count FROM w7_usage_events
         WHERE org_id = ? AND event_kind = 'monetary' AND source_kind = ? AND source_ref_id = ?`,
      )
        .bind(org.id, input.sourceKind, input.sourceRefId)
        .first<{ count: number }>(),
    ]);
    expect(legacyCount?.count).toBe(1);
    expect(canonicalCount?.count).toBe(1);
  });

  it("requires verified pricing before reserving, even when a caller supplies a manual estimate", async () => {
    const { org, room, employee } = await setup("unknown model pricing");
    const base = {
      orgId: org.id,
      roomId: room.id,
      employeeId: employee.id,
      sourceKind: "agent_turn" as const,
      provider: "openai_compatible",
      model: "custom-unknown-v9",
      estimatedPromptTokens: 100,
      estimatedCompletionTokens: 100,
    };

    const denied = await reserveUnifiedBudget(withEnv({}), {
      ...base,
      sourceRefId: "safety-unknown-pricing-1",
    });
    expect(denied).toMatchObject({
      ok: false,
      code: "PRICING_REVIEW_REQUIRED",
      pricingUnknown: true,
      reservedCents: 0,
    });

    const callerEstimateDenied = await reserveUnifiedBudget(withEnv({}), {
      ...base,
      sourceRefId: "safety-unknown-pricing-2",
      explicitEstimatedCents: 7,
    });
    expect(callerEstimateDenied).toMatchObject({
      ok: false,
      code: "PRICING_REVIEW_REQUIRED",
      pricingUnknown: true,
    });
    const rows = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM w7_usage_events
       WHERE org_id = ? AND event_kind = 'monetary'
         AND source_ref_id IN ('safety-unknown-pricing-1', 'safety-unknown-pricing-2')
         AND money_status = 'manual_review_required' AND pricing_unknown = 1`,
    )
      .bind(org.id)
      .first<{ count: number }>();
    expect(rows?.count).toBe(2);
    const noLegacyReservations = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM v14_budget_reservations
       WHERE org_id = ? AND source_ref_id IN ('safety-unknown-pricing-1', 'safety-unknown-pricing-2')`,
    )
      .bind(org.id)
      .first<{ count: number }>();
    expect(noLegacyReservations?.count).toBe(0);
  });

  it("keeps old reservations held for manual review instead of auto-refunding by age", async () => {
    const { org, room, employee } = await setup("stale reservation hold");
    const reserved = await reserveUnifiedBudget(withEnv({}), {
      orgId: org.id,
      roomId: room.id,
      employeeId: employee.id,
      sourceKind: "agent_turn",
      sourceRefId: "safety-stale-hold-1",
      provider: "openai",
      model: "gpt-4o-mini",
      explicitEstimatedCents: 5,
    });
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;

    await env.DB.prepare(
      `UPDATE v14_budget_reservations SET created_at = '2001-01-01T00:00:00.000Z' WHERE id = ?`,
    )
      .bind(reserved.reservationId)
      .run();
    expect(await reapStaleBudgetReservations(withEnv({}), org.id, room.id)).toBe(0);
    const row = await env.DB.prepare(`SELECT status FROM v14_budget_reservations WHERE id = ?`)
      .bind(reserved.reservationId)
      .first<{ status: string }>();
    expect(row?.status).toBe("reserved");
    const summary = await getUnifiedRoomBudgetSummary(
      withEnv({}),
      org.id,
      room.id,
      reserved.periodKey,
    );
    expect(summary.reserved_cents).toBe(5);
  });

  it("counts task-cost ledger actual_cents in the unified room summary", async () => {
    const { org, room, employee } = await setup("task ledger summary");
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO task_cost_ledger (
         id, org_id, room_id, task_id, employee_id, provider, model,
         estimated_cents, actual_cents, input_tokens, output_tokens, created_at
       ) VALUES (?, ?, ?, NULL, ?, 'openai', 'gpt-5', 20, 37, 1000, 500, ?)`,
    )
      .bind(`ledger_summary_${crypto.randomUUID()}`, org.id, room.id, employee.id, now)
      .run();

    const summary = await getUnifiedRoomBudgetSummary(
      withEnv({}),
      org.id,
      room.id,
      now.slice(0, 7),
    );
    expect(summary.task_cost_ledger_cents).toBe(37);
    expect(summary.total_committed_cents).toBe(37);
  });

  it("does not resolve a waiting decision when the workflow binding is missing", async () => {
    const { org, room, employee, token } = await setup("missing workflow binding");
    const runId = "aturn_safety_missing_binding";
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO v14_agent_turn_runs (
        id, org_id, room_id, employee_id, trigger_seq, trigger_event_id,
        workflow_instance_id, status, autopilot_mode, step_count, max_steps,
        provider, model, prompt_tokens, completion_tokens, estimated_cost_cents,
        steps_json, decision_gate_id, decision_prompt, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 1, ?, NULL, 'waiting_decision', 'L2', 1, 15,
        'openai', 'gpt-4o-mini', 0, 0, 0, '[]', ?, ?, ?, ?)`,
    )
      .bind(
        runId,
        org.id,
        room.id,
        employee.id,
        "evt_missing_binding",
        "gate_safety",
        "Approve?",
        now,
        now,
      )
      .run();

    const response = await worker.fetch(
      new Request(
        `https://api.kumiro.test/orgs/${org.id}/rooms/${room.id}/agent-turns/${runId}/decision`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ option: "Approve" }),
        },
      ),
      withEnv({}),
      ctx,
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "WORKFLOW_UNAVAILABLE" } });
    const row = await env.DB.prepare(`SELECT status FROM v14_agent_turn_runs WHERE id = ?`)
      .bind(runId)
      .first<{ status: string }>();
    expect(row?.status).toBe("waiting_decision");
  });

  it("rejects a task assignee that is not an active room member", async () => {
    const { org, room, employee } = await setup("invalid assignment");
    const foreignEmployee = "emp_00000000000000000000000000000000";
    expect(foreignEmployee).not.toBe(employee.id);
    const result = await executeAgentTool(
      {
        env: withEnv({}),
        params: {
          orgId: org.id,
          roomId: room.id,
          employeeId: employee.id,
          triggerSeq: 1,
          triggerEventId: "evt_assignment_safety",
          actorType: "human",
          actorId: "human_test",
          body: "create task",
        },
        runId: "aturn_assignment_safety",
        stepNum: 1,
        moderationMode: "auto",
        allowedToolNames: ["task_create"],
      },
      {
        id: "call_invalid_assignment",
        name: "task_create",
        arguments: {
          title: "Should reject",
          objective: "No orphan task",
          assignee_id: foreignEmployee,
        },
      },
    );
    expect(result.ok).toBe(false);
    expect(result.output).toContain("active employee member");
    const task = await env.DB.prepare(
      `SELECT id FROM tasks WHERE org_id = ? AND room_id = ? AND title = 'Should reject'`,
    )
      .bind(org.id, room.id)
      .first();
    expect(task).toBeNull();
  });

  it("does not let an out-of-room employee write a compensation marker", async () => {
    const { org, room, owner } = await setup("compensation marker authorization");
    const foreignEmployee = "emp_00000000000000000000000000000000";
    const created = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: owner.actorId,
      idempotencyKey: "comp_marker_create",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Marker authorization",
      objective: "Must not be paused by an unauthorized actor",
      roomId: room.id,
      dependsOn: [],
    });
    expect(created.decision).toBe("ALLOW");
    if (created.decision !== "ALLOW" || !created.taskId) return;

    const denied = await taskStub(org.id).markCompensationPending({
      orgId: org.id,
      actorType: "employee",
      actorId: foreignEmployee,
      taskId: created.taskId,
      idempotencyKey: "comp_marker_denied",
    });
    expect(denied.decision).toBe("DENY");
    expect(denied.reason).not.toBe("ALLOWED");
    const task = await env.DB.prepare(
      `SELECT state, human_review_required, pause_reason FROM tasks WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, created.taskId)
      .first<{ state: string; human_review_required: number; pause_reason: string | null }>();
    expect(task).toEqual({ state: "CREATED", human_review_required: 0, pause_reason: null });
  });

  it("allows only an operator to mark compensation pending", async () => {
    const { org, room, employee, owner } = await setup("employee compensation marker");
    const created = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: owner.actorId,
      idempotencyKey: "employee_comp_marker_create",
      command: "create",
      taskId: null,
      assigneeId: employee.id,
      title: "Employee-created compensation task",
      objective: "Only an operator may mark compensation pending",
      roomId: room.id,
      dependsOn: [],
    });
    expect(created.decision).toBe("ALLOW");
    if (created.decision !== "ALLOW" || !created.taskId) return;

    await env.DB.prepare(
      `UPDATE tasks SET creator_type = 'employee', creator_id = ? WHERE org_id = ? AND id = ?`,
    )
      .bind(employee.id, org.id, created.taskId)
      .run();
    const denied = await taskStub(org.id).markCompensationPending({
      orgId: org.id,
      actorType: "employee",
      actorId: employee.id,
      taskId: created.taskId,
      idempotencyKey: "employee_comp_marker_attempt",
    });
    expect(denied.decision).toBe("DENY");
    expect(denied.reason).toBe("NO_PERMISSION");
    const task = await env.DB.prepare(
      `SELECT state, human_review_required, pause_reason FROM tasks WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, created.taskId)
      .first<{ state: string; human_review_required: number; pause_reason: string | null }>();
    expect(task).toEqual({ state: "CREATED", human_review_required: 0, pause_reason: null });

    const operatorMarker = await taskStub(org.id).markCompensationPending({
      orgId: org.id,
      actorType: "human",
      actorId: owner.actorId,
      taskId: created.taskId,
      idempotencyKey: "operator_comp_marker",
    });
    expect(operatorMarker.decision).toBe("ALLOW");
    expect(operatorMarker.state).toBe("PAUSED");
    expect(operatorMarker.pauseReason).toBe("COMPENSATION_PENDING");

    const repeatedMarker = await taskStub(org.id).markCompensationPending({
      orgId: org.id,
      actorType: "human",
      actorId: owner.actorId,
      taskId: created.taskId,
      idempotencyKey: "operator_comp_marker_again",
    });
    expect(repeatedMarker.decision).toBe("ALLOW");
    expect(repeatedMarker.duplicate).toBe(true);
    expect(repeatedMarker.pauseReason).toBe("COMPENSATION_PENDING");
  });

  it("exposes compensation review only to an authorized human and replays by idempotency key", async () => {
    const { org, room, owner, token } = await setup("compensation review endpoint");
    const created = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: owner.actorId,
      idempotencyKey: "comp_review_endpoint_create",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Operator review endpoint",
      objective: "Must be held for manual operator review only",
      roomId: room.id,
      dependsOn: [],
    });
    expect(created.decision).toBe("ALLOW");
    if (created.decision !== "ALLOW" || !created.taskId) return;

    const url = `https://api.kumiro.test/orgs/${org.id}/tasks/${created.taskId}/compensation-review`;
    const unauthorized = await worker.fetch(
      new Request(url, {
        method: "POST",
        headers: {
          "x-idempotency-key": "comp_review_unauth_01",
          "content-type": "application/json",
        },
        body: "{}",
      }),
      withEnv({}),
      ctx,
    );
    expect(unauthorized.status).toBe(401);

    const request = () =>
      new Request(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "x-idempotency-key": "comp_review_http_key_01",
          "content-type": "application/json",
        },
        body: "{}",
      });
    const first = await worker.fetch(request(), withEnv({}), ctx);
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody).toMatchObject({
      task_id: created.taskId,
      state: "PAUSED",
      human_review_required: true,
      pause_reason: "COMPENSATION_PENDING",
    });
    const replay = await worker.fetch(request(), withEnv({}), ctx);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(firstBody);

    const task = await env.DB.prepare(
      `SELECT state, human_review_required, pause_reason FROM tasks WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, created.taskId)
      .first<{ state: string; human_review_required: number; pause_reason: string | null }>();
    expect(task).toEqual({
      state: "PAUSED",
      human_review_required: 1,
      pause_reason: "COMPENSATION_PENDING",
    });
  });

  it("leaves failed task assignment visible for operator review", async () => {
    const { org, room, employee, token, owner } = await setup("task compensation pending");
    expect(await taskStub(org.id).armPublishFault(1)).toEqual({ armed: true });

    const result = await executeAgentTool(
      {
        env: withEnv({}),
        params: {
          orgId: org.id,
          roomId: room.id,
          employeeId: employee.id,
          triggerSeq: 1,
          triggerEventId: "evt_compensation_pending",
          actorType: "human",
          actorId: owner.actorId,
          body: "create task",
        },
        runId: "aturn_compensation_pending",
        stepNum: 1,
        moderationMode: "auto",
        allowedToolNames: ["task_create"],
      },
      {
        id: "call_compensation_pending",
        name: "task_create",
        arguments: {
          title: "Recover assignment",
          objective: "Must remain visible for reconciliation",
          assignee_id: employee.id,
        },
      },
    );

    expect(result.ok).toBe(false);
    expect(result.output).toContain("compensation=COMPENSATION_OPERATOR_REVIEW_REQUIRED");
    const task = await env.DB.prepare(
      `SELECT state, human_review_required, pause_reason FROM tasks
       WHERE org_id = ? AND room_id = ? AND title = 'Recover assignment'`,
    )
      .bind(org.id, room.id)
      .first<{ state: string; human_review_required: number; pause_reason: string }>();
    expect(task).toEqual({ state: "CREATED", human_review_required: 0, pause_reason: null });

    const reviewResponse = await worker.fetch(
      new Request(`https://api.kumiro.test/orgs/${org.id}/tasks?state=CREATED&include=details`, {
        headers: { authorization: `Bearer ${token}` },
      }),
      withEnv({}),
      ctx,
    );
    expect(reviewResponse.status).toBe(200);
    const reviewList = (await reviewResponse.json()) as {
      items: Array<{
        title: string;
        state: string;
        human_review_required?: number;
        pause_reason: string | null;
      }>;
    };
    expect(reviewList.items).toContainEqual(
      expect.objectContaining({
        title: "Recover assignment",
        state: "CREATED",
        human_review_required: 0,
        pause_reason: null,
      }),
    );
  });

  it("retries room_say after a post-commit timeout without duplicating the message", async () => {
    const { org, room, employee, owner } = await setup("room say commit timeout");
    const baseRoom = roomStub(org.id, room.id);
    let attempts = 0;
    const wrappedRoom = {
      postMessage: async (arg: unknown) => {
        attempts += 1;
        const result = await baseRoom.postMessage(arg as never);
        if (attempts === 1) throw new Error("SIMULATED_COMMIT_THEN_TIMEOUT");
        return result;
      },
    };
    const context = {
      env: withEnv({
        V7_GATEWAY_ENABLED: "1",
        ROOM: { getByName: () => wrappedRoom },
      }),
      params: {
        orgId: org.id,
        roomId: room.id,
        employeeId: employee.id,
        triggerSeq: 0,
        triggerEventId: "evt_room_say_timeout",
        actorType: "human" as const,
        actorId: owner.actorId,
        body: "reply after commit timeout",
      },
      runId: "aturn_room_say_timeout_001",
      stepNum: 1,
      moderationMode: "auto" as const,
      allowedToolNames: ["room_say"],
    };
    const call = {
      id: "call_room_say_timeout",
      name: "room_say",
      arguments: { text: "One logical reply after a server commit timeout." },
    };

    await expect(executeAgentTool(context, call)).rejects.toThrow("SIMULATED_COMMIT_THEN_TIMEOUT");
    const retried = await executeAgentTool(context, call);
    expect(retried.ok).toBe(true);
    expect(retried.replySeq).toBeGreaterThan(0);
    expect(attempts).toBe(2);
    const history = await baseRoom.history({ ...owner, roomId: room.id, limit: 20 });
    const posted = history.events.filter(
      (event) =>
        event.type === "message.created" &&
        String(event.data.body ?? "") === "One logical reply after a server commit timeout.",
    );
    expect(posted).toHaveLength(1);
  });
});
