import { sha256Hex } from "@ai-company/domain";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  artifactStub,
  createStudio,
  hire,
  openBrowserSession,
  organizationStub,
  roomStub,
  taskStub,
} from "./helpers";

interface RpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
  };
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

async function mcpCall(
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string>,
  id = 1,
): Promise<{ status: number; json: RpcResponse }> {
  const response = await SELF.fetch("https://example.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const json = (await response.json()) as RpcResponse;
  return { status: response.status, json };
}

function authHeaders(token: string, employeeId: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    "x-employee-id": employeeId,
  };
}

async function assignRoleAndJoin(
  store: Awaited<ReturnType<typeof createStudio>>["store"],
  org: Awaited<ReturnType<typeof createStudio>>["org"],
  employeeId: string,
  roleCode: "employee" | "qa" | "manager",
  roomId: string,
) {
  const role = await store.getRoleByCode(org.id, roleCode);
  if (!role) throw new Error(`Missing role ${roleCode}`);
  const assigned = await organizationStub(org.id).assignRole({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    employeeId,
    roleId: role.id,
  });
  if (assigned.decision !== "ALLOW") throw new Error(assigned.reason);
  const joined = await roomStub(org.id, roomId).join({
    orgId: org.id,
    roomId,
    actorType: "human",
    actorId: org.createdByUserId,
    employeeId,
  });
  if (joined.decision !== "ALLOW") throw new Error(joined.reason);
}

const MCP_SCOPES = [
  "room.read",
  "room.message.send",
  "task.read",
  "task.create",
  "task.assign",
  "task.accept",
  "artifact.read",
  "artifact.create",
  "artifact.review",
  "artifact.modify",
  "task.cancel",
] as const;

async function openRoleSession(
  org: Awaited<ReturnType<typeof createStudio>>["org"],
  employeeId: string,
  explicitScopes?: string[],
): Promise<{ token: string; sessionId: string }> {
  if (explicitScopes) {
    return openBrowserSession(org, employeeId, explicitScopes);
  }
  const described = await organizationStub(org.id).describeActor({
    orgId: org.id,
    actorType: "employee",
    actorId: employeeId,
  });
  if (described.decision !== "ALLOW") {
    throw new Error(described.reason);
  }
  const allowed = new Set(described.permissions);
  const scopes = MCP_SCOPES.filter((perm) => allowed.has(perm)).slice(0, 8);
  return openBrowserSession(org, employeeId, scopes);
}

async function directUploadAndCommit(
  uploadUrl: string,
  commitUrl: string,
  payloadText: string,
  mediaType: string,
  headers: Record<string, string>,
): Promise<void> {
  const putRes = await SELF.fetch(uploadUrl, {
    method: "PUT",
    headers: { "content-type": mediaType, ...headers },
    body: payloadText,
  });
  expect(putRes.ok).toBe(true);
  const commitRes = await SELF.fetch(commitUrl, {
    method: "POST",
    headers,
  });
  expect(commitRes.ok).toBe(true);
}

describe("MCP Gateway v1 — M2 tasks, context, artifacts, and reviews", () => {
  it("resolves @display_name mentions server-side, filters room_wait only_relevant, and enforces attachment ACLs", async () => {
    const { store, org } = await createStudio("MCP M2 Mentions");
    const roomA = await store.createRoom(org.id, { name: "engineering", departmentId: null });
    const roomB = await store.createRoom(org.id, { name: "secret-room", departmentId: null });

    const alice = await hire(store, org.id, "Alice Dev");
    const bob = await hire(store, org.id, "Bob Eng");
    await assignRoleAndJoin(store, org, alice.id, "employee", roomA.id);
    await assignRoleAndJoin(store, org, bob.id, "employee", roomA.id);
    await assignRoleAndJoin(store, org, bob.id, "employee", roomB.id);

    const aliceSession = await openRoleSession(org, alice.id);
    const bobSession = await openRoleSession(org, bob.id);
    const aliceHeaders = authHeaders(aliceSession.token, alice.id);
    const bobHeaders = authHeaders(bobSession.token, bob.id);

    // Create a task assigned to Alice in roomA
    const assignedTask = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "m2_task_for_alice_1",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Fix parser",
      objective: "Handle edge case",
      roomId: roomA.id,
      dependsOn: [],
    });
    expect(assignedTask.decision).toBe("ALLOW");
    const taskId = assignedTask.taskId!;
    const asg = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "m2_task_assign_alice",
      command: "assign",
      taskId,
      assigneeId: alice.id,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    expect(asg.decision).toBe("ALLOW");

    // 1. Bob posts an unrelated message -> should NOT pass Alice's only_relevant filter
    const unrelated = await mcpCall(
      "room_say",
      {
        room_id: roomA.id,
        text: "Just chatting about lunch with @nobody",
        idempotency_key: "m2_unrelated_0001",
      },
      bobHeaders,
    );
    expect(unrelated.json.result?.isError).toBeUndefined();
    expect(unrelated.json.result?.structuredContent?.mentions).toEqual([]);
    const unrelatedSeq = unrelated.json.result?.structuredContent?.seq as number;

    // 2. Bob mentions @Alice Dev in text + @all in explicit mentions
    const mentioned = await mcpCall(
      "room_say",
      {
        room_id: roomA.id,
        text: "Hey @Alice Dev please check this",
        mentions: ["@all"],
        idempotency_key: "m2_mention_alice_1",
      },
      bobHeaders,
    );
    expect(mentioned.json.result?.isError).toBeUndefined();
    const resolvedMentions = mentioned.json.result?.structuredContent?.mentions as string[];
    expect(resolvedMentions).toContain("@all");
    expect(resolvedMentions).toContain(alice.id);
    const mentionedSeq = mentioned.json.result?.structuredContent?.seq as number;

    // 3. Bob posts a message referencing Alice's assigned task_id (without @mention)
    const taskMsg = await mcpCall(
      "room_say",
      {
        room_id: roomA.id,
        text: "Added notes on the parser issue",
        task_id: taskId,
        idempotency_key: "m2_task_ref_msg_01",
      },
      bobHeaders,
    );
    expect(taskMsg.json.result?.isError).toBeUndefined();
    const taskMsgSeq = taskMsg.json.result?.structuredContent?.seq as number;

    // 4. Alice calls room_wait(only_relevant: true) from seq 0 -> gets mentioned & taskMsg, NOT unrelated
    const waited = await mcpCall(
      "room_wait",
      {
        room_id: roomA.id,
        since_seq: 0,
        timeout_ms: 1500,
        only_relevant: true,
      },
      aliceHeaders,
    );
    const relevantEvents = waited.json.result?.structuredContent?.events as Array<{
      seq: number;
      data: Record<string, unknown>;
    }>;
    const relevantSeqs = relevantEvents.map((e) => e.seq);
    expect(relevantSeqs).toContain(mentionedSeq);
    expect(relevantSeqs).toContain(taskMsgSeq);
    expect(relevantSeqs).not.toContain(unrelatedSeq);

    // Verify mentions returned parsed, no _json leaked
    const mentionEv = relevantEvents.find((e) => e.seq === mentionedSeq)!;
    expect(mentionEv.data.mentions).toEqual(["@all", alice.id]);
    expect(mentionEv.data.mentions_json).toBeUndefined();

    // 5. Bob uploads an artifact in roomB (Alice is NOT a member of roomB)
    const secretPayload = "top secret room B spec";
    const secretSha = await sha256Hex(secretPayload);
    const secretTask = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "m2_secret_task_001",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Secret task",
      objective: "Room B only",
      roomId: roomB.id,
      dependsOn: [],
    });
    const secretUpload = await mcpCall(
      "artifact_upload",
      {
        task_id: secretTask.taskId!,
        filename: "secret.txt",
        media_type: "text/plain",
        size: new TextEncoder().encode(secretPayload).byteLength,
        sha256: secretSha,
        idempotency_key: "m2_secret_upload_1",
      },
      bobHeaders,
    );
    const secretArt = secretUpload.json.result?.structuredContent as {
      artifact_id: string;
      version: number;
      upload_url: string;
      commit_url: string;
    };
    await directUploadAndCommit(
      secretArt.upload_url,
      secretArt.commit_url,
      secretPayload,
      "text/plain",
      bobHeaders,
    );

    // Alice tries to attach roomB's artifact in roomA -> FORBIDDEN
    const forbiddenAttach = await mcpCall(
      "room_say",
      {
        room_id: roomA.id,
        text: "Trying to attach unreadable file",
        attachments: [{ artifact_id: secretArt.artifact_id, version: secretArt.version }],
        idempotency_key: "m2_forbid_attach_1",
      },
      aliceHeaders,
    );
    expect(forbiddenAttach.json.result?.isError).toBe(true);
    expect(forbiddenAttach.json.result?.structuredContent?.code).toBe("FORBIDDEN");

    // Readable artifact in roomA succeeds and is returned parsed without attachments_json
    const okPayload = "readable room A diff";
    const okSha = await sha256Hex(okPayload);
    const okUpload = await mcpCall(
      "artifact_upload",
      {
        task_id: taskId,
        filename: "patch.txt",
        media_type: "text/plain",
        size: new TextEncoder().encode(okPayload).byteLength,
        sha256: okSha,
        idempotency_key: "m2_ok_upload_0001",
      },
      aliceHeaders,
    );
    const okArt = okUpload.json.result?.structuredContent as {
      artifact_id: string;
      version: number;
      upload_url: string;
      commit_url: string;
    };
    await directUploadAndCommit(
      okArt.upload_url,
      okArt.commit_url,
      okPayload,
      "text/plain",
      aliceHeaders,
    );

    const okAttach = await mcpCall(
      "room_say",
      {
        room_id: roomA.id,
        text: "Patch attached",
        attachments: [{ artifact_id: okArt.artifact_id, version: okArt.version }],
        idempotency_key: "m2_ok_attach_0001",
      },
      aliceHeaders,
    );
    expect(okAttach.json.result?.isError).toBeUndefined();

    const history = await mcpCall("room_history", { room_id: roomA.id, limit: 10 }, aliceHeaders);
    const histEvents = history.json.result?.structuredContent?.events as Array<{
      event_id: string;
      data: Record<string, unknown>;
    }>;
    const attEv = histEvents.find(
      (e) => e.event_id === okAttach.json.result?.structuredContent?.event_id,
    )!;
    expect(attEv.data.attachments_json).toBeUndefined();
    expect(attEv.data.attachments).toEqual([
      {
        artifact_id: okArt.artifact_id,
        version: okArt.version,
        filename: "patch.txt",
        media_type: "text/plain",
        size: new TextEncoder().encode(okPayload).byteLength,
      },
    ]);
  });

  it("enforces task_claim dependency guard, illegal transitions, handoff #9 HANDOFF_CAP, and human-only approve", async () => {
    const { store, org } = await createStudio("MCP M2 Tasks");
    const room = await store.createRoom(org.id, { name: "tasks", departmentId: null });

    const manager = await hire(store, org.id, "Mgr One");
    const devA = await hire(store, org.id, "Dev A");
    const devB = await hire(store, org.id, "Dev B");
    await assignRoleAndJoin(store, org, manager.id, "manager", room.id);
    await assignRoleAndJoin(store, org, devA.id, "employee", room.id);
    await assignRoleAndJoin(store, org, devB.id, "employee", room.id);

    const mgrSession = await openRoleSession(org, manager.id);
    const devASession = await openRoleSession(org, devA.id);
    const mgrHeaders = authHeaders(mgrSession.token, manager.id);
    const devAHeaders = authHeaders(devASession.token, devA.id);

    // Manager creates dep task and child task via task_create
    const t1Res = await mcpCall(
      "task_create",
      {
        room_id: room.id,
        title: "Base migration",
        objective: "Prepare schema",
        idempotency_key: "m2_create_task_01",
      },
      mgrHeaders,
    );
    expect(t1Res.json.result?.isError).toBeUndefined();
    const task1Id = t1Res.json.result?.structuredContent?.task_id as string;

    const t2Res = await mcpCall(
      "task_create",
      {
        room_id: room.id,
        title: "Follow-up endpoint",
        objective: "Depends on migration",
        depends_on: [task1Id],
        assignee_id: devB.id,
        idempotency_key: "m2_create_task_02",
      },
      mgrHeaders,
    );
    expect(t2Res.json.result?.isError).toBeUndefined();
    expect(t2Res.json.result?.structuredContent).toMatchObject({
      state: "BLOCKED",
      assignee_id: devB.id,
    });
    const task2Id = t2Res.json.result?.structuredContent?.task_id as string;

    // Claiming task2 with unfinished dependency -> TASK_STATE
    const badClaim = await mcpCall(
      "task_claim",
      { task_id: task2Id, idempotency_key: "m2_bad_claim_001" },
      devAHeaders,
    );
    expect(badClaim.json.result?.isError).toBe(true);
    expect(badClaim.json.result?.structuredContent?.code).toBe("TASK_STATE");

    // Claiming task1 succeeds -> DELIVERED
    const goodClaim = await mcpCall(
      "task_claim",
      { task_id: task1Id, idempotency_key: "m2_good_claim_01" },
      devAHeaders,
    );
    expect(goodClaim.json.result?.isError).toBeUndefined();
    expect(goodClaim.json.result?.structuredContent?.state).toBe("DELIVERED");

    // task_list(assignee: "me") returns task1 for devA
    const myList = await mcpCall("task_list", { room_id: room.id, assignee: "me" }, devAHeaders);
    const myTasks = myList.json.result?.structuredContent?.tasks as Array<{ task_id: string }>;
    expect(myTasks.map((t) => t.task_id)).toEqual([task1Id]);

    // Illegal transition: submit directly from DELIVERED -> TASK_STATE
    const illegal = await mcpCall(
      "task_update",
      { task_id: task1Id, transition: "submit", idempotency_key: "m2_illegal_sub_1" },
      devAHeaders,
    );
    expect(illegal.json.result?.isError).toBe(true);
    expect(illegal.json.result?.structuredContent?.code).toBe("TASK_STATE");

    // workflow.approve / TaskDO approve is unreachable by agents (not in MCP schema, and DO denies)
    const approveAttempt = await mcpCall(
      "task_update",
      { task_id: task1Id, transition: "approve", idempotency_key: "m2_no_agent_appr" },
      mgrHeaders,
    );
    expect(approveAttempt.json.result?.isError).toBe(true);

    const directApprove = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "employee",
      actorId: manager.id,
      idempotencyKey: "m2_direct_appr_01",
      command: "approve",
      taskId: task1Id,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    expect(directApprove.decision).toBe("DENY");

    // Handoff loop guard: 8 handoffs succeed, 9th returns HANDOFF_CAP
    const t3Res = await mcpCall(
      "task_create",
      {
        room_id: room.id,
        title: "Handoff stress",
        objective: "Test max handoffs",
        assignee_id: devA.id,
        idempotency_key: "m2_create_task_03",
      },
      mgrHeaders,
    );
    const task3Id = t3Res.json.result?.structuredContent?.task_id as string;

    for (let i = 1; i <= 8; i += 1) {
      const target = i % 2 === 1 ? devB.id : devA.id;
      const ho = await mcpCall(
        "task_handoff",
        {
          task_id: task3Id,
          to_employee_id: target,
          reason: `handoff step ${i}`,
          idempotency_key: `m2_handoff_step_${String(i).padStart(2, "0")}`,
        },
        mgrHeaders,
      );
      expect(ho.json.result?.isError).toBeUndefined();
      expect(ho.json.result?.structuredContent?.handoff_count).toBe(i);
    }

    const ninth = await mcpCall(
      "task_handoff",
      {
        task_id: task3Id,
        to_employee_id: devB.id,
        reason: "handoff step 9 should trip cap",
        idempotency_key: "m2_handoff_step_09",
      },
      mgrHeaders,
    );
    expect(ninth.json.result?.isError).toBe(true);
    expect(ninth.json.result?.structuredContent?.code).toBe("HANDOFF_CAP");
  });

  it("blocks author self-review with SELF_APPROVAL and rejects github_pr in M2", async () => {
    const { store, org } = await createStudio("MCP M2 Self Review");
    const room = await store.createRoom(org.id, { name: "review-room", departmentId: null });
    const author = await hire(store, org.id, "Dual Role Bot");

    // Give author both employee (artifact.create) and qa (artifact.review) roles
    await assignRoleAndJoin(store, org, author.id, "employee", room.id);
    const qaRole = await store.getRoleByCode(org.id, "qa");
    if (!qaRole) throw new Error("Missing qa role");
    const addQa = await organizationStub(org.id).assignRole({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: author.id,
      roleId: qaRole.id,
    });
    expect(addQa.decision).toBe("ALLOW");

    const session = await openRoleSession(org, author.id);
    const headers = authHeaders(session.token, author.id);

    const created = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "m2_self_rev_task_1",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Self review test",
      objective: "Ensure author cannot review own work",
      roomId: room.id,
      dependsOn: [],
    });
    const taskId = created.taskId!;

    const body = "draft content for self review test";
    const sha = await sha256Hex(body);
    const up = await mcpCall(
      "artifact_upload",
      {
        task_id: taskId,
        filename: "draft.md",
        media_type: "text/markdown",
        size: new TextEncoder().encode(body).byteLength,
        sha256: sha,
        idempotency_key: "m2_self_rev_up_01",
      },
      headers,
    );
    const art = up.json.result?.structuredContent as {
      artifact_id: string;
      version: number;
      upload_url: string;
      commit_url: string;
    };
    await directUploadAndCommit(art.upload_url, art.commit_url, body, "text/markdown", headers);

    const selfRev = await mcpCall(
      "review_submit",
      {
        artifact_id: art.artifact_id,
        version: art.version,
        verdict: "approve",
        notes: "LGTM to myself",
        idempotency_key: "m2_self_rev_sub_1",
      },
      headers,
    );
    expect(selfRev.json.result?.isError).toBe(true);
    expect(selfRev.json.result?.structuredContent?.code).toBe("SELF_APPROVAL");

    const prSubmit = await mcpCall(
      "artifact_submit",
      {
        task_id: taskId,
        kind: "github_pr",
        pr_url: "https://github.com/example/repo/pull/1",
        summary: "PR deferred to M3",
        idempotency_key: "m2_pr_defer_0001",
      },
      headers,
    );
    expect(prSubmit.json.result?.isError).toBe(true);
    expect(prSubmit.json.result?.structuredContent?.code).toBe("GITHUB_NOT_CONFIGURED");
  });

  it("bounds room_context to <= 16 KiB deterministically and exposes only caller-visible data", async () => {
    const orgA = await createStudio("MCP M2 Context A");
    const orgB = await createStudio("MCP M2 Context B");

    const roomA = await orgA.store.createRoom(orgA.org.id, {
      name: "context-room",
      departmentId: null,
    });
    const roomB = await orgB.store.createRoom(orgB.org.id, {
      name: "other-org-room",
      departmentId: null,
    });

    const empA = await hire(orgA.store, orgA.org.id, "Context Agent A");
    const empOther = await hire(orgA.store, orgA.org.id, "Context Agent Other");
    await assignRoleAndJoin(orgA.store, orgA.org, empA.id, "employee", roomA.id);
    await assignRoleAndJoin(orgA.store, orgA.org, empOther.id, "employee", roomA.id);

    const sessionA = await openRoleSession(orgA.org, empA.id);
    const headersA = authHeaders(sessionA.token, empA.id);

    // Create 1 task for empA and 1 task for empOther in roomA
    const myTask = await taskStub(orgA.org.id).execute({
      orgId: orgA.org.id,
      actorType: "human",
      actorId: orgA.org.createdByUserId,
      idempotencyKey: "m2_ctx_my_task_01",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "My visible task",
      objective: "Visible to empA",
      roomId: roomA.id,
      dependsOn: [],
    });
    await taskStub(orgA.org.id).execute({
      orgId: orgA.org.id,
      actorType: "human",
      actorId: orgA.org.createdByUserId,
      idempotencyKey: "m2_ctx_my_task_asg",
      command: "assign",
      taskId: myTask.taskId!,
      assigneeId: empA.id,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });

    const otherTask = await taskStub(orgA.org.id).execute({
      orgId: orgA.org.id,
      actorType: "human",
      actorId: orgA.org.createdByUserId,
      idempotencyKey: "m2_ctx_other_task1",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Other agent private task",
      objective: "Assigned to empOther",
      roomId: roomA.id,
      dependsOn: [],
    });
    await taskStub(orgA.org.id).execute({
      orgId: orgA.org.id,
      actorType: "human",
      actorId: orgA.org.createdByUserId,
      idempotencyKey: "m2_ctx_other_asg1",
      command: "assign",
      taskId: otherTask.taskId!,
      assigneeId: empOther.id,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });

    // Flood roomA with 40 large @all messages (> 16 KiB total if unbounded)
    const stub = roomStub(orgA.org.id, roomA.id);
    for (let i = 0; i < 40; i += 1) {
      const res = await stub.postMessage({
        orgId: orgA.org.id,
        roomId: roomA.id,
        actorType: "human",
        actorId: orgA.org.createdByUserId,
        body: `@all message ${i} ` + "x".repeat(450),
        idempotencyKey: `m2_ctx_flood_${String(i).padStart(4, "0")}`,
        mentionsJson: JSON.stringify(["@all"]),
      });
      expect(res.decision).toBe("ALLOW");
    }

    const ctx1 = await mcpCall("room_context", { room_id: roomA.id }, headersA);
    const ctx2 = await mcpCall("room_context", { room_id: roomA.id }, headersA);
    expect(ctx1.json.result?.isError).toBeUndefined();
    const payload1 = ctx1.json.result?.structuredContent as Record<string, unknown>;
    const payload2 = ctx2.json.result?.structuredContent as Record<string, unknown>;

    // Deterministic across calls and strictly <= 16384 UTF-8 bytes
    expect(payload1).toEqual(payload2);
    const encodedSize = new TextEncoder().encode(JSON.stringify(payload1)).byteLength;
    expect(encodedSize).toBeLessThanOrEqual(16384);

    // Caller-visible only: my_tasks includes myTask, NOT otherTask
    const myTaskIds = (payload1.my_tasks as Array<{ task_id: string }>).map((t) => t.task_id);
    expect(myTaskIds).toContain(myTask.taskId);
    expect(myTaskIds).not.toContain(otherTask.taskId);

    // Cross-org room_context is FORBIDDEN
    const crossOrg = await mcpCall("room_context", { room_id: roomB.id }, headersA);
    expect(crossOrg.json.result?.isError).toBe(true);
    expect(crossOrg.json.result?.structuredContent?.code).toBe("FORBIDDEN");
  });

  it("completes the full M2 collaboration loop: human mentions A -> A claims/uploads/submits -> B requests changes -> A resubmits -> B approves -> human approves", async () => {
    const { store, org } = await createStudio("MCP M2 Full E2E Loop");
    const room = await store.createRoom(org.id, { name: "delivery", departmentId: null });

    const manager = await hire(store, org.id, "Manager Lead");
    const agentA = await hire(store, org.id, "Agent Alpha");
    const agentB = await hire(store, org.id, "Agent Beta");
    await assignRoleAndJoin(store, org, manager.id, "manager", room.id);
    await assignRoleAndJoin(store, org, agentA.id, "employee", room.id);
    await assignRoleAndJoin(store, org, agentB.id, "qa", room.id);

    const sessionA = await openRoleSession(org, agentA.id);
    const sessionB = await openRoleSession(org, agentB.id);
    const headersA = authHeaders(sessionA.token, agentA.id);
    const headersB = authHeaders(sessionB.token, agentB.id);

    // 1. Manager creates a task (so human owner is not task creator and can perform final approval)
    //    and human mentions @Agent Alpha in the room
    const created = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "employee",
      actorId: manager.id,
      idempotencyKey: "e2e_create_task_001",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Write release notes",
      objective: "Draft and revise v1 release notes",
      roomId: room.id,
      dependsOn: [],
    });
    expect(created.decision).toBe("ALLOW");
    const taskId = created.taskId!;

    const humanMention = await roomStub(org.id, room.id).postMessage({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: org.createdByUserId,
      body: `@Agent Alpha please claim task ${taskId} and submit release notes.`,
      idempotencyKey: "e2e_human_mention_1",
      mentionsJson: JSON.stringify([agentA.id]),
      taskId,
    });
    expect(humanMention.decision).toBe("ALLOW");

    // 2. Agent A receives the mention via room_wait(only_relevant: true)
    const waited = await mcpCall(
      "room_wait",
      { room_id: room.id, since_seq: 0, timeout_ms: 2000, only_relevant: true },
      headersA,
    );
    const events = waited.json.result?.structuredContent?.events as Array<{
      event_id: string;
      data: { body?: string; task_id?: string };
    }>;
    expect(events.some((e) => e.event_id === humanMention.event?.event_id)).toBe(true);

    // 3. Agent A claims task -> ack -> start
    const claimed = await mcpCall(
      "task_claim",
      { task_id: taskId, idempotency_key: "e2e_a_claim_00001" },
      headersA,
    );
    expect(claimed.json.result?.structuredContent?.state).toBe("DELIVERED");

    const acked = await mcpCall(
      "task_update",
      { task_id: taskId, transition: "ack", idempotency_key: "e2e_a_ack_0000001" },
      headersA,
    );
    expect(acked.json.result?.structuredContent?.state).toBe("ACKNOWLEDGED");

    const started1 = await mcpCall(
      "task_update",
      { task_id: taskId, transition: "start", idempotency_key: "e2e_a_start_00001" },
      headersA,
    );
    expect(started1.json.result?.structuredContent?.state).toBe("WORKING");

    // 4. Agent A uploads v1 via direct-upload URL and submits via artifact_submit
    const v1Content = "# Release Notes v1\nInitial draft.";
    const v1Sha = await sha256Hex(v1Content);
    const up1 = await mcpCall(
      "artifact_upload",
      {
        task_id: taskId,
        filename: "release-notes.md",
        media_type: "text/markdown",
        size: new TextEncoder().encode(v1Content).byteLength,
        sha256: v1Sha,
        idempotency_key: "e2e_a_upload_v1_1",
      },
      headersA,
    );
    const artV1 = up1.json.result?.structuredContent as {
      artifact_id: string;
      version: number;
      upload_url: string;
      commit_url: string;
    };
    expect(artV1.version).toBe(1);
    await directUploadAndCommit(
      artV1.upload_url,
      artV1.commit_url,
      v1Content,
      "text/markdown",
      headersA,
    );

    const sub1 = await mcpCall(
      "artifact_submit",
      {
        task_id: taskId,
        kind: "file",
        artifact_id: artV1.artifact_id,
        version: 1,
        summary: "Submitted initial release notes draft",
        idempotency_key: "e2e_a_submit_v1_1",
      },
      headersA,
    );
    expect(sub1.json.result?.isError).toBeUndefined();
    expect(sub1.json.result?.structuredContent?.state).toBe("REVIEW");

    // 5. Agent B downloads v1 via short-lived URL, verifies bytes, and submits request_changes
    const dl1 = await mcpCall(
      "artifact_download",
      { artifact_id: artV1.artifact_id, version: 1 },
      headersB,
    );
    const dl1Data = dl1.json.result?.structuredContent as {
      download_url: string;
      expires_at: string;
    };
    expect(Date.parse(dl1Data.expires_at) - Date.now()).toBeLessThanOrEqual(5 * 60 * 1000 + 5_000);
    const downloaded1 = await SELF.fetch(dl1Data.download_url);
    expect(downloaded1.status).toBe(200);
    expect(await downloaded1.text()).toBe(v1Content);

    const rev1 = await mcpCall(
      "review_submit",
      {
        artifact_id: artV1.artifact_id,
        version: 1,
        verdict: "request_changes",
        notes: "Please add migration notes.",
        idempotency_key: "e2e_b_rev_req_001",
      },
      headersB,
    );
    expect(rev1.json.result?.isError).toBeUndefined();
    expect(rev1.json.result?.structuredContent?.result).toBe("REVISION_REQUIRED");
    expect(rev1.json.result?.structuredContent?.task_state).toBe("REVISION");

    // 6. Agent A restarts task, uploads v2, and resubmits
    const started2 = await mcpCall(
      "task_update",
      { task_id: taskId, transition: "start", idempotency_key: "e2e_a_start_00002" },
      headersA,
    );
    expect(started2.json.result?.structuredContent?.state).toBe("WORKING");

    const v2Content = "# Release Notes v2\nIncludes migration notes.";
    const v2Sha = await sha256Hex(v2Content);
    const up2 = await mcpCall(
      "artifact_upload",
      {
        task_id: taskId,
        artifact_id: artV1.artifact_id,
        filename: "release-notes.md",
        media_type: "text/markdown",
        size: new TextEncoder().encode(v2Content).byteLength,
        sha256: v2Sha,
        idempotency_key: "e2e_a_upload_v2_1",
      },
      headersA,
    );
    const artV2 = up2.json.result?.structuredContent as {
      artifact_id: string;
      version: number;
      upload_url: string;
      commit_url: string;
    };
    expect(artV2.version).toBe(2);
    await directUploadAndCommit(
      artV2.upload_url,
      artV2.commit_url,
      v2Content,
      "text/markdown",
      headersA,
    );

    const sub2 = await mcpCall(
      "artifact_submit",
      {
        task_id: taskId,
        kind: "file",
        artifact_id: artV2.artifact_id,
        version: 2,
        summary: "Added migration notes per review feedback",
        idempotency_key: "e2e_a_submit_v2_1",
      },
      headersA,
    );
    expect(sub2.json.result?.isError).toBeUndefined();
    expect(sub2.json.result?.structuredContent?.state).toBe("REVIEW");

    // 7. Agent B approves v2 (peer review PASS; task stays in REVIEW awaiting human approval)
    const rev2 = await mcpCall(
      "review_submit",
      {
        artifact_id: artV2.artifact_id,
        version: 2,
        verdict: "approve",
        notes: "Looks great now.",
        idempotency_key: "e2e_b_rev_pass_01",
      },
      headersB,
    );
    expect(rev2.json.result?.isError).toBeUndefined();
    expect(rev2.json.result?.structuredContent?.result).toBe("PASS");

    // 8. Human performs final approval (ArtifactDO.finalize + TaskDO approve & complete)
    const humanFinalArt = await artifactStub(org.id).finalize({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "e2e_human_fin_001",
      artifactId: artV2.artifact_id,
      version: 2,
    });
    expect(humanFinalArt.decision).toBe("ALLOW");

    const humanApproveTask = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "e2e_human_appr_01",
      command: "approve",
      taskId,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    expect(humanApproveTask.decision).toBe("ALLOW");
    expect(humanApproveTask.state).toBe("APPROVED");

    const humanCompleteTask = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "e2e_human_comp_01",
      command: "complete",
      taskId,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    expect(humanCompleteTask.decision).toBe("ALLOW");
    expect(humanCompleteTask.state).toBe("COMPLETED");
  });
});
