/**
 * V14 Phase 1 Tests:
 * - V14-013: Cloud Autopilot Multi-Step Engine (`AgentTurnWorkflow` / `executeAgentTurnDirect`)
 *   including multi-step ReAct tool calls (`task_create` -> `room_note` -> `room_say @AgentB`),
 *   automatic handoff waking Agent B, live Glass-Box activity, and Decision Gate pause/resolve.
 * - V14-014: `UnifiedBudgetService` atomic reservation across `room_budgets` + `room_cost_budgets`
 *   + `v14_budget_reservations`, concurrency race safety, settle/refund, and summary route.
 * - V14-010: Runner Presets (`GET /runner/presets`) & Test Connection (`POST /runner/test`)
 *   verifying Neo.FPT.ai preset, `max_completion_tokens` for `gpt-5`/`o3-mini`, and `pricing_unknown`.
 * - V14-015: Smart Catch-Up Digest (`GET /v1/rooms/:roomId/catchup`) enforcing token `room_id`
 *   scope and strict `< 16 KB` payload ceiling + discovery documentation.
 */
import { env, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { describe, expect, it, onTestFinished } from "vitest";
import { AgentTurnWorkflow, executeAgentTurnDirect } from "../src/agent-turn-workflow";
import { executeHostedRunnerJob } from "../src/hosted-runner";
import worker from "../src/index";
import { callLlmWithTools } from "../src/llm-client";
import {
  getUnifiedRoomBudgetSummary,
  refundUnifiedBudget,
  reserveUnifiedBudget,
  settleUnifiedBudget,
} from "../src/unified-budget";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

const ENC = "test-v14-runner-enc-key-0123456789abcdef";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function withEnv(overrides: Record<string, unknown>): Env {
  const descriptors: PropertyDescriptorMap = {};
  for (const [k, value] of Object.entries(overrides)) {
    descriptors[k] = { value, enumerable: true, configurable: true };
  }
  return Object.create(env, descriptors) as Env;
}

function api(
  e: Env,
  path: string,
  options: { method?: string; token?: string; json?: unknown } = {},
) {
  return worker.fetch(
    new Request(`https://api.kumiro.test${path}`, {
      method: options.method ?? "GET",
      headers: {
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.json !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: options.json !== undefined ? JSON.stringify(options.json) : undefined,
    }),
    e,
    ctx,
  );
}

async function seedCloudWorkspace(title: string) {
  const { store, org } = await createStudio(title);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const od = organizationStub(org.id);
  const role = await store.getRoleByCode(org.id, "employee");
  const room = await store.createRoom(org.id, { name: `${title} Room`, departmentId: null });
  const stub = roomStub(org.id, room.id);

  const agentA = await hire(store, org.id, "Architect");
  const agentB = await hire(store, org.id, "Builder");
  for (const emp of [agentA, agentB]) {
    await od.adoptEmployee({ ...owner, employeeId: emp.id });
    await od.assignRole({ ...owner, employeeId: emp.id, roleId: role!.id });
    await stub.join({ ...owner, roomId: room.id, employeeId: emp.id });
  }
  const token = (await od.issueHumanSession({ ...owner, ttlSeconds: 3600 })).token!;

  onTestFinished(async () => {
    await env.DB.prepare(`DELETE FROM v14_agent_turn_runs WHERE org_id = ?`).bind(org.id).run();
    await env.DB.prepare(`DELETE FROM v14_budget_reservations WHERE org_id = ?`).bind(org.id).run();
    await env.DB.prepare(`DELETE FROM hosted_runner_runs WHERE org_id = ?`).bind(org.id).run();
  });

  return { store, org, owner, od, room, stub, agentA, agentB, token };
}

describe("V14-010, V14-013, V14-014, V14-015: AgentTurnWorkflow, UnifiedBudget, Presets & Catch-Up", () => {
  it("runs multi-step ReAct AgentTurnWorkflow (task_create -> room_note -> room_say @Builder) and supports Decision Gate pause/resolve", async () => {
    const { org, owner, room, stub, agentA, agentB, token } = await seedCloudWorkspace("v14-react");
    const e = withEnv({
      V7_GATEWAY_ENABLED: "1",
      V9_GLASSBOX_STREAM_ENABLED: "1",
      CLOUD_AUTOPILOT_RUNNER_ENABLED: "1",
      WEBHOOK_ENCRYPTION_KEY: ENC,
    });

    // Configure BYOK runner for Agent A (Neo.FPT.ai preset style)
    const putRunner = await api(e, `/orgs/${org.id}/agents/${agentA.id}/runner`, {
      method: "PUT",
      token,
      json: {
        provider: "openai_compatible",
        model: "Qwen3-32B",
        base_url: "https://token-api.fpt.ai/v1",
        api_key: "test-fpt-neo-runner-token-001",
        system_prompt:
          "You are Architect. Break work into tasks, record notes, and hand off to @Builder.",
        max_tokens: 512,
        monthly_budget_cents: 5000,
      },
    });
    expect(putRunner.status).toBe(200);

    // Human posts initial mission request mentioning @Architect
    const triggerMsg = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "@Architect plan the billing export feature and hand off implementation to @Builder",
      mentionsJson: JSON.stringify([agentA.id]),
      idempotencyKey: "react_trigger_1",
    });
    expect(triggerMsg.decision).toBe("ALLOW");

    // Mock multi-step OpenAI-compatible tool-calling LLM:
    // Step 1: calls task_create + room_note
    // Step 2: calls room_say mentioning @Builder
    // Step 3: returns final summary
    let llmCall = 0;
    const capturedUserPrompts: string[] = [];
    const mockFetcher: typeof fetch = async (_url, init) => {
      llmCall += 1;
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<{ role: string; content: string }>;
      };
      if (llmCall === 1) {
        capturedUserPrompts.push(parsed.messages.find((m) => m.role === "user")?.content ?? "");
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "",
                  tool_calls: [
                    {
                      id: "call_task_1",
                      type: "function",
                      function: {
                        name: "task_create",
                        arguments: JSON.stringify({
                          title: "Implement billing CSV export",
                          objective:
                            "Build GET /orgs/:orgId/billing/export.csv with streaming rows",
                          assignee_id: agentB.id,
                        }),
                      },
                    },
                    {
                      id: "call_note_1",
                      type: "function",
                      function: {
                        name: "room_note",
                        arguments: JSON.stringify({
                          kind: "decision",
                          body: "Billing export uses UTF-8 BOM CSV with 30-day default window.",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 420, completion_tokens: 95 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (llmCall === 2) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "",
                  tool_calls: [
                    {
                      id: "call_say_1",
                      type: "function",
                      function: {
                        name: "room_say",
                        arguments: JSON.stringify({
                          text: "@Builder I created the task and recorded the CSV spec in room memory. Ready for implementation!",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 580, completion_tokens: 42 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Handoff complete." } }],
          usage: { prompt_tokens: 610, completion_tokens: 12 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const mockDns: typeof fetch = async () =>
      new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    // Execute via hosted runner V2 -> routes into executeAgentTurnDirect because CLOUD_AUTOPILOT_RUNNER_ENABLED=1
    const runnerResult = await executeHostedRunnerJob(
      e,
      {
        kind: "v7_hosted_runner",
        org_id: org.id,
        room_id: room.id,
        employee_id: agentA.id,
        trigger_seq: triggerMsg.event!.seq,
        trigger_event_id: triggerMsg.event!.event_id,
        actor_type: "human",
        actor_id: owner.actorId,
        body: "@Architect plan the billing export feature and hand off implementation to @Builder",
        attempt: 1,
      },
      mockFetcher,
      15_000,
      mockDns,
    );
    expect(runnerResult.outcome).toBe("completed");
    expect(llmCall).toBe(3);

    // Rich context prompt included real display names and untrusted isolation tags
    expect(capturedUserPrompts[0]).toContain("Architect");
    expect(capturedUserPrompts[0]).toContain("Builder");
    expect(capturedUserPrompts[0]).toMatch(/<untrusted_room_message_[0-9a-f]+>/);

    // Verify task was created, note persisted, and @Builder handoff message posted + delivered
    const taskRow = await env.DB.prepare(
      `SELECT id, title, assignee_id FROM tasks WHERE org_id = ? AND room_id = ? LIMIT 1`,
    )
      .bind(org.id, room.id)
      .first<{ id: string; title: string; assignee_id: string | null }>();
    expect(taskRow?.title).toBe("Implement billing CSV export");

    const mem = await stub.memory({ ...owner, roomId: room.id });
    expect(mem.notes.some((n) => n.body.includes("UTF-8 BOM CSV"))).toBe(true);

    const hist = await stub.history({ ...owner, roomId: room.id, limit: 20 });
    const handoffMsg = hist.events.find(
      (ev) => ev.type === "message.created" && String(ev.data.body ?? "").includes("@Builder"),
    );
    expect(handoffMsg).toBeTruthy();

    // Verify turn run was recorded and listed by GET /agent-turns
    const turnsRes = await api(e, `/orgs/${org.id}/rooms/${room.id}/agent-turns`, { token });
    expect(turnsRes.status).toBe(200);
    const turnsJson = (await turnsRes.json()) as {
      turns: Array<{ status: string; step_count: number; steps: Array<{ tool?: string }> }>;
    };
    expect(turnsJson.turns.length).toBe(1);
    expect(turnsJson.turns[0]!.status).toBe("completed");
    expect(turnsJson.turns[0]!.step_count).toBe(3);
    expect(turnsJson.turns[0]!.steps.map((s) => s.tool).filter(Boolean)).toEqual([
      "task_create",
      "room_note",
      "room_say",
    ]);

    // Decision Gate flow: agent pauses on request_human_decision -> human resolves via API
    const decisionFetcher: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "call_gate_1",
                    type: "function",
                    function: {
                      name: "request_human_decision",
                      arguments: JSON.stringify({
                        prompt: "Deploy billing export to staging or production first?",
                        options: ["Staging first", "Production directly"],
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 30 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const gateRun = await executeAgentTurnDirect(
      e,
      {
        orgId: org.id,
        roomId: room.id,
        employeeId: agentA.id,
        triggerSeq: triggerMsg.event!.seq,
        triggerEventId: "evt_decision_gate_test",
        actorType: "human",
        actorId: owner.actorId,
        body: "Should we deploy now?",
      },
      {
        fetcher: decisionFetcher,
        dnsFetcher: mockDns,
        workflowInstanceId: "wf_v14_decision_gate_test",
      },
    );
    expect(gateRun.outcome).toBe("waiting_decision");
    expect(gateRun.decisionGateId).toMatch(/^gate_/);

    const decisionPath = `/orgs/${org.id}/rooms/${room.id}/agent-turns/${gateRun.runId}/decision`;
    const unavailableRes = await api(e, decisionPath, {
      method: "POST",
      token,
      json: { option: "Staging first" },
    });
    expect(unavailableRes.status).toBe(503);
    expect(((await unavailableRes.json()) as { error: { code: string } }).error.code).toBe(
      "WORKFLOW_UNAVAILABLE",
    );
    const waitingRun = await env.DB.prepare(
      `SELECT status, workflow_instance_id FROM v14_agent_turn_runs WHERE id = ?`,
    )
      .bind(gateRun.runId)
      .first<{ status: string; workflow_instance_id: string | null }>();
    expect(waitingRun?.status).toBe("waiting_decision");
    expect(waitingRun?.workflow_instance_id).toBe("wf_v14_decision_gate_test");

    let decisionDelivered = false;
    const eWithDecisionWorkflow = withEnv({
      V7_GATEWAY_ENABLED: "1",
      V9_GLASSBOX_STREAM_ENABLED: "1",
      CLOUD_AUTOPILOT_RUNNER_ENABLED: "1",
      WEBHOOK_ENCRYPTION_KEY: ENC,
      AGENT_TURN: {
        get: async (instanceId: string) => ({
          sendEvent: async () => {
            expect(instanceId).toBe("wf_v14_decision_gate_test");
            decisionDelivered = true;
          },
        }),
      },
    });
    const resolveRes = await api(eWithDecisionWorkflow, decisionPath, {
      method: "POST",
      token,
      json: { option: "Staging first" },
    });
    expect(resolveRes.status).toBe(200);
    const resolved = (await resolveRes.json()) as { ok: boolean; resolution: string };
    expect(resolved.ok).toBe(true);
    expect(resolved.resolution).toBe("Staging first");
    expect(decisionDelivered).toBe(true);

    // Second resolution returns 409 conflict
    const dupResolve = await api(eWithDecisionWorkflow, decisionPath, {
      method: "POST",
      token,
      json: { option: "Production directly" },
    });
    expect(dupResolve.status).toBe(409);
  });

  it("fails honestly on publish and ack denial and replays post-commit final publication idempotently", async () => {
    const { org, owner, room, stub, agentA, token } =
      await seedCloudWorkspace("v14-final-say-denied");
    const e = withEnv({
      V7_GATEWAY_ENABLED: "1",
      V9_GLASSBOX_STREAM_ENABLED: "1",
      CLOUD_AUTOPILOT_RUNNER_ENABLED: "1",
      WEBHOOK_ENCRYPTION_KEY: ENC,
    });
    const putRunner = await api(e, `/orgs/${org.id}/agents/${agentA.id}/runner`, {
      method: "PUT",
      token,
      json: {
        provider: "openai_compatible",
        model: "Qwen3-32B",
        base_url: "https://token-api.fpt.ai/v1",
        api_key: "test-final-publish-token-001",
        system_prompt: "Return one concise final answer.",
        max_tokens: 128,
        monthly_budget_cents: 5000,
      },
    });
    expect(putRunner.status).toBe(200);

    const trigger = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "@Architect verify final delivery handling",
      mentionsJson: JSON.stringify([agentA.id]),
      idempotencyKey: "final_publish_denied_trigger",
    });
    expect(trigger.decision).toBe("ALLOW");
    const baseRoom = roomStub(org.id, room.id);
    const ackStatuses: string[] = [];
    let denyPublish = true;
    let denyDoneAck = false;
    let throwAfterCommitOnce = false;
    let finalReplyText = "The final response could not be published.";
    let publishAttempts = 0;
    let postCommitRetryAttempts = 0;
    const deniedRoom = {
      history: (arg: unknown) => baseRoom.history(arg as never),
      memory: (arg: unknown) => baseRoom.memory(arg as never),
      turnStatus: (arg: unknown) => baseRoom.turnStatus(arg as never),
      heartbeat: (arg: unknown) => baseRoom.heartbeat(arg as never),
      ackDelivery: async (arg: { status?: string }) => {
        if (arg.status) ackStatuses.push(arg.status);
        if (denyDoneAck && arg.status === "done") {
          return {
            decision: "DENY" as const,
            reason: "INJECTED_DONE_ACK_FAILURE",
            status: "delivered" as const,
          };
        }
        return baseRoom.ackDelivery(arg as never);
      },
      emitSystemEvent: (arg: unknown) => baseRoom.emitSystemEvent(arg as never),
      postMessage: async (arg: unknown) => {
        if (denyPublish) {
          publishAttempts += 1;
          return {
            decision: "DENY" as const,
            reason: "INJECTED_FINAL_PUBLISH_FAILURE",
            event: null,
            duplicate: false,
          };
        }
        postCommitRetryAttempts += 1;
        const result = await baseRoom.postMessage(arg as never);
        if (throwAfterCommitOnce) {
          throwAfterCommitOnce = false;
          throw new Error("SIMULATED_FINAL_PUBLISH_COMMIT_THEN_TIMEOUT");
        }
        return result;
      },
    };
    const injectedEnv = withEnv({
      V7_GATEWAY_ENABLED: "1",
      V9_GLASSBOX_STREAM_ENABLED: "1",
      CLOUD_AUTOPILOT_RUNNER_ENABLED: "1",
      WEBHOOK_ENCRYPTION_KEY: ENC,
      ROOM: { getByName: () => deniedRoom },
    });
    const fetcher: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: finalReplyText } }],
          usage: { prompt_tokens: 40, completion_tokens: 9 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const dnsFetcher: typeof fetch = async () =>
      new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    const outcome = await executeAgentTurnDirect(
      injectedEnv,
      {
        orgId: org.id,
        roomId: room.id,
        employeeId: agentA.id,
        triggerSeq: trigger.event!.seq,
        triggerEventId: trigger.event!.event_id,
        actorType: "human",
        actorId: owner.actorId,
        body: "Verify final delivery handling",
      },
      { fetcher, dnsFetcher },
    );

    expect(outcome.outcome).toBe("failed");
    expect(publishAttempts).toBe(1);
    expect(ackStatuses).toContain("failed");
    expect(ackStatuses).not.toContain("done");
    const row = await env.DB.prepare(
      `SELECT status, final_reply_seq, error_code FROM v14_agent_turn_runs WHERE id = ?`,
    )
      .bind(outcome.runId)
      .first<{ status: string; final_reply_seq: number | null; error_code: string | null }>();
    expect(row?.status).toBe("failed");
    expect(row?.final_reply_seq).toBeNull();
    expect(row?.error_code).toContain("INJECTED_FINAL_PUBLISH_FAILURE");

    denyPublish = false;
    denyDoneAck = true;
    finalReplyText = "The done acknowledgement test response.";
    const ackTrigger = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "@Architect verify rejected done acknowledgement",
      mentionsJson: JSON.stringify([agentA.id]),
      idempotencyKey: "done_ack_failure_trigger",
    });
    expect(ackTrigger.decision).toBe("ALLOW");
    const ackOutcome = await executeAgentTurnDirect(
      injectedEnv,
      {
        orgId: org.id,
        roomId: room.id,
        employeeId: agentA.id,
        triggerSeq: ackTrigger.event!.seq,
        triggerEventId: ackTrigger.event!.event_id,
        actorType: "human",
        actorId: owner.actorId,
        body: "Verify rejected done acknowledgement",
      },
      { fetcher, dnsFetcher },
    );
    expect(ackOutcome.outcome).toBe("failed");
    expect(ackStatuses.slice(-2)).toEqual(["done", "failed"]);
    const ackRow = await env.DB.prepare(
      `SELECT status, final_reply_seq, error_code FROM v14_agent_turn_runs WHERE id = ?`,
    )
      .bind(ackOutcome.runId)
      .first<{ status: string; final_reply_seq: number | null; error_code: string | null }>();
    expect(ackRow?.status).toBe("failed");
    expect(ackRow?.final_reply_seq).not.toBeNull();
    expect(ackRow?.error_code).toContain("TRIGGER_DONE_ACK_FAILED:INJECTED_DONE_ACK_FAILURE");

    denyDoneAck = false;
    finalReplyText = "Retry one logical final publish.";
    postCommitRetryAttempts = 0;
    throwAfterCommitOnce = true;
    const retryTrigger = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "@Architect retry final publish after commit timeout",
      mentionsJson: JSON.stringify([agentA.id]),
      idempotencyKey: "final_publish_commit_timeout_trigger",
    });
    expect(retryTrigger.decision).toBe("ALLOW");
    const retryStepNames: string[] = [];
    const workflow = Object.create(AgentTurnWorkflow.prototype) as AgentTurnWorkflow;
    Object.defineProperty(workflow, "env", { value: injectedEnv, configurable: true });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("dns-query")) {
        return new Response(
          JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }),
          { status: 200, headers: { "content-type": "application/dns-json" } },
        );
      }
      return fetcher(input, init);
    }) as typeof fetch;
    try {
      const retryOutcome = await workflow.run(
        {
          instanceId: "wf_inst_final_publish_commit_timeout",
          timestamp: new Date(),
          payload: {
            orgId: org.id,
            roomId: room.id,
            employeeId: agentA.id,
            triggerSeq: retryTrigger.event!.seq,
            triggerEventId: retryTrigger.event!.event_id,
            actorType: "human",
            actorId: owner.actorId,
            body: "Retry final publish after a commit timeout",
          },
        } as unknown as WorkflowEvent<never>,
        {
          do: async (name: string, fn: () => Promise<unknown>) => {
            retryStepNames.push(name);
            if (name === "step-1-final-say") {
              try {
                return await fn();
              } catch {
                return fn();
              }
            }
            return fn();
          },
          waitForEvent: async () => ({ payload: { resolution: "OK", resolvedBy: owner.actorId } }),
        } as unknown as WorkflowStep,
      );
      expect(retryOutcome.outcome).toBe("completed");
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(retryStepNames).toContain("step-1-final-say");
    expect(postCommitRetryAttempts).toBe(2);
    const history = await baseRoom.history({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: owner.actorId,
      limit: 100,
    });
    expect(
      history.events.filter(
        (event) =>
          event.type === "message.created" &&
          event.data.body === "Retry one logical final publish.",
      ),
    ).toHaveLength(1);
  });

  it("enforces UnifiedBudgetService atomic caps concurrently across room_budgets and room_cost_budgets", async () => {
    const { org, room, agentA, token } = await seedCloudWorkspace("v14-budget");
    const e = withEnv({ V7_GATEWAY_ENABLED: "1" });
    // Set a strict room_budgets monthly cap of 10 cents
    await env.DB.prepare(
      `INSERT INTO room_budgets (org_id, room_id, monthly_budget_cents, approval_threshold_cents, revision, updated_by)
       VALUES (?, ?, 10, NULL, 'rev_1', ?)`,
    )
      .bind(org.id, room.id, org.createdByUserId)
      .run();

    // Fire 3 concurrent 6-cent reservations -> at most ONE can succeed under a 10-cent cap!
    const results = await Promise.all([
      reserveUnifiedBudget(e, {
        orgId: org.id,
        roomId: room.id,
        employeeId: agentA.id,
        sourceKind: "agent_turn",
        sourceRefId: "turn_race_1",
        provider: "openai",
        model: "gpt-4o-mini",
        explicitEstimatedCents: 6,
      }),
      reserveUnifiedBudget(e, {
        orgId: org.id,
        roomId: room.id,
        employeeId: agentA.id,
        sourceKind: "agent_turn",
        sourceRefId: "turn_race_2",
        provider: "openai",
        model: "gpt-4o-mini",
        explicitEstimatedCents: 6,
      }),
      reserveUnifiedBudget(e, {
        orgId: org.id,
        roomId: room.id,
        employeeId: agentA.id,
        sourceKind: "agent_turn",
        sourceRefId: "turn_race_3",
        provider: "openai",
        model: "gpt-4o-mini",
        explicitEstimatedCents: 6,
      }),
    ]);

    const succeeded = results.filter((r) => r.ok);
    const blocked = results.filter((r) => !r.ok);
    expect(succeeded.length).toBe(1);
    expect(blocked.length).toBe(2);
    expect(blocked.every((b) => !b.ok && b.code === "BUDGET_EXCEEDED")).toBe(true);

    // Settle the winner down to 2 cents -> frees 8 cents so a 5-cent reservation succeeds!
    const winner = succeeded[0]!;
    if (winner.ok) {
      await settleUnifiedBudget(e, {
        orgId: org.id,
        reservationId: winner.reservationId,
        promptTokens: 500,
        completionTokens: 200,
        actualCents: 2,
      });
    }

    const second = await reserveUnifiedBudget(e, {
      orgId: org.id,
      roomId: room.id,
      employeeId: agentA.id,
      sourceKind: "sandbox",
      sourceRefId: "sbx_1",
      provider: "openai_compatible",
      model: "custom-model-unknown",
      explicitEstimatedCents: 5,
    });
    expect(second).toMatchObject({
      ok: false,
      code: "PRICING_REVIEW_REQUIRED",
      pricingUnknown: true,
    });
    const reviewEvent = await env.DB.prepare(
      `SELECT money_status, reason_code FROM w7_usage_events
       WHERE org_id = ? AND event_kind = 'monetary' AND source_kind = 'sandbox' AND source_ref_id = ?`,
    )
      .bind(org.id, "sbx_1")
      .first<{ money_status: string; reason_code: string }>();
    expect(reviewEvent).toEqual({
      money_status: "manual_review_required",
      reason_code: "MODEL_PRICING_UNKNOWN",
    });

    const summary = await getUnifiedRoomBudgetSummary(e, org.id, room.id);
    expect(summary.monthly_budget_cents).toBe(10);
    expect(summary.settled_cents).toBe(2);
    expect(summary.remaining_cents).toBe(8);

    const httpRes = await api(e, `/orgs/${org.id}/rooms/${room.id}/budget/unified`, { token });
    expect(httpRes.status).toBe(200);
    const httpSummary = (await httpRes.json()) as {
      settled_cents: number;
      remaining_cents: number;
    };
    expect(httpSummary.settled_cents).toBe(2);
    expect(httpSummary.remaining_cents).toBe(8);
  });

  it("exposes 10 runner presets including Neo.FPT.ai and xAI Grok and Smart Catch-Up Digest (< 16 KB + redaction + room scope)", async () => {
    const { store, org, owner, room, stub, agentA, token } =
      await seedCloudWorkspace("v14-presets-catchup");
    const otherRoom = await store.createRoom(org.id, {
      name: "Other Secret Room",
      departmentId: null,
    });
    const e = withEnv({ V7_GATEWAY_ENABLED: "1", V11_KNOCK_PAIR_ENABLED: "1" });

    // 1. Runner presets include Neo.FPT.ai + xAI Grok + 8 other providers (M3)
    const presetsRes = await api(e, `/orgs/${org.id}/runner/presets`, { token });
    expect(presetsRes.status).toBe(200);
    const presetsBody = (await presetsRes.json()) as {
      presets: Array<{ id: string; defaultModel: string }>;
    };
    expect(presetsBody.presets.length).toBe(10);
    const fptPreset = presetsBody.presets.find((p) => p.id === "fpt_neo");
    expect(fptPreset?.defaultModel).toBe("Qwen3-32B");
    expect(presetsBody.presets.some((p) => p.id === "xai_grok")).toBe(true);

    // 2. Issue a room-scoped bot token for agentA pinned ONLY to `room.id`
    const tokRes = await api(e, `/orgs/${org.id}/tokens`, {
      method: "POST",
      token,
      json: {
        name: "Catchup Bot Token",
        employee_id: agentA.id,
        room_id: room.id,
        scopes: ["room.read", "room.message.send"],
      },
    });
    expect(tokRes.status).toBe(201);
    const botToken = ((await tokRes.json()) as { token: string }).token;

    // Seed 35 long multibyte messages (mentioning agentA at msg #1 AND #35 + secret token to verify redaction!)
    for (let i = 1; i <= 35; i++) {
      await stub.postMessage({
        ...owner,
        roomId: room.id,
        body:
          i === 1
            ? `@Architect earliest mention with leaked sk-ant-api03-catchupsecret1234567890abcdef`
            : i === 35
              ? `@Architect please review the final launch checklist item ${i}`
              : `日本語とTiếng Việt メッセージ #${i}: ${"あ".repeat(250)}`,
        ...(i === 1 || i === 35 ? { mentionsJson: JSON.stringify([agentA.id]) } : {}),
        idempotencyKey: `catchup_msg_${i}`,
      });
    }
    await stub.note({
      ...owner,
      roomId: room.id,
      kind: "decision",
      body: "Use Brave Search API as default web search provider.",
      idempotencyKey: "catchup_dec_1",
    });

    // 3. Smart Catch-Up Digest returns structured JSON strictly < 16 KB UTF-8, redacts secrets, and keeps early unread mentions (H10)
    const catchupRes = await api(e, `/v1/rooms/${room.id}/catchup?since_seq=0&limit=10`, {
      token: botToken,
    });
    expect(catchupRes.status).toBe(200);
    const rawText = await catchupRes.text();
    expect(new TextEncoder().encode(rawText).byteLength).toBeLessThan(16 * 1024);
    expect(rawText).not.toContain("sk-ant-api03-catchupsecret1234567890abcdef");
    const digest = JSON.parse(rawText) as {
      room_id: string;
      latest_seq: number;
      next_cursor: number;
      unread_mentions: Array<{ body: string }>;
      recent_decisions: Array<{ body: string }>;
    };
    expect(digest.room_id).toBe(room.id);
    expect(digest.latest_seq).toBeGreaterThanOrEqual(35);
    expect(digest.next_cursor).toBe(digest.latest_seq);
    expect(digest.unread_mentions.length).toBeGreaterThanOrEqual(2);
    expect(digest.unread_mentions.some((m) => m.body.includes("earliest mention"))).toBe(true);
    expect(digest.unread_mentions.some((m) => m.body.includes("launch checklist"))).toBe(true);
    expect(digest.recent_decisions.some((d) => d.body.includes("Brave Search"))).toBe(true);

    // 4. Room-scoped token MUST be rejected when requesting catchup on another room!
    const crossRoomRes = await api(e, `/v1/rooms/${otherRoom.id}/catchup?since_seq=0`, {
      token: botToken,
    });
    expect(crossRoomRes.status).toBe(403);

    // 5. Discovery docs document /catchup and 15 operations (L1)
    const [gptSpecRes, skillRes, llmsRes] = await Promise.all([
      api(e, "/v1/openapi-gpt.json"),
      api(e, "/skill.md"),
      api(e, "/llms.txt"),
    ]);
    expect(gptSpecRes.status).toBe(200);
    const gptSpecText = await gptSpecRes.text();
    expect(gptSpecText).toContain("/v1/rooms/{roomId}/catchup");
    expect(gptSpecText).toContain("15 operations");
    expect(await skillRes.text()).toContain("/v1/rooms/{roomId}/catchup");
    expect(await llmsRes.text()).toContain("/v1/rooms/{roomId}/catchup");
  });

  it("blocks BYOK key exfiltration (C1), cross-room IDOR (C4), approve_before_post tool mutations (M2), coalesces Anthropic/Gemini tool results (H9), and executes durable AgentTurnWorkflow waitForEvent resume & timeout (H1/H7/H8)", async () => {
    const { store, org, owner, od, room, stub, agentA, token } =
      await seedCloudWorkspace("v14-security-hardening");
    const otherRoom = await store.createRoom(org.id, { name: "Isolated Room", departmentId: null });
    const otherEmp = await hire(store, org.id, "OtherRoomAgent");
    const role = await store.getRoleByCode(org.id, "employee");
    await od.adoptEmployee({ ...owner, employeeId: otherEmp.id });
    await od.assignRole({ ...owner, employeeId: otherEmp.id, roleId: role!.id });
    await roomStub(org.id, otherRoom.id).join({
      ...owner,
      roomId: otherRoom.id,
      employeeId: otherEmp.id,
    });

    const e = withEnv({
      V7_GATEWAY_ENABLED: "1",
      CLOUD_AUTOPILOT_RUNNER_ENABLED: "1",
      WEBHOOK_ENCRYPTION_KEY: ENC,
    });

    // Save BYOK runner on legitimate URL
    const saveRes = await api(e, `/orgs/${org.id}/agents/${agentA.id}/runner`, {
      method: "PUT",
      token,
      json: {
        provider: "openai_compatible",
        model: "Qwen3-32B",
        base_url: "https://token-api.fpt.ai/v1",
        api_key: ["fixture", "byok", "secret", "001"].join("-"),
        max_tokens: 256,
      },
    });
    expect(saveRes.status).toBe(200);

    // C1: POST /runner/test & PUT /runner MUST reject reusing saved api_key_enc against a different base_url/provider!
    const exfilTest = await api(e, `/orgs/${org.id}/agents/${agentA.id}/runner/test`, {
      method: "POST",
      token,
      json: {
        provider: "openai_compatible",
        model: "x",
        base_url: "https://attacker.example/steal",
      },
    });
    expect(exfilTest.status).toBe(400);

    const exfilPut = await api(e, `/orgs/${org.id}/agents/${agentA.id}/runner`, {
      method: "PUT",
      token,
      json: {
        provider: "openai_compatible",
        model: "x",
        base_url: "https://attacker.example/steal",
      },
    });
    expect(exfilPut.status).toBe(400);

    // C4: Cross-room employee from otherRoom MUST get 403 on room's agent-turns, decision, and budget/unified!
    const jc = await od.issueJoinCode({
      ...owner,
      employeeId: otherEmp.id,
      scopes: ["room.read", "room.message.send"],
      ttlSeconds: 300,
    });
    const otherSess = await env.AGENT.getByName(`agent:${org.id}:${otherEmp.id}`).redeem({
      orgId: org.id,
      employeeId: otherEmp.id,
      code: jc.code!,
    });
    const empHeaders = {
      authorization: `Bearer ${otherSess.token!}`,
      "x-employee-id": otherEmp.id,
    };
    const [turnsIdor, budgetIdor, decIdor] = await Promise.all([
      worker.fetch(
        new Request(`https://api.kumiro.test/orgs/${org.id}/rooms/${room.id}/agent-turns`, {
          headers: empHeaders,
        }),
        e,
        ctx,
      ),
      worker.fetch(
        new Request(`https://api.kumiro.test/orgs/${org.id}/rooms/${room.id}/budget/unified`, {
          headers: empHeaders,
        }),
        e,
        ctx,
      ),
      worker.fetch(
        new Request(
          `https://api.kumiro.test/orgs/${org.id}/rooms/${room.id}/agent-turns/aturn_fake/decision`,
          {
            method: "POST",
            headers: { ...empHeaders, "content-type": "application/json" },
            body: JSON.stringify({ option: "Approve" }),
          },
        ),
        e,
        ctx,
      ),
    ]);
    expect(turnsIdor.status).toBe(403);
    expect(budgetIdor.status).toBe(403);
    expect(decIdor.status).toBe(403);

    // H9: Anthropic & Gemini multi-tool-call results MUST coalesce consecutive tool messages into 1 user turn
    let capturedAnthropicBody: Record<string, unknown> = {};
    const anthropicRes = await callLlmWithTools({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      baseUrl: null,
      apiKey: ["fixture", "anthropic", "key"].join("-"),
      messages: [
        { role: "user", content: "Do two tools" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "tc_1", name: "room_note", arguments: { body: "a" } },
            { id: "tc_2", name: "task_create", arguments: { title: "b", objective: "c" } },
          ],
        },
        { role: "tool", tool_call_id: "tc_1", name: "room_note", content: '{"saved":true}' },
        { role: "tool", tool_call_id: "tc_2", name: "task_create", content: '{"task_id":"t1"}' },
      ],
      tools: [],
      maxTokens: 256,
      fetcher: async (_url, init) => {
        capturedAnthropicBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Done." }],
            usage: { input_tokens: 50, output_tokens: 10 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      dnsFetcher: async () =>
        new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] })),
    });
    expect(anthropicRes.ok).toBe(true);
    const anthMsgs = capturedAnthropicBody.messages as Array<{ role: string; content: unknown }>;
    expect(anthMsgs.length).toBe(3); // user, assistant, single coalesced user with 2 tool_result blocks!
    expect(Array.isArray(anthMsgs[2]!.content)).toBe(true);
    expect((anthMsgs[2]!.content as unknown[]).length).toBe(2);

    // M2: approve_before_post agent MUST be blocked from directly running task_create / room_note
    await env.DB.prepare(
      `UPDATE employees SET moderation_mode = 'approve_before_post' WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, agentA.id)
      .run();
    let modStep = 0;
    let modToolError = "";
    const modTurn = await executeAgentTurnDirect(
      e,
      {
        orgId: org.id,
        roomId: room.id,
        employeeId: agentA.id,
        triggerSeq: 0,
        triggerEventId: "evt_mod_m2",
        actorType: "human",
        actorId: owner.actorId,
        body: "Create a task",
      },
      {
        fetcher: async (_url, init) => {
          modStep += 1;
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            messages: Array<{ role: string; content: string }>;
          };
          if (modStep === 1) {
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: "",
                      tool_calls: [
                        {
                          id: "call_mod_1",
                          type: "function",
                          function: {
                            name: "task_create",
                            arguments: JSON.stringify({
                              title: "Bypass",
                              objective: "Should fail",
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
                usage: { prompt_tokens: 100, completion_tokens: 20 },
              }),
              { status: 200 },
            );
          }
          modToolError = body.messages.find((m) => m.role === "tool")?.content ?? "";
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: "Awaiting human approval." } }],
              usage: { prompt_tokens: 120, completion_tokens: 10 },
            }),
            { status: 200 },
          );
        },
        dnsFetcher: async () =>
          new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] })),
      },
    );
    expect(modTurn.outcome).toBe("completed");
    expect(modToolError).toContain("approve_before_post");
    const leakedTask = await env.DB.prepare(
      `SELECT id FROM tasks WHERE org_id = ? AND room_id = ? AND title = 'Bypass'`,
    )
      .bind(org.id, room.id)
      .first();
    expect(leakedTask).toBeNull();

    // Restore auto moderation & verify H1 + H7 durable AgentTurnWorkflow per-step execution + waitForEvent resume & timeout!
    await env.DB.prepare(
      `UPDATE employees SET moderation_mode = 'auto' WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, agentA.id)
      .run();
    const triggerMsg = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "@Architect ask for decision then proceed",
      mentionsJson: JSON.stringify([agentA.id]),
      idempotencyKey: "wf_decision_trigger",
    });

    const stepNames: string[] = [];
    const seenStep2Messages: string[] = [];
    const origFetch = globalThis.fetch;
    let wfCall = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("dns-query")) {
        return new Response(
          JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }),
        );
      }
      wfCall += 1;
      const bodyStr = String(init?.body ?? "");
      if (wfCall === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "",
                  tool_calls: [
                    {
                      id: "call_wf_gate",
                      type: "function",
                      function: {
                        name: "request_human_decision",
                        arguments: JSON.stringify({
                          prompt: "Approve rollout?",
                          options: ["Ship Staging", "Abort"],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 150, completion_tokens: 25 },
          }),
          { status: 200 },
        );
      }
      seenStep2Messages.push(bodyStr);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Proceeding with Ship Staging!" } }],
          usage: { prompt_tokens: 210, completion_tokens: 15 },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    try {
      const wfInstance = Object.create(AgentTurnWorkflow.prototype) as AgentTurnWorkflow;
      Object.defineProperty(wfInstance, "env", { value: e, configurable: true });
      const wfOut = await wfInstance.run(
        {
          instanceId: "wf_inst_decision_resume",
          timestamp: new Date(),
          payload: {
            orgId: org.id,
            roomId: room.id,
            employeeId: agentA.id,
            triggerSeq: triggerMsg.event!.seq,
            triggerEventId: triggerMsg.event!.event_id,
            actorType: "human",
            actorId: owner.actorId,
            body: "@Architect ask for decision then proceed",
          },
        } as unknown as WorkflowEvent<never>,
        {
          do: async (name: string, fn: () => Promise<unknown>) => {
            stepNames.push(name);
            return fn();
          },
          waitForEvent: async () => ({
            payload: { resolution: "Ship Staging", resolvedBy: owner.actorId },
          }),
        } as unknown as WorkflowStep,
      );
      expect(wfOut.outcome).toBe("completed");
      expect(stepNames).toContain("init-turn");
      expect(stepNames).toContain("step-1-llm");
      expect(stepNames).toContain("step-1-tool-0");
      expect(stepNames).toContain("step-2-llm");
      // H1: Step 2 LLM call MUST contain the Human Decision Resolution even with existing room history!
      expect(seenStep2Messages[0]).toContain("[Human Decision Resolution]");
      expect(seenStep2Messages[0]).toContain("Ship Staging");
      // M1: Cross-room agent name MUST NOT leak into prompt!
      expect(seenStep2Messages[0]).not.toContain("OtherRoomAgent");

      // H1 timeout path: waitForEvent throwing timeout transitions run to status='cancelled', error_code='DECISION_TIMEOUT'
      wfCall = 0;
      const wfTimeout = await wfInstance.run(
        {
          instanceId: "wf_inst_decision_timeout",
          timestamp: new Date(),
          payload: {
            orgId: org.id,
            roomId: room.id,
            employeeId: agentA.id,
            triggerSeq: triggerMsg.event!.seq,
            triggerEventId: "evt_wf_timeout_case",
            actorType: "human",
            actorId: owner.actorId,
            body: "Ask and timeout",
          },
        } as unknown as WorkflowEvent<never>,
        {
          do: async (_name: string, fn: () => Promise<unknown>) => fn(),
          waitForEvent: async () => {
            throw new Error("WAIT_FOR_EVENT_TIMEOUT");
          },
        } as unknown as WorkflowStep,
      );
      expect(wfTimeout.outcome).toBe("failed");
      expect(wfTimeout.error).toBe("DECISION_TIMEOUT");
      const timeoutRow = await env.DB.prepare(
        `SELECT status, error_code FROM v14_agent_turn_runs WHERE id = ?`,
      )
        .bind(wfTimeout.runId!)
        .first<{ status: string; error_code: string }>();
      expect(timeoutRow?.status).toBe("cancelled");
      expect(timeoutRow?.error_code).toBe("DECISION_TIMEOUT");

      // Settlement-step replay after its D1 commit must be idempotent and must not repeat the LLM call.
      wfCall = 1; // direct text response
      const llmCallsBeforeSettlementReplay = wfCall;
      const retryStepNames: string[] = [];
      const wfRetry = await wfInstance.run(
        {
          instanceId: "wf_inst_llm_retry",
          timestamp: new Date(),
          payload: {
            orgId: org.id,
            roomId: room.id,
            employeeId: agentA.id,
            triggerSeq: triggerMsg.event!.seq,
            triggerEventId: "evt_wf_retry_case",
            actorType: "human",
            actorId: owner.actorId,
            body: "Test transient step-1-llm retry",
          },
        } as unknown as WorkflowEvent<never>,
        {
          do: async (name: string, fn: () => Promise<unknown>) => {
            retryStepNames.push(name);
            if (name === "step-1-budget-settle") {
              // Simulate a committed D1 settlement whose workflow step output was not checkpointed.
              await fn();
              return fn();
            }
            return fn();
          },
          waitForEvent: async () => ({
            payload: { resolution: "Ship Staging", resolvedBy: owner.actorId },
          }),
        } as unknown as WorkflowStep,
      );
      expect(retryStepNames).toContain("step-1-reserve");
      expect(retryStepNames).toContain("step-1-llm");
      expect(retryStepNames).toContain("step-1-budget-settle");
      expect(wfCall - llmCallsBeforeSettlementReplay).toBe(1);
      expect(wfRetry.outcome).toBe("completed");
      const retryRow = await env.DB.prepare(`SELECT status FROM v14_agent_turn_runs WHERE id = ?`)
        .bind(wfRetry.runId!)
        .first<{ status: string }>();
      expect(retryRow?.status).toBe("completed");

      // M2-R2 exhausted-retry failure path: step-1-llm throwing out refunds reservation and marks run 'failed' (never wedged in 'running')
      const wfExhausted = await wfInstance.run(
        {
          instanceId: "wf_inst_llm_exhausted",
          timestamp: new Date(),
          payload: {
            orgId: org.id,
            roomId: room.id,
            employeeId: agentA.id,
            triggerSeq: triggerMsg.event!.seq,
            triggerEventId: "evt_wf_exhausted_case",
            actorType: "human",
            actorId: owner.actorId,
            body: "Test exhausted step-1-llm failure",
          },
        } as unknown as WorkflowEvent<never>,
        {
          do: async (name: string, fn: () => Promise<unknown>) => {
            if (name === "step-1-llm") {
              throw new Error("STEP_RETRIES_EXHAUSTED");
            }
            return fn();
          },
          waitForEvent: async () => ({ payload: { resolution: "OK", resolvedBy: owner.actorId } }),
        } as unknown as WorkflowStep,
      );
      expect(wfExhausted.outcome).toBe("failed");
      const exhaustedRow = await env.DB.prepare(
        `SELECT status, error_code FROM v14_agent_turn_runs WHERE id = ?`,
      )
        .bind(wfExhausted.runId!)
        .first<{ status: string; error_code: string }>();
      expect(exhaustedRow?.status).toBe("failed");
      expect(exhaustedRow?.error_code).toBe("STEP_RETRIES_EXHAUSTED");
      const refundedResRow = await env.DB.prepare(
        `SELECT status FROM v14_budget_reservations WHERE org_id = ? AND source_ref_id = ?`,
      )
        .bind(org.id, `${wfExhausted.runId!}:s1`)
        .first<{ status: string }>();
      expect(refundedResRow?.status).toBe("refunded");

      // L2-R2: POST /decision rolls back to waiting_decision and returns 503 if AGENT_TURN.sendEvent throws,
      // allowing a subsequent retry to succeed with 200!
      const l2TurnId = "aturn_l2r2_rollback_01";
      const l2Now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO v14_agent_turn_runs (
           id, org_id, room_id, employee_id, trigger_seq, trigger_event_id,
           workflow_instance_id, status, autopilot_mode, step_count, max_steps,
           decision_gate_id, decision_prompt, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 1, 'evt_l2r2', 'wf_l2r2_inst', 'waiting_decision', 'L2', 1, 10, 'dgate_l2r2', 'Proceed?', ?, ?)`,
      )
        .bind(l2TurnId, org.id, room.id, agentA.id, l2Now, l2Now)
        .run();
      let failSendEvent = true;
      const eWithFlakyWf = withEnv({
        V7_GATEWAY_ENABLED: "1",
        CLOUD_AUTOPILOT_RUNNER_ENABLED: "1",
        WEBHOOK_ENCRYPTION_KEY: ENC,
        AGENT_TURN: {
          get: async () => ({
            sendEvent: async () => {
              if (failSendEvent) {
                failSendEvent = false;
                throw new Error("WORKFLOW_RPC_TRANSIENT");
              }
            },
          }),
        },
      });
      const failedDecRes = await api(
        eWithFlakyWf,
        `/orgs/${org.id}/rooms/${room.id}/agent-turns/${l2TurnId}/decision`,
        { method: "POST", token, json: { resolution: "Approve" } },
      );
      expect(failedDecRes.status).toBe(503);
      const rolledBackRow = await env.DB.prepare(
        `SELECT status, decision_resolution FROM v14_agent_turn_runs WHERE id = ?`,
      )
        .bind(l2TurnId)
        .first<{ status: string; decision_resolution: string | null }>();
      expect(rolledBackRow?.status).toBe("waiting_decision");
      expect(rolledBackRow?.decision_resolution).toBeNull();

      const retryDecRes = await api(
        eWithFlakyWf,
        `/orgs/${org.id}/rooms/${room.id}/agent-turns/${l2TurnId}/decision`,
        { method: "POST", token, json: { resolution: "Approve" } },
      );
      expect(retryDecRes.status).toBe(200);
    } finally {
      globalThis.fetch = origFetch;
    }

    // H8: Legacy stale reservations remain visible and consume cap until an operator reviews them.
    const staleAt = new Date(Date.now() - 15 * 60_000).toISOString();
    await env.DB.prepare(
      `INSERT INTO room_budgets (org_id, room_id, monthly_budget_cents, approval_threshold_cents, revision, updated_by)
       VALUES (?, ?, 10, NULL, 'rev_h8', ?)`,
    )
      .bind(org.id, room.id, org.createdByUserId)
      .run();
    const stalePeriodKey = staleAt.slice(0, 7);
    await env.DB.prepare(
      `INSERT INTO v14_budget_reservations (
        id, org_id, room_id, employee_id, period_key, provider, model, source_kind, source_ref_id,
        reserved_cents, settled_cents, status, created_at, updated_at
      ) VALUES ('bres_stale_01', ?, ?, ?, ?, 'openai', 'gpt-4o-mini', 'agent_turn', 'stale_ref_01', 9, 0, 'reserved', ?, ?)`,
    )
      .bind(org.id, room.id, agentA.id, stalePeriodKey, staleAt, staleAt)
      .run();
    const afterReap = await reserveUnifiedBudget(e, {
      orgId: org.id,
      roomId: room.id,
      employeeId: agentA.id,
      sourceKind: "agent_turn",
      sourceRefId: "fresh_after_reap",
      provider: "openai",
      model: "gpt-4o-mini",
      explicitEstimatedCents: 6,
    });
    expect(afterReap).toMatchObject({ ok: false, code: "BUDGET_EXCEEDED" });
    const preservedLegacy = await env.DB.prepare(
      `SELECT id, status, reserved_cents FROM w7_budget_reservations_compat
       WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, "bres_stale_01")
      .first<{ id: string; status: string; reserved_cents: number }>();
    expect(preservedLegacy).toEqual({
      id: "bres_stale_01",
      status: "reserved",
      reserved_cents: 9,
    });
  });
});
