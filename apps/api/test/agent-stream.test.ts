import type { Organization } from "@ai-company/domain";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { agentStub, createStudio, hire, organizationStub, roomStub, taskStub } from "./helpers";

interface StreamFrame {
  v?: number;
  type: string;
  seq?: number;
  event_id?: string;
  created_at?: string;
  data: Record<string, unknown>;
}

function ownerOf(org: Organization) {
  return {
    orgId: org.id,
    actorType: "human" as const,
    actorId: org.createdByUserId,
  };
}

async function setupJoinedEmployee(
  studio: Awaited<ReturnType<typeof createStudio>>,
  name: string,
  roleCode: "employee" | "manager" = "employee",
) {
  const emp = await hire(studio.store, studio.org.id, name);
  const role = await studio.store.getRoleByCode(studio.org.id, roleCode);
  if (!role) {
    throw new Error(`Missing role ${roleCode}`);
  }
  await organizationStub(studio.org.id).adoptEmployee({
    ...ownerOf(studio.org),
    employeeId: emp.id,
  });
  const assigned = await organizationStub(studio.org.id).assignRole({
    ...ownerOf(studio.org),
    employeeId: emp.id,
    roleId: role.id,
  });
  if (assigned.decision !== "ALLOW") {
    throw new Error(`Failed to assign role ${roleCode}: ${JSON.stringify(assigned)}`);
  }
  const issued = await organizationStub(studio.org.id).issueJoinCode({
    ...ownerOf(studio.org),
    employeeId: emp.id,
    scopes: ["room.read", "room.message.send", "task.read"],
    ttlSeconds: 600,
  });
  const redeemed = await agentStub(studio.org.id, emp.id).redeem({
    orgId: studio.org.id,
    employeeId: emp.id,
    code: issued.code ?? "",
  });
  if (!redeemed.token || !redeemed.sessionId) {
    throw new Error(
      `Failed to redeem join code: issued=${JSON.stringify(issued)} redeemed=${JSON.stringify(redeemed)}`,
    );
  }
  return { employee: emp, bearer: redeemed.token, sessionId: redeemed.sessionId };
}

async function fetchStream(
  orgId: string,
  employeeId: string,
  options: {
    bearer?: string;
    xEmployeeId?: string;
    resumeFrom?: string | number;
    upgrade?: boolean;
    canonical?: boolean;
  } = {},
): Promise<Response> {
  const params = new URLSearchParams();
  if (options.resumeFrom !== undefined) params.set("resume_from", String(options.resumeFrom));
  if (options.canonical) params.set("wake_events", "1");
  const query = "?" + params.toString();
  const headers: Record<string, string> = {};
  if (options.upgrade !== false) {
    headers.Upgrade = "websocket";
  }
  if (options.bearer) {
    headers.Authorization = `Bearer ${options.bearer}`;
  }
  if (options.xEmployeeId) {
    headers["x-employee-id"] = options.xEmployeeId;
  }
  return exports.default.fetch(
    `https://company.local/orgs/${orgId}/agents/${employeeId}/stream${query}`,
    { headers },
  );
}

async function connectStream(
  orgId: string,
  employeeId: string,
  bearer: string,
  resumeFrom?: number,
  canonical = false,
): Promise<{ socket: WebSocket; frames: StreamFrame[]; closed: Promise<{ code: number }> }> {
  const response = await fetchStream(orgId, employeeId, {
    bearer,
    canonical,
    xEmployeeId: employeeId,
    ...(resumeFrom !== undefined ? { resumeFrom } : {}),
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) {
    throw new Error("Missing WebSocket in 101 response");
  }
  socket.accept();
  const frames: StreamFrame[] = [];
  socket.addEventListener("message", (event) => {
    frames.push(JSON.parse(String(event.data)) as StreamFrame);
  });
  const closed = new Promise<{ code: number }>((resolve) => {
    socket.addEventListener("close", (ev) => {
      resolve({ code: ev.code });
    });
  });
  await vi.waitFor(() => {
    expect(frames.some((f) => f.type === "stream.ready")).toBe(true);
  });
  return { socket, frames, closed };
}

describe("V2.3a agent real-time push stream", () => {
  it("denies unauthorized connections (wrong org, expired session, other employee, mismatch, non-WS)", async () => {
    const studioA = await createStudio("Stream Auth A");
    const studioB = await createStudio("Stream Auth B");
    const workerA = await setupJoinedEmployee(studioA, "Worker A");
    const workerA2 = await setupJoinedEmployee(studioA, "Worker A2");

    // 1. Missing Authorization header -> 401
    const noAuth = await fetchStream(studioA.org.id, workerA.employee.id);
    expect(noAuth.status).toBe(401);
    expect((await noAuth.json()) as { error: { code: string } }).toMatchObject({
      error: { code: "NOT_AUTHENTICATED" },
    });

    // 2. Non-WebSocket request -> 426
    const noUpgrade = await fetchStream(studioA.org.id, workerA.employee.id, {
      bearer: workerA.bearer,
      upgrade: false,
    });
    expect(noUpgrade.status).toBe(426);

    // 3. Wrong org -> 404
    const wrongOrg = await fetchStream(studioB.org.id, workerA.employee.id, {
      bearer: workerA.bearer,
    });
    expect(wrongOrg.status).toBe(404);

    // 4. Other employee's bearer token -> 401
    const otherEmp = await fetchStream(studioA.org.id, workerA.employee.id, {
      bearer: workerA2.bearer,
    });
    expect(otherEmp.status).toBe(401);

    // 5. x-employee-id header mismatch -> 403
    const empMismatch = await fetchStream(studioA.org.id, workerA.employee.id, {
      bearer: workerA.bearer,
      xEmployeeId: workerA2.employee.id,
    });
    expect(empMismatch.status).toBe(403);
    expect((await empMismatch.json()) as { error: { code: string } }).toMatchObject({
      error: { code: "EMPLOYEE_MISMATCH" },
    });

    // 6. Invalid resume_from -> 400
    const badResume = await fetchStream(studioA.org.id, workerA.employee.id, {
      bearer: workerA.bearer,
      resumeFrom: "-5",
    });
    expect(badResume.status).toBe(400);

    // 7. Expired session -> 401
    await agentStub(studioA.org.id, workerA.employee.id).expireSessionForTest(workerA.sessionId);
    const expired = await fetchStream(studioA.org.id, workerA.employee.id, {
      bearer: workerA.bearer,
    });
    expect(expired.status).toBe(401);
  });

  it("pushes canonical wake events plus task, lease, room, and artifact events", async () => {
    const studio = await createStudio("Stream Events");
    const worker = await setupJoinedEmployee(studio, "Worker");
    const manager = await setupJoinedEmployee(studio, "Manager", "manager");

    // Create a room and join both members via RoomDO
    const roomRecord = await studio.store.createRoom(studio.org.id, {
      name: "Stream Room",
      departmentId: null,
    });
    const room = roomStub(studio.org.id, roomRecord.id);
    await room.join({
      ...ownerOf(studio.org),
      roomId: roomRecord.id,
      employeeId: worker.employee.id,
    });
    await room.join({
      ...ownerOf(studio.org),
      roomId: roomRecord.id,
      employeeId: manager.employee.id,
    });

    const conn = await connectStream(studio.org.id, worker.employee.id, worker.bearer);
    const wakes = await connectStream(studio.org.id, worker.employee.id, worker.bearer, 0, true);
    try {
      // 1. room.message pushed when manager posts in joined room
      const posted = await room.postMessage({
        orgId: studio.org.id,
        roomId: roomRecord.id,
        actorType: "employee",
        actorId: manager.employee.id,
        idempotencyKey: "stream_msg_001",
        body: "Hello worker on stream!",
      });
      expect(posted).toMatchObject({ decision: "ALLOW", reason: "ALLOWED" });
      await vi.waitFor(() => {
        expect(conn.frames.some((f) => f.type === "room.message")).toBe(true);
      });
      const roomMsg = conn.frames.find((f) => f.type === "room.message");
      expect(roomMsg?.data).toMatchObject({
        room_id: roomRecord.id,
        body: "Hello worker on stream!",
      });
      await vi.waitFor(() =>
        expect(wakes.frames.some((f) => f.type === "message.created")).toBe(true),
      );
      const canonicalMsg = wakes.frames.find((f) => f.type === "message.created");
      expect(canonicalMsg?.event_id).toBe(roomMsg?.event_id);
      expect(canonicalMsg?.seq).toBe(roomMsg?.seq);
      expect(canonicalMsg?.data).toMatchObject({
        room_id: roomRecord.id,
        body: "Hello worker on stream!",
      });

      const mentioned = await room.postMessage({
        orgId: studio.org.id,
        roomId: roomRecord.id,
        actorType: "employee",
        actorId: manager.employee.id,
        idempotencyKey: "stream_msg_mention_001",
        body: "@Worker please review this",
      });
      expect(mentioned).toMatchObject({ decision: "ALLOW", reason: "ALLOWED" });
      await vi.waitFor(() => {
        expect(wakes.frames.some((f) => f.type === "mention.created")).toBe(true);
      });
      expect(wakes.frames.find((f) => f.type === "mention.created")?.data).toMatchObject({
        room_id: roomRecord.id,
        body: "@Worker please review this",
      });

      // 2. task.assigned + task.updated + task.cancelled
      const created = await taskStub(studio.org.id).execute({
        ...ownerOf(studio.org),
        idempotencyKey: "stream_tsk_create_1",
        command: "create",
        taskId: null,
        assigneeId: null,
        title: "Build stream feature",
        objective: "paths: src/stream.ts",
        roomId: roomRecord.id,
        dependsOn: [],
      });
      const taskId = created.taskId!;
      await taskStub(studio.org.id).execute({
        orgId: studio.org.id,
        actorType: "employee",
        actorId: manager.employee.id,
        idempotencyKey: "stream_tsk_assign_1",
        command: "assign",
        taskId,
        assigneeId: worker.employee.id,
        title: null,
        objective: null,
        roomId: roomRecord.id,
        dependsOn: [],
      });
      await vi.waitFor(() => {
        expect(
          conn.frames.some((f) => f.type === "task.assigned" && f.data.task_id === taskId),
        ).toBe(true);
      });

      await taskStub(studio.org.id).execute({
        orgId: studio.org.id,
        actorType: "employee",
        actorId: manager.employee.id,
        idempotencyKey: "stream_tsk_deliver_1",
        command: "deliver",
        taskId,
        assigneeId: null,
        title: null,
        objective: null,
        roomId: roomRecord.id,
        dependsOn: [],
      });
      await vi.waitFor(() => {
        expect(
          conn.frames.some(
            (f) =>
              f.type === "task.updated" &&
              f.data.task_id === taskId &&
              f.data.state === "DELIVERED",
          ),
        ).toBe(true);
      });

      // 3. lease.expiring (<= 60s remaining)
      const lease = await taskStub(studio.org.id).acquireLease({
        orgId: studio.org.id,
        employeeId: worker.employee.id,
        idempotencyKey: "stream_lease_1",
        taskId,
        repo: "hello-tako/roomAgent",
        paths: ["src/stream.ts"],
        ttlS: 300,
      });
      expect(lease.decision).toBe("ALLOW");
      await taskStub(studio.org.id).expireLeaseSoonForTest(lease.lease!.leaseId, 30_000);
      await vi.waitFor(() => {
        expect(
          conn.frames.some(
            (f) => f.type === "lease.expiring" && f.data.lease_id === lease.lease!.leaseId,
          ),
        ).toBe(true);
      });

      // 4. task.cancelled
      await taskStub(studio.org.id).execute({
        ...ownerOf(studio.org),
        idempotencyKey: "stream_tsk_cancel_1",
        command: "cancel",
        taskId,
        assigneeId: null,
        title: null,
        objective: null,
        roomId: roomRecord.id,
        dependsOn: [],
      });
      await vi.waitFor(() => {
        expect(
          conn.frames.some((f) => f.type === "task.cancelled" && f.data.task_id === taskId),
        ).toBe(true);
      });

      // 5. artifact.status
      await agentStub(studio.org.id, worker.employee.id).pushStreamEvent({
        orgId: studio.org.id,
        employeeId: worker.employee.id,
        type: "artifact.status",
        data: {
          task_id: taskId,
          artifact_id: "art_test_1",
          ci_status: "passed",
          review_state: "merged",
        },
      });
      await vi.waitFor(() => {
        expect(
          conn.frames.some((f) => f.type === "artifact.status" && f.data.review_state === "merged"),
        ).toBe(true);
      });

      expect(wakes.frames.filter((f) => f.data.room_seq !== undefined).map((f) => f.type)).toEqual([
        "message.created",
        "mention.created",
      ]);
      expect(conn.frames.filter((f) => f.data.room_seq !== undefined).map((f) => f.type)).toEqual([
        "room.message",
        "room.message",
      ]);
      const replay = await connectStream(
        studio.org.id,
        worker.employee.id,
        worker.bearer,
        canonicalMsg!.seq,
        true,
      );
      try {
        await vi.waitFor(() =>
          expect(replay.frames.find((f) => f.type === "mention.created")?.event_id).toBe(
            mentioned.event!.event_id,
          ),
        );
        expect(replay.frames.some((f) => f.type === "message.created")).toBe(false);
      } finally {
        replay.socket.close();
      }

      // Verify seq is strictly monotonically increasing on domain events
      const domainSeqs = conn.frames
        .filter((f) => typeof f.seq === "number")
        .map((f) => f.seq as number);
      expect(domainSeqs.length).toBeGreaterThanOrEqual(6);
      for (let i = 1; i < domainSeqs.length; i += 1) {
        expect(domainSeqs[i]!).toBeGreaterThan(domainSeqs[i - 1]!);
      }
    } finally {
      wakes.socket.close();
      conn.socket.close();
    }
  });

  it("a denied socket cannot close another active session on the same employee", async () => {
    const studio = await createStudio("Stream isolation");
    const a = await setupJoinedEmployee(studio, "Recipient");
    const old = await connectStream(studio.org.id, a.employee.id, a.bearer);
    const issued = await organizationStub(studio.org.id).issueJoinCode({
      ...ownerOf(studio.org),
      employeeId: a.employee.id,
      scopes: ["room.read"],
      ttlSeconds: 600,
    });
    const agent = agentStub(studio.org.id, a.employee.id);
    const replacement = await agent.redeem({
      orgId: studio.org.id,
      employeeId: a.employee.id,
      code: issued.code!,
    });
    expect(replacement.decision).toBe("ALLOW");
    const live = await connectStream(studio.org.id, a.employee.id, replacement.token!);
    try {
      expect((await old.closed).code).toBe(4001);
      live.socket.send(JSON.stringify({ type: "ping" }));
      await vi.waitFor(() => expect(live.frames.some((frame) => frame.type === "pong")).toBe(true));
    } finally {
      live.socket.close();
    }
  });

  it("notifies both assignees on reassignment", async () => {
    const studio = await createStudio("Stream reassign");
    const old = await setupJoinedEmployee(studio, "Old");
    const fresh = await setupJoinedEmployee(studio, "New");
    const tasks = taskStub(studio.org.id);
    const oldConn = await connectStream(studio.org.id, old.employee.id, old.bearer);
    const freshConn = await connectStream(studio.org.id, fresh.employee.id, fresh.bearer);
    const fields = {
      ...ownerOf(studio.org),
      roomId: null,
      dependsOn: [],
      title: "Transfer",
      objective: "Transfer ownership",
    };
    try {
      const created = await tasks.execute({
        ...fields,
        command: "create",
        taskId: null,
        assigneeId: null,
        idempotencyKey: "stream_transfer_create",
      });
      expect(created.decision).toBe("ALLOW");
      for (const [key, emp] of [
        ["old", old.employee.id],
        ["new", fresh.employee.id],
      ] as const) {
        expect(
          (
            await tasks.execute({
              ...fields,
              command: "assign",
              taskId: created.taskId!,
              assigneeId: emp,
              idempotencyKey: "stream_transfer_" + key,
            })
          ).decision,
        ).toBe("ALLOW");
      }
      await vi.waitFor(() => {
        expect(
          oldConn.frames.some(
            (f) =>
              f.type === "task.cancelled" &&
              f.data.task_id === created.taskId &&
              f.data.reason === "REASSIGNED",
          ),
        ).toBe(true);
        expect(
          freshConn.frames.some(
            (f) => f.type === "task.assigned" && f.data.task_id === created.taskId,
          ),
        ).toBe(true);
      });
    } finally {
      oldConn.socket.close();
      freshConn.socket.close();
    }
  });

  it("a failed notification does not fail a committed room message", async () => {
    const studio = await createStudio("Async fanout");
    const r = await studio.store.createRoom(studio.org.id, { name: "Async", departmentId: null });
    const room = roomStub(studio.org.id, r.id);
    const command = {
      ...ownerOf(studio.org),
      roomId: r.id,
      idempotencyKey: "async_fanout_failure",
      body: "Test message",
    };
    const outcome = await runInDurableObject(room, async (instance) => {
      const target = instance as unknown as { pushRoomMessageToMembers: () => Promise<void> };
      const spy = vi
        .spyOn(target, "pushRoomMessageToMembers")
        .mockRejectedValue(new Error("fixture delivery unavailable"));
      try {
        const result = await instance.postMessage(command);
        return { decision: result.decision, pushed: spy.mock.calls.length };
      } finally {
        spy.mockRestore();
      }
    });
    expect(outcome).toEqual({ decision: "ALLOW", pushed: 1 });
    const replay = await room.postMessage(command);
    expect(replay).toMatchObject({ decision: "ALLOW", duplicate: true });
  });

  it("replays exact missed events on resume_from and sends resync_required when outside 500-event or 24h window", async () => {
    const studio = await createStudio("Stream Resume");
    const worker = await setupJoinedEmployee(studio, "Worker");
    const agent = agentStub(studio.org.id, worker.employee.id);

    // Push 5 events before connecting
    for (let i = 1; i <= 5; i += 1) {
      await agent.pushStreamEvent({
        orgId: studio.org.id,
        employeeId: worker.employee.id,
        type: "task.updated",
        data: { index: i },
      });
    }

    // Resume from seq 2 -> must replay seq 3, 4, 5
    const resumed = await connectStream(studio.org.id, worker.employee.id, worker.bearer, 2);
    await vi.waitFor(() => {
      expect(resumed.frames.filter((f) => f.type === "task.updated").length).toBe(3);
    });
    const replayedSeqs = resumed.frames.filter((f) => f.type === "task.updated").map((f) => f.seq);
    expect(replayedSeqs).toEqual([3, 4, 5]);
    expect(resumed.frames.some((f) => f.type === "resync_required")).toBe(false);
    resumed.socket.close();

    // Push 505 more events -> total 510, oldest 10 pruned (> 500 retention limit)
    for (let i = 6; i <= 510; i += 1) {
      await agent.pushStreamEvent({
        orgId: studio.org.id,
        employeeId: worker.employee.id,
        type: "task.updated",
        data: { index: i },
      });
    }

    // Resume from seq 3 (now pruned) -> must receive resync_required
    const prunedConn = await connectStream(studio.org.id, worker.employee.id, worker.bearer, 3);
    await vi.waitFor(() => {
      expect(prunedConn.frames.some((f) => f.type === "resync_required")).toBe(true);
    });
    const resyncFrame = prunedConn.frames.find((f) => f.type === "resync_required");
    expect(resyncFrame?.data).toMatchObject({
      resume_from: 3,
      latest_seq: 510,
    });
    prunedConn.socket.close();

    // Age remaining events past 24h -> resuming from 505 must also trigger resync_required
    await agent.ageStreamEventsForTest(25 * 60 * 60 * 1000);
    const agedConn = await connectStream(studio.org.id, worker.employee.id, worker.bearer, 505);
    await vi.waitFor(() => {
      expect(agedConn.frames.some((f) => f.type === "resync_required")).toBe(true);
    });
    agedConn.socket.close();
  });

  it("enforces max 3 concurrent connections per employee (4th evicts oldest with 4009)", async () => {
    const studio = await createStudio("Stream Conn Limit");
    const worker = await setupJoinedEmployee(studio, "Worker");

    const c1 = await connectStream(studio.org.id, worker.employee.id, worker.bearer);
    const c2 = await connectStream(studio.org.id, worker.employee.id, worker.bearer);
    const c3 = await connectStream(studio.org.id, worker.employee.id, worker.bearer);
    const c4 = await connectStream(studio.org.id, worker.employee.id, worker.bearer);

    try {
      const c1Close = await c1.closed;
      expect(c1Close.code).toBe(4009);
      expect(c1.frames.some((f) => f.type === "stream.evicted")).toBe(true);

      // c2, c3, c4 all still receive live events
      await agentStub(studio.org.id, worker.employee.id).pushStreamEvent({
        orgId: studio.org.id,
        employeeId: worker.employee.id,
        type: "task.assigned",
        data: { task_id: "tsk_live_1" },
      });

      await vi.waitFor(() => {
        expect(c2.frames.some((f) => f.type === "task.assigned")).toBe(true);
        expect(c3.frames.some((f) => f.type === "task.assigned")).toBe(true);
        expect(c4.frames.some((f) => f.type === "task.assigned")).toBe(true);
      });
    } finally {
      c2.socket.close();
      c3.socket.close();
      c4.socket.close();
    }
  });

  it("sends heartbeat pings, keeps ponging sockets alive, closes after 2 missed pongs (4002), and survives hibernation", async () => {
    const studio = await createStudio("Stream Heartbeat");
    const worker = await setupJoinedEmployee(studio, "Worker");
    const agent = agentStub(studio.org.id, worker.employee.id);

    const alive = await connectStream(studio.org.id, worker.employee.id, worker.bearer);
    const silent = await connectStream(studio.org.id, worker.employee.id, worker.bearer);

    try {
      // Tick 1: both receive ping; only `alive` responds with pong
      await agent.triggerStreamHeartbeatForTest();
      await vi.waitFor(() => {
        expect(alive.frames.some((f) => f.type === "ping")).toBe(true);
        expect(silent.frames.some((f) => f.type === "ping")).toBe(true);
      });
      alive.socket.send(JSON.stringify({ type: "pong" }));

      // Allow pong to be processed
      await runInDurableObject(agent, () => {});

      // Tick 2: silent has 1 missed pong -> receives 2nd ping; alive pongs again
      await agent.triggerStreamHeartbeatForTest();
      await vi.waitFor(() => {
        expect(alive.frames.filter((f) => f.type === "ping").length).toBeGreaterThanOrEqual(2);
      });
      alive.socket.send(JSON.stringify({ type: "pong" }));
      await runInDurableObject(agent, () => {});

      // Tick 3: silent has 2 missed pongs -> closed with 4002 HEARTBEAT_TIMEOUT
      await agent.triggerStreamHeartbeatForTest();
      const silentClose = await silent.closed;
      expect(silentClose.code).toBe(4002);
      expect(
        silent.frames.some((f) => f.type === "error" && f.data.code === "HEARTBEAT_TIMEOUT"),
      ).toBe(true);

      // Hibernation test: evict DO while `alive` stays connected, then push a new event
      await evictDurableObject(agent, { webSockets: "hibernate" });
      await agent.pushStreamEvent({
        orgId: studio.org.id,
        employeeId: worker.employee.id,
        type: "task.assigned",
        data: { task_id: "tsk_after_hibernation" },
      });
      await vi.waitFor(() => {
        expect(
          alive.frames.some(
            (f) => f.type === "task.assigned" && f.data.task_id === "tsk_after_hibernation",
          ),
        ).toBe(true);
      });
    } finally {
      alive.socket.close();
      try {
        silent.socket.close();
      } catch {
        // already closed
      }
    }
  });
});
