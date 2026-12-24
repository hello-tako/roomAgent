/**
 * V14 Phase 1 Tests: Unified Nervous System Coalescing Outbox, Canonical `wake_events=2`,
 * Progress-Aware Anti-Loop, Autopilot Modes (L1/L2/L3), and 1-Click Breaker Reset (V14-011 & V14-012).
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { agentStub, createStudio, hire, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function api(path: string, options: { method?: string; token?: string; json?: unknown } = {}) {
  return worker.fetch(
    new Request(`https://api.kumiro.test${path}`, {
      method: options.method ?? "GET",
      headers: {
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.json !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: options.json !== undefined ? JSON.stringify(options.json) : undefined,
    }),
    env,
    ctx,
  );
}

async function setupAutopilotRoom(title: string) {
  const { org, store } = await createStudio(title);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const od = organizationStub(org.id);
  const room = await store.createRoom(org.id, { name: `${title} Room`, departmentId: null });
  const stub = roomStub(org.id, room.id);
  const roleId = (await store.getRoleByCode(org.id, "employee"))!.id;

  const coder = await hire(store, org.id, "Coder");
  const reviewer = await hire(store, org.id, "Reviewer");
  for (const emp of [coder, reviewer]) {
    await od.adoptEmployee({ ...owner, employeeId: emp.id });
    await od.assignRole({ ...owner, employeeId: emp.id, roleId });
    await stub.join({ ...owner, roomId: room.id, employeeId: emp.id });
  }
  const token = (await od.issueHumanSession({ ...owner, ttlSeconds: 3600 })).token!;
  return { org, owner, room, stub, coder, reviewer, token, store, od };
}

describe("V14-011 & V14-012: Coalescing Outbox, wake_events=2 & Progress-Aware Anti-Loop", () => {
  it("coalesces 5 burst messages into 1 canonical wake.dispatch v2 frame on AgentDO stream", async () => {
    const { org, owner, room, stub, coder, token, od } = await setupAutopilotRoom("v14-coalesce");

    // Enable V14 autopilot nervous system on the room
    const apRes = await api(`/orgs/${org.id}/rooms/${room.id}/autopilot`, {
      method: "PUT",
      token,
      json: { autopilot_mode: "L2", wakes_per_min_cap: 30 },
    });
    expect(apRes.status).toBe(200);
    const apBody = (await apRes.json()) as { autopilot_mode: string; wakes_per_min_cap: number };
    expect(apBody.autopilot_mode).toBe("L2");
    expect(apBody.wakes_per_min_cap).toBe(30);

    // Connect AgentDO stream with wake_events=2 through the Worker route
    const joinCode = await od.issueJoinCode({
      ...owner,
      employeeId: coder.id,
      scopes: ["room.read", "room.message.send", "task.read"],
      ttlSeconds: 300,
    });
    const ag = agentStub(org.id, coder.id);
    const redeemed = await ag.redeem({
      orgId: org.id,
      employeeId: coder.id,
      code: joinCode.code!,
    });
    expect(redeemed.decision).toBe("ALLOW");

    const wsRes = await worker.fetch(
      new Request(
        `https://api.kumiro.test/orgs/${org.id}/agents/${coder.id}/stream?wake_events=2`,
        {
          headers: {
            upgrade: "websocket",
            authorization: `Bearer ${redeemed.token!}`,
            "x-employee-id": coder.id,
          },
        },
      ),
      env,
      ctx,
    );
    expect(wsRes.status).toBe(101);
    const clientWs = wsRes.webSocket!;
    clientWs.accept();

    const received: Array<Record<string, unknown>> = [];
    clientWs.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") {
        try {
          received.push(JSON.parse(ev.data) as Record<string, unknown>);
        } catch {
          // ignore
        }
      }
    });
    await vi.waitFor(() => {
      expect(received.some((f) => f.type === "stream.ready")).toBe(true);
    });

    // Send 5 rapid burst messages mentioning @Coder
    for (let i = 1; i <= 5; i++) {
      const m = await stub.postMessage({
        ...owner,
        roomId: room.id,
        body: `@Coder burst update #${i}`,
        mentionsJson: JSON.stringify([coder.id]),
        idempotencyKey: `v14_burst_${i}`,
      });
      expect(m.decision).toBe("ALLOW");
    }

    // Flush coalesced outbox now -> all 5 messages must coalesce into 1 wake dispatch!
    const flushed = await stub.flushWakeOutboxNow({
      orgId: org.id,
      roomId: room.id,
      force: true,
    });
    expect(flushed.dispatched).toBe(1);
    expect(flushed.throttled).toBe(0);

    // Allow microtask/WS delivery
    await new Promise((r) => setTimeout(r, 40));
    // Verify ZERO duplicate immediate room.message frames were pushed for queued targets (H5)
    const nonReadyFrames = received.filter((f) => f.type !== "stream.ready");
    expect(nonReadyFrames.length).toBe(1);
    const v2Frames = nonReadyFrames.filter((f) => f.v === 2 && f.type === "wake.dispatch");
    expect(v2Frames.length).toBe(1);
    expect(v2Frames[0]!.lane).toBe("P0");
    expect(v2Frames[0]!.coalesced_count).toBe(5);
    const data = v2Frames[0]!.data as Record<string, unknown>;
    expect(String(data.body ?? "")).toContain("burst update #1");
    expect(String(data.body ?? "")).toContain("burst update #5");

    // Paused room MUST preserve outbox rows instead of silently dropping them (H5)
    const paused = await stub.applyControl({ ...owner, roomId: room.id, action: "pause" });
    expect(paused.decision).toBe("ALLOW");
    await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "@Coder queued while paused",
      mentionsJson: JSON.stringify([coder.id]),
      idempotencyKey: "v14_paused_1",
    });
    const whilePaused = await stub.flushWakeOutboxNow({
      orgId: org.id,
      roomId: room.id,
      force: true,
    });
    expect(whilePaused.dispatched).toBe(0);
    // The already-streamed queue retry and the new paused message remain separate durable batches.
    expect(whilePaused.throttled).toBe(2);

    const resumed = await stub.applyControl({ ...owner, roomId: room.id, action: "resume" });
    expect(resumed.decision).toBe("ALLOW");
    const afterResume = await stub.flushWakeOutboxNow({
      orgId: org.id,
      roomId: room.id,
      force: true,
    });
    expect(afterResume.dispatched).toBe(1);
    await new Promise((r) => setTimeout(r, 40));
    const resumedWakeFrames = received.filter((f) => f.v === 2 && f.type === "wake.dispatch");
    expect(resumedWakeFrames).toHaveLength(2);
    expect(resumedWakeFrames[1]!.coalesced_count).toBe(1);
    expect(String((resumedWakeFrames[1]!.data as Record<string, unknown>).body ?? "")).toContain(
      "queued while paused",
    );

    // Invalid autopilot/turn payloads MUST return 400 INVALID_INPUT (M7)
    expect(
      (
        await api(`/orgs/${org.id}/rooms/${room.id}/autopilot`, {
          method: "PUT",
          token,
          json: {},
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api(`/orgs/${org.id}/rooms/${room.id}/autopilot`, {
          method: "PUT",
          token,
          json: { autopilot_mode: "L9" },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api(`/orgs/${org.id}/rooms/${room.id}/ops/turns`, {
          method: "PUT",
          token,
          json: { autopilot_mode: "L9", turn_cap: 10 },
        })
      ).status,
    ).toBe(400);

    clientWs.close();
  });

  it("retains sent and dead wake outbox rows when later batches are appended", async () => {
    const { org, owner, room, stub, coder, token } = await setupAutopilotRoom("v14-outbox-history");
    const autopilot = await api(`/orgs/${org.id}/rooms/${room.id}/autopilot`, {
      method: "PUT",
      token,
      json: { autopilot_mode: "L2" },
    });
    expect(autopilot.status).toBe(200);
    const postWake = (key: string, body: string) =>
      stub.postMessage({
        ...owner,
        roomId: room.id,
        body,
        mentionsJson: JSON.stringify([coder.id]),
        idempotencyKey: key,
      });
    const readRows = () =>
      runInDurableObject(stub, (_, state) =>
        state.storage.sql
          .exec<{ id: string; delivery_status: string }>(
            `SELECT id, delivery_status FROM room_wake_outbox
             WHERE org_id = ? AND room_id = ? AND target_employee_id = ? AND lane = 'P0'`,
            org.id,
            room.id,
            coder.id,
          )
          .toArray(),
      );

    expect((await postWake("v14_outbox_first", "@Coder first batch")).decision).toBe("ALLOW");
    const initialRows = await readRows();
    expect(initialRows).toHaveLength(1);
    const sentId = initialRows[0]!.id;
    await runInDurableObject(stub, (_, state) =>
      state.storage.sql.exec(
        `UPDATE room_wake_outbox
         SET delivery_status = 'sent', stream_accepted = 1, queue_accepted = 1
         WHERE id = ?`,
        sentId,
      ),
    );

    expect((await postWake("v14_outbox_second", "@Coder second batch")).decision).toBe("ALLOW");
    let rows = await readRows();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === sentId)?.delivery_status).toBe("sent");
    const deadId = rows.find((row) => row.id !== sentId)!.id;
    await runInDurableObject(stub, (_, state) =>
      state.storage.sql.exec(
        `UPDATE room_wake_outbox SET delivery_status = 'dead', attempts = 10 WHERE id = ?`,
        deadId,
      ),
    );

    expect((await postWake("v14_outbox_third", "@Coder third batch")).decision).toBe("ALLOW");
    rows = await readRows();
    expect(rows).toHaveLength(3);
    expect(rows.find((row) => row.id === sentId)?.delivery_status).toBe("sent");
    expect(rows.find((row) => row.id === deadId)?.delivery_status).toBe("dead");
    expect(
      rows.some(
        (row) => row.id !== sentId && row.id !== deadId && row.delivery_status === "pending",
      ),
    ).toBe(true);
  });

  it("allows 10+ productive coder->reviewer->fix->pass mission hops without TURN_CAP while tripping IDLE_CHAT_LOOP at turn 4 and REVIEW_DEADLOCK at 4 identical rejects", async () => {
    const { org, room, stub, coder, reviewer, token } = await setupAutopilotRoom("v14-antiloop");

    // Set L2 Guided autopilot (idleChatCap = 4, missionHopCap = 24)
    const setRes = await api(`/orgs/${org.id}/rooms/${room.id}/autopilot`, {
      method: "PUT",
      token,
      json: { autopilot_mode: "L2" },
    });
    expect(setRes.status).toBe(200);

    let msgIdx = 0;
    const agentSay = (fromId: string, toId: string, body: string) =>
      stub.postMessage({
        orgId: org.id,
        roomId: room.id,
        actorType: "employee",
        actorId: fromId,
        body,
        mentionsJson: JSON.stringify([toId]),
        idempotencyKey: `v14_hop_${++msgIdx}`,
      });

    // 1. 10 consecutive productive hops backed by REAL verified state mutations (recordMissionProgress) -> ZERO trips!
    for (let hop = 1; hop <= 10; hop++) {
      const from = hop % 2 === 1 ? coder.id : reviewer.id;
      const to = hop % 2 === 1 ? reviewer.id : coder.id;
      const res = await agentSay(
        from,
        to,
        hop % 2 === 1 ? `@Reviewer completed task step #${hop}` : `@Coder approved review #${hop}`,
      );
      expect(res.decision).toBe("ALLOW");
      expect(res.event?.data.agent_turn_paused).not.toBe(true);
      const prog = await stub.recordMissionProgress({
        orgId: org.id,
        roomId: room.id,
        employeeId: from,
        taskId: `task_hop_${hop}`,
        kind: hop % 2 === 1 ? "task_progress" : "review_approved",
      });
      expect(prog.ok).toBe(true);
    }
    const afterWork = (await (
      await api(`/orgs/${org.id}/rooms/${room.id}/autopilot`, { token })
    ).json()) as {
      productive_mission_hops: number;
      idle_chatter_turns: number;
      reason: string | null;
    };
    expect(afterWork.productive_mission_hops).toBe(10);
    expect(afterWork.idle_chatter_turns).toBe(0);
    expect(afterWork.reason).toBeNull();

    // 2. Free-text regex spoofing ("commit deadbeef tsk_12345678 review approved") MUST NOT bypass IDLE_CHAT_LOOP (H6)!
    for (let t = 1; t <= 4; t++) {
      const from = t % 2 === 1 ? coder.id : reviewer.id;
      const to = t % 2 === 1 ? reviewer.id : coder.id;
      const res = await agentSay(
        from,
        to,
        `Still chatting commit deadbeef${t} tsk_fake123456 review approved #${t}`,
      );
      expect(res.decision).toBe("ALLOW");
    }
    const blocked = await agentSay(coder.id, reviewer.id, "Great talking again");
    expect(blocked.decision).toBe("DENY");
    expect(blocked.reason).toBe("IDLE_CHAT_LOOP");

    const trippedStatus = (await (
      await api(`/orgs/${org.id}/rooms/${room.id}/autopilot`, { token })
    ).json()) as { reason: string; idle_chatter_turns: number };
    expect(trippedStatus.reason).toBe("IDLE_CHAT_LOOP");
    expect(trippedStatus.idle_chatter_turns).toBe(4);

    // 3. 1-click breaker reset clears IDLE_CHAT_LOOP and emits room.breaker.reset
    const resetRes = await api(`/orgs/${org.id}/rooms/${room.id}/circuit-breaker/reset`, {
      method: "POST",
      token,
      json: {},
    });
    expect(resetRes.status).toBe(200);
    const resetStatus = (await resetRes.json()) as {
      reason: string | null;
      idle_chatter_turns: number;
    };
    expect(resetStatus.reason).toBeNull();
    expect(resetStatus.idle_chatter_turns).toBe(0);

    // 4. REVIEW_DEADLOCK trips after 4 identical rejections on the same (taskId, artifactHash)
    for (let r = 1; r <= 4; r++) {
      const progress = await stub.recordMissionProgress({
        orgId: org.id,
        roomId: room.id,
        kind: "review_rejected",
        taskId: "task_deadlock_01",
        artifactHash: "deadbeef1234",
        employeeId: reviewer.id,
      });
      expect(progress.ok).toBe(true);
    }
    const deadlockBlocked = await agentSay(coder.id, reviewer.id, "Trying again without changes");
    expect(deadlockBlocked.decision).toBe("DENY");
    expect(deadlockBlocked.reason).toBe("REVIEW_DEADLOCK");

    // 5. Validation hardening (M7): PUT /autopilot and PUT /ops/turns reject invalid enum / empty payloads with 400
    const badMode = await api(`/orgs/${org.id}/rooms/${room.id}/autopilot`, {
      method: "PUT",
      token,
      json: { autopilot_mode: "L99" },
    });
    expect(badMode.status).toBe(400);
    const emptyBody = await api(`/orgs/${org.id}/rooms/${room.id}/ops/turns`, {
      method: "PUT",
      token,
      json: {},
    });
    expect(emptyBody.status).toBe(400);
    const badCap = await api(`/orgs/${org.id}/rooms/${room.id}/ops/turns`, {
      method: "PUT",
      token,
      json: { max_agent_turns: 9999 },
    });
    expect(badCap.status).toBe(400);
  });
});
