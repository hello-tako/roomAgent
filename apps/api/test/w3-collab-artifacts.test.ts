import { sha256Hex } from "@ai-company/domain";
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

  it("enforces org/room active & lock checks, CORS, PBKDF2 + legacy hashes, per-IP lockout, 4096B body bound, and share RBAC", async () => {
    const { store, org } = await createStudio("W3 Share Isolation Org");
    const room = await store.createRoom(org.id, { name: "Share Guard Room", departmentId: null });
    const ownerId = org.createdByUserId;
    const ownerToken = await issueHumanToken(org.id, ownerId);
    const orgStub = organizationStub(org.id);

    // Approver human + regular member human
    const approverHuman = await store.createHumanUser({ displayName: "Placeholder Approver" });
    await orgStub.upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: ownerId,
      targetUserId: approverHuman.id,
      role: "member",
    });
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'human', ?, 'approver')`,
    )
      .bind(org.id, room.id, approverHuman.id)
      .run();
    const approverToken = await issueHumanToken(org.id, approverHuman.id);

    const memberHuman = await store.createHumanUser({ displayName: "Placeholder Member" });
    await orgStub.upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: ownerId,
      targetUserId: memberHuman.id,
      role: "member",
    });
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'human', ?, 'member')`,
    )
      .bind(org.id, room.id, memberHuman.id)
      .run();
    const memberToken = await issueHumanToken(org.id, memberHuman.id);

    // Read-only viewer human (org viewer has room.read/artifact.read, not artifact.create)
    const viewerHuman = await store.createHumanUser({ displayName: "Placeholder Viewer" });
    await orgStub.upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: ownerId,
      targetUserId: viewerHuman.id,
      role: "viewer",
    });
    const viewerToken = await issueHumanToken(org.id, viewerHuman.id);

    const onEnv = w3Env({
      W1_RATE_LIMIT_ENABLED: "0",
      LANDING_ORIGIN: "https://kumiro.ai",
      WEB_ORIGIN: "https://console.kumiro.ai",
    });

    const artRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "doc",
          title: "Share Security Brief",
          content: { markdown: "Confidential architecture summary." },
        }),
      }),
      onEnv,
      ctx,
    );
    expect(artRes.status).toBe(201);
    const artId = ((await artRes.json()) as { artifact: { id: string } }).artifact.id;

    // Read-only viewer denied share creation (requires artifact.create)
    const viewerCreateShare = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${artId}/shares`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${viewerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ ttl_hours: 12 }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(viewerCreateShare.status).toBe(403);

    // Owner creates PBKDF2-protected share
    const shareRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${artId}/shares`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            ttl_hours: 24,
            password: "placeholder-pbkdf2-secret",
            allow_export: true,
          }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(shareRes.status).toBe(201);
    const shareData = (await shareRes.json()) as {
      share: { id: string };
      share_token: string;
    };

    // Verify stored hash uses pbkdf2$100000$<64-hex>
    const storedRow = await env.DB.prepare(
      `SELECT password_salt, password_hash FROM w3_external_shares WHERE id = ?`,
    )
      .bind(shareData.share.id)
      .first<{ password_salt: string; password_hash: string }>();
    expect(storedRow?.password_hash).toMatch(/^pbkdf2\$100000\$[0-9a-f]{64}$/);

    // CORS on /v1/shares/* allows LANDING_ORIGIN & WEB_ORIGIN without credentials, rejects unknown origin
    const corsLanding = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${shareData.share_token}`, {
        method: "OPTIONS",
        headers: { origin: "https://kumiro.ai" },
      }),
      onEnv,
      ctx,
    );
    expect(corsLanding.status).toBe(204);
    expect(corsLanding.headers.get("access-control-allow-origin")).toBe("https://kumiro.ai");
    expect(corsLanding.headers.get("access-control-allow-credentials")).toBeNull();

    const corsWeb = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${shareData.share_token}`, {
        method: "POST",
        headers: {
          origin: "https://console.kumiro.ai",
          "content-type": "application/json",
        },
        body: JSON.stringify({ password: "placeholder-pbkdf2-secret" }),
      }),
      onEnv,
      ctx,
    );
    expect(corsWeb.status).toBe(200);
    expect(corsWeb.headers.get("access-control-allow-origin")).toBe("https://console.kumiro.ai");
    expect(corsWeb.headers.get("access-control-allow-credentials")).toBeNull();

    const corsEvil = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${shareData.share_token}`, {
        headers: { origin: "https://evil.example" },
      }),
      onEnv,
      ctx,
    );
    expect(corsEvil.status).toBe(403);

    // > 4096 UTF-8 byte body rejected with 413 PAYLOAD_TOO_LARGE
    const hugeBodyRes = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${shareData.share_token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "placeholder-pbkdf2-secret", pad: "x".repeat(4200) }),
      }),
      onEnv,
      ctx,
    );
    expect(hugeBodyRes.status).toBe(413);
    expect(((await hugeBodyRes.json()) as { error: { code: string } }).error.code).toBe(
      "PAYLOAD_TOO_LARGE",
    );

    // Per-IP lockout: 8 concurrent wrong attempts from 203.0.113.1 lock out 203.0.113.1, NOT 203.0.113.2
    const parallelGuesses = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        worker.fetch(
          new Request(`https://placeholder-api.test/v1/shares/${shareData.share_token}`, {
            method: "POST",
            headers: {
              "cf-connecting-ip": "203.0.113.1",
              "content-type": "application/json",
            },
            body: JSON.stringify({ password: `placeholder-wrong-${idx}` }),
          }),
          onEnv,
          ctx,
        ),
      ),
    );
    const count403 = parallelGuesses.filter((r) => r.status === 403).length;
    const count429 = parallelGuesses.filter((r) => r.status === 429).length;
    expect(count403).toBe(5);
    expect(count429).toBe(3);

    const ip1Blocked = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${shareData.share_token}`, {
        method: "POST",
        headers: {
          "cf-connecting-ip": "203.0.113.1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ password: "placeholder-pbkdf2-secret" }),
      }),
      onEnv,
      ctx,
    );
    expect(ip1Blocked.status).toBe(429);
    expect(ip1Blocked.headers.get("retry-after")).toBe("300");

    const ip2Allowed = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${shareData.share_token}`, {
        method: "POST",
        headers: {
          "cf-connecting-ip": "203.0.113.2",
          "content-type": "application/json",
        },
        body: JSON.stringify({ password: "placeholder-pbkdf2-secret" }),
      }),
      onEnv,
      ctx,
    );
    expect(ip2Allowed.status).toBe(200);

    // Legacy 64-hex sha256("${salt}:${password}") backwards compatibility
    const legacyHash = await sha256Hex(`${storedRow!.password_salt}:placeholder-legacy-secret`);
    await env.DB.prepare(`UPDATE w3_external_shares SET password_hash = ? WHERE id = ?`)
      .bind(legacyHash, shareData.share.id)
      .run();

    const legacyOk = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${shareData.share_token}`, {
        method: "POST",
        headers: {
          "cf-connecting-ip": "203.0.113.2",
          "content-type": "application/json",
        },
        body: JSON.stringify({ password: "placeholder-legacy-secret" }),
      }),
      onEnv,
      ctx,
    );
    expect(legacyOk.status).toBe(200);

    // Tenant/Room active & org lock guards on /v1/shares/:token -> 404 SHARE_NOT_FOUND
    await env.DB.prepare(`UPDATE organizations SET status = 'suspended' WHERE id = ?`)
      .bind(org.id)
      .run();
    const suspendedRes = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${shareData.share_token}`, {
        headers: {
          "cf-connecting-ip": "203.0.113.2",
          "x-share-password": "placeholder-legacy-secret",
        },
      }),
      onEnv,
      ctx,
    );
    expect(suspendedRes.status).toBe(404);
    expect(((await suspendedRes.json()) as { error: { code: string } }).error.code).toBe(
      "SHARE_NOT_FOUND",
    );
    await env.DB.prepare(`UPDATE organizations SET status = 'active' WHERE id = ?`)
      .bind(org.id)
      .run();

    await env.DB.prepare(
      `INSERT INTO platform_org_controls (org_id, locked) VALUES (?, 1)
       ON CONFLICT(org_id) DO UPDATE SET locked = 1`,
    )
      .bind(org.id)
      .run();
    const lockedOrgRes = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${shareData.share_token}`, {
        headers: {
          "cf-connecting-ip": "203.0.113.2",
          "x-share-password": "placeholder-legacy-secret",
        },
      }),
      onEnv,
      ctx,
    );
    expect(lockedOrgRes.status).toBe(404);
    expect(((await lockedOrgRes.json()) as { error: { code: string } }).error.code).toBe(
      "SHARE_NOT_FOUND",
    );
    await env.DB.prepare(`UPDATE platform_org_controls SET locked = 0 WHERE org_id = ?`)
      .bind(org.id)
      .run();

    await env.DB.prepare(`UPDATE rooms SET status = 'archived' WHERE id = ?`).bind(room.id).run();
    const archivedRoomRes = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${shareData.share_token}`, {
        headers: {
          "cf-connecting-ip": "203.0.113.2",
          "x-share-password": "placeholder-legacy-secret",
        },
      }),
      onEnv,
      ctx,
    );
    expect(archivedRoomRes.status).toBe(404);
    expect(((await archivedRoomRes.json()) as { error: { code: string } }).error.code).toBe(
      "SHARE_NOT_FOUND",
    );
    await env.DB.prepare(`UPDATE rooms SET status = 'active' WHERE id = ?`).bind(room.id).run();

    // Revoke RBAC: non-creator room member denied (403); approver allowed (200); creator allowed on own share (200)
    const nonCreatorRevoke = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/shares/${shareData.share.id}/revoke`,
        { method: "POST", headers: { authorization: `Bearer ${memberToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(nonCreatorRevoke.status).toBe(403);

    const approverRevoke = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/shares/${shareData.share.id}/revoke`,
        { method: "POST", headers: { authorization: `Bearer ${approverToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(approverRevoke.status).toBe(200);

    const memberShareRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${artId}/shares`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${memberToken}`, "content-type": "application/json" },
          body: JSON.stringify({ ttl_hours: 12 }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(memberShareRes.status).toBe(201);
    const memberShareId = ((await memberShareRes.json()) as { share: { id: string } }).share.id;

    const creatorSelfRevoke = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/shares/${memberShareId}/revoke`,
        { method: "POST", headers: { authorization: `Bearer ${memberToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(creatorSelfRevoke.status).toBe(200);
  });

  it("exports computed sheet formulas, WinAnsi/Vietnamese PDF with valid xref, CRDT doc plain_text, media ZIP/share, and media re-upload reset", async () => {
    const { store, org } = await createStudio("W3 Export & Media Audit Org");
    const room = await store.createRoom(org.id, { name: "Export Audit Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const onEnv = w3Env({ W1_RATE_LIMIT_ENABLED: "0" });

    // 1. Sheet export: computed_cells (200 instead of =SUM(...)), numeric (row, col) sort, pipe/newline escaping
    const sheetRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "sheet",
          title: "Computed Export Sheet",
          content: {
            cells: {
              A10: "Row10|Pipe\r\nNext",
              A2: "=SUM(A1:B1)",
              B1: 120,
              A1: 80,
            },
          },
        }),
      }),
      onEnv,
      ctx,
    );
    expect(sheetRes.status).toBe(201);
    const sheetId = ((await sheetRes.json()) as { artifact: { id: string } }).artifact.id;

    const sheetMdRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${sheetId}/export?format=md`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(sheetMdRes.status).toBe(200);
    const sheetMd = await sheetMdRes.text();
    expect(sheetMd).toContain("| A2 | 200 |");
    expect(sheetMd).not.toContain("=SUM(A1:B1)");
    expect(sheetMd).toContain("| A10 | Row10\\|Pipe Next |");
    expect(sheetMd.indexOf("| A1 |")).toBeLessThan(sheetMd.indexOf("| B1 |"));
    expect(sheetMd.indexOf("| B1 |")).toBeLessThan(sheetMd.indexOf("| A2 |"));
    expect(sheetMd.indexOf("| A2 |")).toBeLessThan(sheetMd.indexOf("| A10 |"));

    const sheetPdfRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${sheetId}/export?format=pdf`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(sheetPdfRes.status).toBe(200);
    const sheetPdfText = new TextDecoder("latin1").decode(await sheetPdfRes.arrayBuffer());
    expect(sheetPdfText).toContain("| A2 | 200 |");
    expect(sheetPdfText).not.toContain("=SUM");

    const sheetZipRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${sheetId}/export?format=zip`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(sheetZipRes.status).toBe(200);
    const sheetZipText = new TextDecoder("latin1").decode(await sheetZipRes.arrayBuffer());
    expect(sheetZipText).toContain("| A2 | 200 |");

    // 2. CRDT-linked doc + accented/Vietnamese/emoji PDF export with exact byte-offset xref verification
    const crdtCreate = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Báo cáo Tiến độ CRDT",
          initial_text: "Seed: ",
        }),
      }),
      onEnv,
      ctx,
    );
    expect(crdtCreate.status).toBe(201);
    const crdtCreated = (await crdtCreate.json()) as {
      doc: { id: string; yjs_state_b64: string };
    };

    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, base64ToUint8(crdtCreated.doc.yjs_state_b64));
    const ytext = ydoc.getText("content");
    ydoc.transact(() => {
      ytext.insert(
        ytext.length,
        "Café résumé — “€200 / £150 / ¥3000” | Đội ngũ Ước mơ Ăn mừng Việt Nam 🚀",
      );
    });
    const syncRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/docs/${crdtCreated.doc.id}/sync`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ update_b64: uint8ToBase64(Y.encodeStateAsUpdate(ydoc)) }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(syncRes.status).toBe(200);

    const crdtDocArtRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "doc",
          title: "Báo cáo Tiến độ — Café",
          doc_id: crdtCreated.doc.id,
          content: {},
        }),
      }),
      onEnv,
      ctx,
    );
    expect(crdtDocArtRes.status).toBe(201);
    const crdtArtId = ((await crdtDocArtRes.json()) as { artifact: { id: string } }).artifact.id;

    const crdtShareRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${crdtArtId}/shares`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ ttl_hours: 12, allow_export: true }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(crdtShareRes.status).toBe(201);
    const crdtShareToken = ((await crdtShareRes.json()) as { share_token: string }).share_token;

    const publicDocView = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${crdtShareToken}`),
      onEnv,
      ctx,
    );
    expect(publicDocView.status).toBe(200);
    const publicDocJson = (await publicDocView.json()) as {
      artifact: { plain_text: string | null; content: Record<string, unknown> };
    };
    expect(publicDocJson.artifact.plain_text).toContain("Đội ngũ Ước mơ Ăn mừng Việt Nam");
    expect(Object.keys(publicDocJson.artifact.content).length).toBeGreaterThan(0);

    const publicMdRes = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${crdtShareToken}/export?format=md`),
      onEnv,
      ctx,
    );
    expect(publicMdRes.status).toBe(200);
    expect(await publicMdRes.text()).toContain("Café résumé — “€200 / £150 / ¥3000”");

    const publicPdfRes = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${crdtShareToken}/export?format=pdf`),
      onEnv,
      ctx,
    );
    expect(publicPdfRes.status).toBe(200);
    const pdfBytes = new Uint8Array(await publicPdfRes.arrayBuffer());
    const pdfLatin1 = new TextDecoder("latin1").decode(pdfBytes);
    expect(pdfLatin1.startsWith("%PDF-1.4\n")).toBe(true);
    expect(pdfLatin1).toContain("/Encoding /WinAnsiEncoding");
    expect(pdfLatin1).toContain("Caf\\351 r\\351sum\\351 \\227 \\223\\200200");
    expect(pdfLatin1).toContain("Doi ngu Uoc mo An mung Viet Nam");
    expect(pdfLatin1).toContain("([U+1F680]) Tj");
    expect(pdfLatin1.trimEnd().endsWith("%%EOF")).toBe(true);

    // Verify exact 20-byte xref table entries point to exact byte offsets of each PDF object
    const startXrefMatch = /startxref\n(\d+)\n%%EOF/.exec(pdfLatin1);
    expect(startXrefMatch).not.toBeNull();
    const xrefPos = Number(startXrefMatch![1]);
    expect(pdfLatin1.slice(xrefPos, xrefPos + 5)).toBe("xref\n");
    const xrefLines = pdfLatin1.slice(xrefPos).split("\n");
    const headerMatch = /^0 (\d+)$/.exec(xrefLines[1] ?? "");
    expect(headerMatch).not.toBeNull();
    const entryCount = Number(headerMatch![1]);
    for (let objIdx = 1; objIdx < entryCount; objIdx += 1) {
      const entryLine = `${xrefLines[2 + objIdx]!}\n`;
      expect(entryLine.length).toBe(20);
      const objOffset = Number.parseInt(entryLine.slice(0, 10), 10);
      const sliceAtOffset = new TextDecoder("latin1").decode(
        pdfBytes.slice(objOffset, objOffset + 20),
      );
      expect(sliceAtOffset.startsWith(`${objIdx} 0 obj\n`)).toBe(true);
    }

    // 3. Media artifact: R2 binary in ZIP + GET/POST /v1/shares/:token/media + re-upload resets approved -> draft & bumps version
    const mediaCreate = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "media",
          title: "Diagram Mockup",
          content: { caption: "v1 diagram" },
        }),
      }),
      onEnv,
      ctx,
    );
    expect(mediaCreate.status).toBe(201);
    const mediaId = ((await mediaCreate.json()) as { artifact: { id: string } }).artifact.id;

    const pngV1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const up1 = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${mediaId}/media`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "image/png" },
          body: pngV1,
        },
      ),
      onEnv,
      ctx,
    );
    expect(up1.status).toBe(201);
    const up1Version = ((await up1.json()) as { artifact: { current_version: number } }).artifact
      .current_version;

    // Submit & approve media artifact
    await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${mediaId}/review`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ action: "submit_review" }),
        },
      ),
      onEnv,
      ctx,
    );
    const approveMedia = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${mediaId}/review`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ action: "approve" }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(approveMedia.status).toBe(200);

    // Re-uploading binary onto approved media artifact must reset review_status -> 'draft' and increment current_version
    const pngV2 = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xaa, 0xbb, 0xcc,
    ]);
    const up2 = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${mediaId}/media`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "image/png" },
          body: pngV2,
        },
      ),
      onEnv,
      ctx,
    );
    expect(up2.status).toBe(201);
    const up2Json = (await up2.json()) as {
      artifact: { review_status: string; current_version: number };
    };
    expect(up2Json.artifact.review_status).toBe("draft");
    expect(up2Json.artifact.current_version).toBeGreaterThan(up1Version);

    // Media ZIP export includes binary file alongside artifact.md and metadata.json
    const mediaZipRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${mediaId}/export?format=zip`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(mediaZipRes.status).toBe(200);
    const mediaZipBytes = new Uint8Array(await mediaZipRes.arrayBuffer());
    const mediaZipLatin1 = new TextDecoder("latin1").decode(mediaZipBytes);
    expect(mediaZipLatin1).toContain("artifact.md");
    expect(mediaZipLatin1).toContain("metadata.json");
    expect(mediaZipLatin1).toContain("media/diagram-mockup.png");

    // Public share /v1/shares/:token/media serves binary with Content-Disposition: attachment and nosniff
    const mediaShareRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${mediaId}/shares`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ ttl_hours: 12, password: "placeholder-media-pw" }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(mediaShareRes.status).toBe(201);
    const mediaShareToken = ((await mediaShareRes.json()) as { share_token: string }).share_token;

    const pubMediaRes = await worker.fetch(
      new Request(`https://placeholder-api.test/v1/shares/${mediaShareToken}/media`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "placeholder-media-pw" }),
      }),
      onEnv,
      ctx,
    );
    expect(pubMediaRes.status).toBe(200);
    expect(pubMediaRes.headers.get("content-disposition")).toContain("attachment;");
    expect(pubMediaRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await pubMediaRes.arrayBuffer())).toEqual(pngV2);
  });

  it("pre-verifies thread task.assign & eligible assignee before TaskDO, syncs room_board, and summarizes >500 messages", async () => {
    const { store, org } = await createStudio("W3 Thread Hardening Org");
    const room = await store.createRoom(org.id, { name: "Thread Audit Room", departmentId: null });
    const ownerId = org.createdByUserId;
    const ownerToken = await issueHumanToken(org.id, ownerId);
    const orgStub = organizationStub(org.id);
    const empRole = await store.getRoleByCode(org.id, "employee");

    const setupRoomEmp = async (name: string) => {
      const emp = await hire(store, org.id, name);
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
      return emp;
    };

    const activeEmp = await setupRoomEmp("placeholder-active-worker");
    const activeEmpTokenNoAssign = await issueAgentToken(org.id, ownerId, activeEmp.id);

    const readonlyEmp = await setupRoomEmp("placeholder-readonly-worker");
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'employee', ?, 'agent_readonly')`,
    )
      .bind(org.id, room.id, readonlyEmp.id)
      .run();

    const onEnv = w3Env({ W1_RATE_LIMIT_ENABLED: "0" });

    const thrCreate = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/threads`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ title: "Long Architecture Thread", body: "Message 1 opening." }),
      }),
      onEnv,
      ctx,
    );
    expect(thrCreate.status).toBe(201);
    const threadId = ((await thrCreate.json()) as { thread: { id: string } }).thread.id;

    // 1. Agent without task.assign scope rejected BEFORE creating orphan task
    const noAssignRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/threads/${threadId}/replies`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${activeEmpTokenNoAssign}`,
            "x-employee-id": activeEmp.id,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            body: "Trying to assign without task.assign scope",
            create_task: { title: "Should Not Exist 1", assignee_id: activeEmp.id },
          }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(noAssignRes.status).toBe(403);

    // 2. agent_readonly employee rejected BEFORE creating orphan task
    const readonlyAssignRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/threads/${threadId}/replies`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            body: "Trying to assign to agent_readonly",
            create_task: { title: "Should Not Exist 2", assignee_id: readonlyEmp.id },
          }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(readonlyAssignRes.status).toBe(403);

    const orphanCount = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM tasks WHERE org_id = ? AND room_id = ?`,
    )
      .bind(org.id, room.id)
      .first<{ cnt: number }>();
    expect(orphanCount?.cnt).toBe(0);

    // 3. Valid create_task inserts into room_board
    const validReply = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/threads/${threadId}/replies`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            body: "Creating valid board task",
            create_task: { title: "Board Synced Task", assignee_id: activeEmp.id },
          }),
        },
      ),
      onEnv,
      ctx,
    );
    expect(validReply.status).toBe(201);
    const createdTaskId = ((await validReply.json()) as { created_task: { task_id: string } })
      .created_task.task_id;
    const boardRow = await env.DB.prepare(
      `SELECT task_id FROM room_board WHERE org_id = ? AND room_id = ? AND task_id = ?`,
    )
      .bind(org.id, room.id, createdTaskId)
      .first<{ task_id: string }>();
    expect(boardRow?.task_id).toBe(createdTaskId);

    // 4. Summarize > 500 messages fetches latest 500 chronologically and returns total_message_count
    // Thread currently has 2 messages; insert 503 more (total = 505), putting decision in message #505
    const baseMs = Date.now() + 1000;
    const insertBatch: D1PreparedStatement[] = [];
    for (let idx = 3; idx <= 505; idx += 1) {
      const iso = new Date(baseMs + idx * 1000).toISOString();
      const msgBody =
        idx === 505
          ? "We decided to finalize late-thread tail window summarization."
          : `Discussion update note #${idx}`;
      insertBatch.push(
        env.DB.prepare(
          `INSERT INTO w3_thread_messages (
             id, thread_id, org_id, room_id, author_type, author_id, body, linked_task_id, created_at
           ) VALUES (?, ?, ?, ?, 'human', ?, ?, NULL, ?)`,
        ).bind(
          `tmsg_${String(idx).padStart(32, "0")}`,
          threadId,
          org.id,
          room.id,
          ownerId,
          msgBody,
          iso,
        ),
      );
    }
    insertBatch.push(
      env.DB.prepare(
        `UPDATE w3_message_threads SET message_count = 505 WHERE org_id = ? AND room_id = ? AND id = ?`,
      ).bind(org.id, room.id, threadId),
    );
    await env.DB.batch(insertBatch);

    const sumRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/threads/${threadId}/summarize`,
        { method: "POST", headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      onEnv,
      ctx,
    );
    expect(sumRes.status).toBe(200);
    const sumJson = (await sumRes.json()) as {
      summary_text: string;
      message_count: number;
      total_message_count: number;
    };
    expect(sumJson.message_count).toBe(500);
    expect(sumJson.total_message_count).toBe(505);
    expect(sumJson.summary_text).toContain(
      "We decided to finalize late-thread tail window summarization.",
    );
  });
});
