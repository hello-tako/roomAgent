import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import worker from "../src/index";
import { agentStub, createStudio, hire, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function w3Env(overrides: Record<string, string> = {}): Env {
  return {
    ...env,
    V7_GATEWAY_ENABLED: "0",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    W3_CRDT_COLLAB_ENABLED: "1",
    W3_RICH_ARTIFACTS_ENABLED: "1",
    W3_ARTIFACT_REVIEW_ENABLED: "1",
    W3_THREADS_ENABLED: "1",
    W3_SHARE_EXPORT_ENABLED: "1",
    ...overrides,
  } as Env;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

function base64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function issueHumanToken(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (!issued.token) throw new Error("Missing human session token");
  return issued.token;
}

async function issueAgentToken(
  orgId: string,
  ownerId: string,
  employeeId: string,
): Promise<string> {
  const issued = await organizationStub(orgId).issueJoinCode({
    orgId,
    actorType: "human",
    actorId: ownerId,
    employeeId,
    scopes: [
      "room.read",
      "room.message.send",
      "task.create",
      "task.read",
      "artifact.read",
      "artifact.create",
      "artifact.modify",
      "artifact.review",
    ],
    ttlSeconds: 600,
  });
  if (!issued.code) throw new Error("Missing join code");
  const redeemed = await agentStub(orgId, employeeId).redeem({
    orgId,
    employeeId,
    code: issued.code,
  });
  if (redeemed.decision !== "ALLOW" || !redeemed.token) {
    throw new Error(`Agent redeem failed: ${redeemed.reason}`);
  }
  return redeemed.token;
}

describe("Wave W3 real-time CRDT, rich artifacts, threads & external share/export", () => {
  it("keeps all W3 endpoints gated behind default-OFF flags (404 FEATURE_DISABLED)", async () => {
    const { store, org } = await createStudio("W3 Flags Off Org");
    const room = await store.createRoom(org.id, { name: "Flag Off Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const offEnv = w3Env({
      W3_CRDT_COLLAB_ENABLED: "0",
      W3_RICH_ARTIFACTS_ENABLED: "0",
      W3_ARTIFACT_REVIEW_ENABLED: "0",
      W3_THREADS_ENABLED: "0",
      W3_SHARE_EXPORT_ENABLED: "0",
    });

    const checks = [
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/threads`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(`https://placeholder-api.test/v1/shares/shr_00000000000000000000000000000001`),
    ];

    for (const req of checks) {
      const res = await worker.fetch(req, offEnv, ctx);
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("FEATURE_DISABLED");
    }
  });

  it("merges concurrent Yjs updates from 2 humans and 2 agents with 0 lost characters and supports restore", async () => {
    const { store, org } = await createStudio("W3 CRDT Org");
    const room = await store.createRoom(org.id, { name: "CRDT War Room", departmentId: null });
    const ownerId = org.createdByUserId;
    const ownerToken = await issueHumanToken(org.id, ownerId);

    // Second human (org admin + room approver) in the same org & room
    const orgStub = organizationStub(org.id);
    const human2 = await store.createHumanUser({ displayName: "Placeholder Human 2" });
    const addedHuman = await orgStub.upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: ownerId,
      targetUserId: human2.id,
      role: "admin",
    });
    expect(addedHuman.decision).toBe("ALLOW");
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'human', ?, 'approver')`,
    )
      .bind(org.id, room.id, human2.id)
      .run();
    const human2Token = await issueHumanToken(org.id, human2.id);

    // Two agents in the room
    const empRole = await store.getRoleByCode(org.id, "employee");
    const setupAgent = async (displayName: string) => {
      const emp = await hire(store, org.id, displayName);
      await orgStub.adoptEmployee({
        orgId: org.id,
        actorType: "human",
        actorId: ownerId,
        employeeId: emp.id,
      });
      await orgStub.assignRole({
        orgId: org.id,
        actorType: "human",
        actorId: ownerId,
        employeeId: emp.id,
        roleId: empRole!.id,
      });
      await roomStub(org.id, room.id).join({
        orgId: org.id,
        roomId: room.id,
        actorType: "human",
        actorId: ownerId,
        employeeId: emp.id,
      });
      const token = await issueAgentToken(org.id, ownerId, emp.id);
      return { emp, token };
    };
    const { emp: agent1, token: agent1Token } = await setupAgent("placeholder-claude-crdt");
    const { emp: agent2, token: agent2Token } = await setupAgent("placeholder-codex-crdt");

    const onEnv = w3Env();

    // Verify V7 stays gated while W3 CRDT works with V7_GATEWAY_ENABLED="0"
    const v7Check = await worker.fetch(
      new Request("https://placeholder-api.test/v1/me", {
        headers: { authorization: `Bearer ${agent1Token}`, "x-employee-id": agent1.id },
      }),
      onEnv,
      ctx,
    );
    expect(v7Check.status).toBe(404);

    // 1. Create Yjs doc
    const basePrefix = "Launch Spec Seed :: ";
    const createRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ title: "Concurrent CRDT Spec", initial_text: basePrefix }),
      }),
      onEnv,
      ctx,
    );
    expect(createRes.status).toBe(201);
    const createdJson = (await createRes.json()) as {
      doc: { id: string; yjs_state_b64: string; version: number; plain_text: string };
    };
    const docId = createdJson.doc.id;
    expect(createdJson.doc.plain_text).toBe(basePrefix);

    // 2. Prepare 4 independent local Y.Doc clones starting from base snapshot, each making a concurrent edit
    const baseBytes = base64ToUint8(createdJson.doc.yjs_state_b64);
    const snippets = [
      { label: "[H1:Lead]", token: ownerToken, empId: null as string | null, clientId: 101 },
      { label: "[H2:Reviewer]", token: human2Token, empId: null as string | null, clientId: 202 },
      { label: "[A1:Claude]", token: agent1Token, empId: agent1.id, clientId: 303 },
      { label: "[A2:Codex]", token: agent2Token, empId: agent2.id, clientId: 404 },
    ];

    const encodedUpdates = snippets.map((entry, idx) => {
      const ydoc = new Y.Doc();
      ydoc.clientID = entry.clientId;
      Y.applyUpdate(ydoc, baseBytes);
      const ytext = ydoc.getText("content");
      ydoc.transact(() => {
        ytext.insert(ytext.length, entry.label);
      });
      return {
        ...entry,
        idx,
        updateB64: uint8ToBase64(Y.encodeStateAsUpdate(ydoc)),
      };
    });

    // Submit concurrently without coordination
    const syncResponses = await Promise.all(
      encodedUpdates.map((item) =>
        worker.fetch(
          new Request(
            `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs/${docId}/sync`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${item.token}`,
                ...(item.empId ? { "x-employee-id": item.empId } : {}),
                "content-type": "application/json",
              },
              body: JSON.stringify({ update_b64: item.updateB64 }),
            },
          ),
          onEnv,
          ctx,
        ),
      ),
    );
    for (const res of syncResponses) {
      expect(res.status).toBe(200);
    }

    // 3. Awareness cursors from both human & agent
    const curRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs/${docId}/awareness`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${agent1Token}`,
            "x-employee-id": agent1.id,
            "content-type": "application/json",
          },
          body: JSON.stringify({ anchor: 10, head: 18, color: "#00b4d8", status: "editing" }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(curRes.status).toBe(200);

    // Verify ZERO characters lost after concurrent merge
    const finalGet = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs/${docId}`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(finalGet.status).toBe(200);
    const finalDoc = (await finalGet.json()) as {
      doc: { plain_text: string; version: number };
      cursors: Array<{ actor_id: string }>;
    };
    expect(finalDoc.doc.plain_text.startsWith(basePrefix)).toBe(true);
    for (const s of snippets) {
      expect(finalDoc.doc.plain_text).toContain(s.label);
    }
    const expectedLen = basePrefix.length + snippets.reduce((acc, s) => acc + s.label.length, 0);
    expect(finalDoc.doc.plain_text.length).toBe(expectedLen);
    expect(finalDoc.doc.version).toBe(5);
    expect(finalDoc.cursors.some((c) => c.actor_id === agent1.id)).toBe(true);

    // 4. Version history + restore v1 -> new monotonic v6
    const versionsRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs/${docId}/versions`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(versionsRes.status).toBe(200);
    const versionsJson = (await versionsRes.json()) as {
      versions: Array<{ version: number }>;
    };
    expect(versionsJson.versions.length).toBe(5);

    const restoreRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs/${docId}/restore`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ version: 1 }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(restoreRes.status).toBe(200);
    const restoredJson = (await restoreRes.json()) as {
      doc: { plain_text: string; version: number };
    };
    expect(restoredJson.doc.plain_text).toBe(basePrefix);
    expect(restoredJson.doc.version).toBe(6);
  });

  it("supports all 6 rich artifacts, R2 media, review workflow, threads, password shares, and real PDF/MD/ZIP exports", async () => {
    const { store, org } = await createStudio("W3 Full Artifacts Org");
    const room = await store.createRoom(org.id, {
      name: "Multi-Artifact Room",
      departmentId: null,
    });
    const ownerId = org.createdByUserId;
    const ownerToken = await issueHumanToken(org.id, ownerId);

    const orgStub = organizationStub(org.id);
    const empRole = await store.getRoleByCode(org.id, "employee");
    const emp = await hire(store, org.id, "placeholder-author-agent");
    await orgStub.adoptEmployee({
      orgId: org.id,
      actorType: "human",
      actorId: ownerId,
      employeeId: emp.id,
    });
    await orgStub.assignRole({
      orgId: org.id,
      actorType: "human",
      actorId: ownerId,
      employeeId: emp.id,
      roleId: empRole!.id,
    });
    await roomStub(org.id, room.id).join({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: ownerId,
      employeeId: emp.id,
    });
    const empToken = await issueAgentToken(org.id, ownerId, emp.id);

    const onEnv = w3Env();

    // 1. Create all 6 artifact kinds
    const sheetRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "sheet",
          title: "Q4 Sprint Budget Sheet",
          content: {
            cells: { A1: 10, A2: 20, A3: 30, B1: "=SUM(A1:A3)", B2: "=AVG(A1:A3)" },
          },
        }),
      }),
      onEnv,
      ctx,
    );
    expect(sheetRes.status).toBe(201);
    const sheetArtifact = (await sheetRes.json()) as {
      artifact: { id: string; content: { computed_cells: Record<string, number | string> } };
    };
    expect(sheetArtifact.artifact.content.computed_cells.B1).toBe(60);
    expect(sheetArtifact.artifact.content.computed_cells.B2).toBe(20);

    // Create doc, board, code, canvas
    for (const payload of [
      {
        kind: "board",
        title: "Release Kanban",
        content: { columns: [{ id: "todo", title: "Todo", cards: ["Ship W3"] }] },
      },
      {
        kind: "code",
        title: "CRDT Sync Patch",
        linked_pr_url: "https://github.com/hello-tako/roomAgent/pull/80",
        content: {
          file_path: "apps/api/src/w3-crdt-collab.ts",
          diff: "+Y.applyUpdate(doc, bytes)",
        },
      },
      {
        kind: "canvas",
        title: "System Topology",
        content: { nodes: [{ id: "n1", label: "RoomDO" }], edges: [] },
      },
    ]) {
      const res = await worker.fetch(
        new Request(
          `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
            body: JSON.stringify(payload),
          },
        ),
        onEnv,
        ctx,
      );
      expect(res.status).toBe(201);
    }

    // Unsafe code PR URL rejected
    const badCodeRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "code",
          title: "Bad PR",
          linked_pr_url: "http://127.0.0.1/internal",
          content: {},
        }),
      }),
      onEnv,
      ctx,
    );
    expect(badCodeRes.status).toBe(400);

    // Media artifact + R2 upload/download + unsafe MIME rejection
    const mediaRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "media",
          title: "Hero Wireframe",
          content: { alt: "Wireframe" },
        }),
      }),
      onEnv,
      ctx,
    );
    expect(mediaRes.status).toBe(201);
    const mediaArtId = ((await mediaRes.json()) as { artifact: { id: string } }).artifact.id;

    const badMimeUpload = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${mediaArtId}/media`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "text/html" },
          body: "<script>alert(1)</script>",
        },
      ),
      onEnv,
      ctx,
    );
    expect(badMimeUpload.status).toBe(400);

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const uploadOk = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${mediaArtId}/media`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "image/png" },
          body: pngBytes,
        },
      ),
      onEnv,
      ctx,
    );
    expect(uploadOk.status).toBe(201);

    const mediaFetch = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${mediaArtId}/media`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(mediaFetch.status).toBe(200);
    expect(mediaFetch.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await mediaFetch.arrayBuffer())).toEqual(pngBytes);

    // Primary Doc artifact for Review + Comments + Share + Export
    const docArtRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${empToken}`,
          "x-employee-id": emp.id,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "doc",
          title: "Kumiro W3 Architecture Brief",
          content: { markdown: "# Architecture\n\nAll room edits converge via Yjs CRDT." },
        }),
      }),
      onEnv,
      ctx,
    );
    expect(docArtRes.status).toBe(201);
    const artId = ((await docArtRes.json()) as { artifact: { id: string } }).artifact.id;

    // 2. Comments + Review state machine (agent denied approve -> human approve -> publish)
    const commentRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${artId}/comments`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            anchor_kind: "line",
            anchor_ref: "L3",
            body: "Clarify snapshot compaction SLA.",
          }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(commentRes.status).toBe(201);
    const commentId = ((await commentRes.json()) as { comment: { id: string } }).comment.id;

    const resolveRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${artId}/comments/${commentId}/resolve`,
        { method: "POST", headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(resolveRes.status).toBe(200);

    const submitRev = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${artId}/review`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${empToken}`,
            "x-employee-id": emp.id,
            "content-type": "application/json",
          },
          body: JSON.stringify({ action: "submit_review", note: "Ready for lead review" }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(submitRev.status).toBe(200);

    // Agent must NOT self-approve
    const agentApprove = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${artId}/review`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${empToken}`,
            "x-employee-id": emp.id,
            "content-type": "application/json",
          },
          body: JSON.stringify({ action: "approve" }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(agentApprove.status).toBe(403);

    const humanApprove = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${artId}/review`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ action: "approve", note: "LGTM" }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(humanApprove.status).toBe(200);

    const publishRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${artId}/review`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ action: "publish" }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(publishRes.status).toBe(200);

    const editPublished = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${artId}`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ title: "Should fail when published", content: { markdown: "x" } }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(editPublished.status).toBe(409);

    // 3. Threads + create linked Task + deterministic Summarize
    const thrRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/threads`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          title: "PDF Export Spec",
          root_event_seq: 1,
          body: "We agreed to ship deterministic PDF and ZIP exports.",
        }),
      }),
      onEnv,
      ctx,
    );
    expect(thrRes.status).toBe(201);
    const threadId = ((await thrRes.json()) as { thread: { id: string } }).thread.id;

    const replyRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/threads/${threadId}/replies`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            body: "Action: follow up with CRC-32 test vector verification.",
            create_task: { title: "Verify CRC-32 ZIP output", assignee_id: emp.id },
          }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(replyRes.status).toBe(201);
    const replyJson = (await replyRes.json()) as {
      message: { linked_task_id: string | null };
    };
    expect(replyJson.message.linked_task_id).toMatch(/^task_/);

    const sumRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/threads/${threadId}/summarize`,
        { method: "POST", headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(sumRes.status).toBe(200);
    const sumJson = (await sumRes.json()) as { summary_text: string; message_count: number };
    expect(sumJson.message_count).toBe(2);
    expect(sumJson.summary_text).toContain("PDF Export Spec");
    expect(sumJson.summary_text).toContain(replyJson.message.linked_task_id!);

    // 4. External Share Link (password-protected) & real PDF / MD / ZIP Exports
    const shareRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${artId}/shares`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ ttl_hours: 24, password: "w3-share-pass", allow_export: true }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(shareRes.status).toBe(201);
    const shareJson = (await shareRes.json()) as {
      share: { id: string; password_protected: boolean };
      share_token: string;
    };
    expect(shareJson.share.password_protected).toBe(true);
    expect(shareJson.share_token).toMatch(/^shr_/);

    // Public view without password -> 401; wrong password -> 403; valid -> 200 sanitized
    const missingPass = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${shareJson.share_token}`),
      onEnv,
      ctx,
    );
    expect(missingPass.status).toBe(401);

    const wrongPass = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${shareJson.share_token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "wrong-password" }),
      }),
      onEnv,
      ctx,
    );
    expect(wrongPass.status).toBe(403);

    const okShare = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${shareJson.share_token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "w3-share-pass" }),
      }),
      onEnv,
      ctx,
    );
    expect(okShare.status).toBe(200);
    const publicText = await okShare.text();
    expect(publicText).toContain("Kumiro W3 Architecture Brief");
    expect(publicText).not.toContain(org.id);
    expect(publicText).not.toContain(room.id);

    // Export PDF
    const pdfRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/v1/shares/${shareJson.share_token}/export?format=pdf`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password: "w3-share-pass" }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get("content-type")).toBe("application/pdf");
    const pdfText = new TextDecoder("latin1").decode(await pdfRes.arrayBuffer());
    expect(pdfText.startsWith("%PDF-1.4\n")).toBe(true);
    expect(pdfText).toContain("xref\n");
    expect(pdfText).toContain("startxref\n");
    expect(pdfText.trimEnd().endsWith("%%EOF")).toBe(true);
    expect(pdfText).toContain("Kumiro W3 Architecture Brief");

    // Export Markdown
    const mdRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${artId}/export?format=md`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(mdRes.status).toBe(200);
    const mdText = await mdRes.text();
    expect(mdText).toContain('kind: "doc"');
    expect(mdText).toContain("Clarify snapshot compaction SLA.");

    // Export ZIP
    const zipRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${artId}/export?format=zip`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("content-type")).toBe("application/zip");
    const zipBytes = new Uint8Array(await zipRes.arrayBuffer());
    expect(zipBytes[0]).toBe(0x50); // P
    expect(zipBytes[1]).toBe(0x4b); // K
    expect(zipBytes[2]).toBe(0x03);
    expect(zipBytes[3]).toBe(0x04);
    const zipAscii = new TextDecoder("latin1").decode(zipBytes);
    expect(zipAscii).toContain("artifact.md");
    expect(zipAscii).toContain("artifact.pdf");
    expect(zipAscii).toContain("metadata.json");

    // Revoke share -> 410 SHARE_REVOKED
    const revokeRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/shares/${shareJson.share.id}/revoke`,
        { method: "POST", headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(revokeRes.status).toBe(200);

    const revokedShare = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${shareJson.share_token}`),
      onEnv,
      ctx,
    );
    expect(revokedShare.status).toBe(410);
  }, 20_000);

  it("enforces W3 reviewer security invariants (DAG sheet DoS, share password throttling, review reset, media kind)", async () => {
    const { store, org } = await createStudio("W3 Reviewer Security Org");
    const room = await store.createRoom(org.id, { name: "Security Gate Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const onEnv = w3Env({ W1_RATE_LIMIT_ENABLED: "0" });

    // 1. HIGH-1: Sheet DAG exponential formula completes quickly with memoization & deep nesting fails safely
    const dagCells: Record<string, string | number> = { A30: 1 };
    for (let i = 1; i <= 29; i += 1) {
      dagCells[`A${i}`] = `=A${i + 1}+A${i + 1}`;
    }
    const dagSheetRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "sheet",
          title: "DAG Perf Sheet",
          content: {
            cells: {
              ...dagCells,
              B1: `${"(".repeat(40)}1${")".repeat(40)}`.replace(/^/, "="),
            },
          },
        }),
      }),
      onEnv,
      ctx,
    );
    expect(dagSheetRes.status).toBe(201);
    const dagJson = (await dagSheetRes.json()) as {
      artifact: { content: { computed_cells: Record<string, number | string> } };
    };
    expect(dagJson.artifact.content.computed_cells.A1).toBe(2 ** 29);
    expect(dagJson.artifact.content.computed_cells.B1).toBe("#ERROR!");

    // 2. MED-2: Approved artifact modified via PUT resets to draft; media upload on doc rejected 400
    const docRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "doc",
          title: "Review Reset Spec",
          content: { markdown: "v1" },
        }),
      }),
      onEnv,
      ctx,
    );
    expect(docRes.status).toBe(201);
    const docArtId = ((await docRes.json()) as { artifact: { id: string } }).artifact.id;

    const wrongMediaKind = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${docArtId}/media`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "image/png" },
          body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        },
      ),
      onEnv,
      ctx,
    );
    expect(wrongMediaKind.status).toBe(400);

    await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${docArtId}/review`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ action: "submit_review" }),
        },
      ),
      onEnv,
      ctx,
    );
    await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${docArtId}/review`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ action: "approve" }),
        },
      ),
      onEnv,
      ctx,
    );

    const editedAfterApprove = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${docArtId}`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ content: { markdown: "v2 modified after approve" } }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(editedAfterApprove.status).toBe(200);
    expect(
      ((await editedAfterApprove.json()) as { artifact: { review_status: string } }).artifact
        .review_status,
    ).toBe("draft");

    // 3. HIGH-2: Minimum password length (>= 8) + brute-force lockout after 5 failed attempts -> 429
    const shortPw = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${docArtId}/shares`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ ttl_hours: 12, password: "short" }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(shortPw.status).toBe(400);

    const lockedShareRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${docArtId}/shares`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ ttl_hours: 12, password: "strong-password-99" }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(lockedShareRes.status).toBe(201);
    const token = ((await lockedShareRes.json()) as { share_token: string }).share_token;

    for (let i = 0; i < 5; i += 1) {
      const badTry = await worker.fetch(
        new Request(`https://placeholder-api.test/v1/shares/${token}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password: `guess-${i}` }),
        }),
        onEnv,
        ctx,
      );
      expect(badTry.status).toBe(403);
    }

    const throttled = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "strong-password-99" }),
      }),
      onEnv,
      ctx,
    );
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("retry-after")).toBe("300");
  });
});
