import { createId, DomainError, sha256Hex } from "@ai-company/domain";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  COOKIE_SESSION_NAME,
  COOKIE_SESSION_PENDING_PREFIX,
  CSRF_COOKIE_NAME,
} from "../src/http-principal";
import worker from "../src/index";
import { createStudio, hire, organizationStub } from "./helpers";

const TEN_MIB = 10 * 1024 * 1024;
const ORIGIN = "https://console.kumiro.dev";
let ipCounter = 10;

function withEnv(overrides: Record<string, unknown> = {}): Env {
  const baseOverrides: Record<string, unknown> = {
    ENV: "test",
    WEB_ORIGIN: ORIGIN,
    V7_GATEWAY_ENABLED: "1",
    W1_SECURITY_HARDENING_ENABLED: "1",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    W3_RICH_ARTIFACTS_ENABLED: "1",
    ...overrides,
  };
  const descriptors: PropertyDescriptorMap = {};
  for (const [key, value] of Object.entries(baseOverrides)) {
    descriptors[key] = { value, enumerable: true, configurable: true };
  }
  return Object.create(env, descriptors) as Env;
}

function nextClientIp(): string {
  ipCounter += 1;
  return `198.51.100.${(ipCounter % 200) + 1}`;
}

async function apiRequest(
  e: Env,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: BodyInit | null;
    json?: unknown;
  } = {},
): Promise<Response> {
  const { method = "GET", headers = {}, body, json } = options;
  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers: {
      "cf-connecting-ip": nextClientIp(),
      ...(json !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
  };
  if (json !== undefined) {
    init.body = JSON.stringify(json);
  } else if (body !== undefined) {
    init.body = body;
    if (body instanceof ReadableStream) {
      init.duplex = "half";
    }
  }
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://api.kumiro.test${path}`, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function seedCookieSession(
  orgId: string,
  userId: string,
  seed: string,
  options: { pendingTotp?: boolean } = {},
) {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const prefix = options.pendingTotp ? COOKIE_SESSION_PENDING_PREFIX : "cses_";
  const hex = (await sha256Hex(`session:${seed}:${orgId}:${nonce}`)).slice(0, 48);
  const rawSession = `${prefix}${hex}`;
  const rawCsrf = `csrf_${(await sha256Hex(`csrf:${seed}:${orgId}:${nonce}`)).slice(0, 48)}`;
  await env.DB.prepare(
    `INSERT INTO human_cookie_sessions
       (session_id, org_id, user_id, csrf_token_hash, rotated_from_id, created_at, revoked_at, family_id)
     VALUES (?, ?, ?, ?, NULL, ?, NULL, ?)`,
  )
    .bind(
      await sha256Hex(rawSession),
      orgId,
      userId,
      await sha256Hex(rawCsrf),
      new Date().toISOString(),
      `fam_${hex.slice(0, 24)}`,
    )
    .run();
  onTestFinished(async () => {
    await env.DB.prepare(`DELETE FROM human_cookie_sessions WHERE org_id = ?`).bind(orgId).run();
  });
  return {
    cookieHeader: `${COOKIE_SESSION_NAME}=${rawSession}; ${CSRF_COOKIE_NAME}=${rawCsrf}`,
    csrfToken: rawCsrf,
  };
}

function cookieHeaders(session: { cookieHeader: string; csrfToken: string }, mutating = false) {
  return {
    cookie: session.cookieHeader,
    ...(mutating ? { origin: ORIGIN, "x-csrf-token": session.csrfToken } : {}),
  };
}

async function createTestRoom(
  orgId: string,
  store: Awaited<ReturnType<typeof createStudio>>["store"],
  name: string,
) {
  return store.createRoom(orgId, { name, departmentId: null });
}

describe("v12 M2 Gate C & Gate E backend-2 regressions", () => {
  it("accepts cookie auth on leases, github/repos, room-lifecycle, governance, and workflow-start, and returns 401 for TOTP_REQUIRED", async () => {
    const e = withEnv();
    const { store, org } = await createStudio("Gate C Cookie");
    const ownerId = org.createdByUserId;
    const room = await createTestRoom(org.id, store, "ops-room");
    const emp = await hire(store, org.id, "Worker One");
    await organizationStub(org.id).adoptEmployee({
      orgId: org.id,
      actorType: "human",
      actorId: ownerId,
      employeeId: emp.id,
    });

    const session = await seedCookieSession(org.id, ownerId, "owner");
    const pending = await seedCookieSession(org.id, ownerId, "pending", { pendingTotp: true });

    // leases
    const leasesOk = await apiRequest(e, `/orgs/${org.id}/leases`, {
      headers: cookieHeaders(session),
    });
    expect(leasesOk.status).toBe(200);
    const leasesTotp = await apiRequest(e, `/orgs/${org.id}/leases`, {
      headers: cookieHeaders(pending),
    });
    expect(leasesTotp.status).toBe(401);
    expect(((await leasesTotp.json()) as { error: { code: string } }).error.code).toBe(
      "TOTP_REQUIRED",
    );
    const leasesAnon = await apiRequest(e, `/orgs/${org.id}/leases`);
    expect(leasesAnon.status).toBe(401);

    // github/repos (requireManagerActor)
    const reposOk = await apiRequest(e, `/orgs/${org.id}/github/repos`, {
      headers: cookieHeaders(session),
    });
    expect(reposOk.status).toBe(200);
    const reposTotp = await apiRequest(e, `/orgs/${org.id}/github/repos`, {
      headers: cookieHeaders(pending),
    });
    expect(reposTotp.status).toBe(401);
    expect(((await reposTotp.json()) as { error: { code: string } }).error.code).toBe(
      "TOTP_REQUIRED",
    );

    // room-lifecycle (ownerAccess)
    const exportOk = await apiRequest(e, `/orgs/${org.id}/rooms/${room.id}/ops/export`, {
      headers: cookieHeaders(session),
    });
    expect(exportOk.status).toBe(200);
    expect(exportOk.headers.get("content-security-policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; sandbox",
    );
    expect(exportOk.headers.get("cache-control")).toBe("private, no-store");
    const exportTotp = await apiRequest(e, `/orgs/${org.id}/rooms/${room.id}/ops/export`, {
      headers: cookieHeaders(pending),
    });
    expect(exportTotp.status).toBe(401);
    expect(((await exportTotp.json()) as { error: { code: string } }).error.code).toBe(
      "TOTP_REQUIRED",
    );

    // governance-route (openSession)
    const fakeArtId = createId("art");
    const govOk = await apiRequest(e, `/orgs/${org.id}/artifacts/${fakeArtId}/reviews`, {
      method: "POST",
      headers: cookieHeaders(session, true),
      json: {},
    });
    expect(govOk.status).toBe(400);
    const govTotp = await apiRequest(e, `/orgs/${org.id}/artifacts/${fakeArtId}/reviews`, {
      method: "POST",
      headers: cookieHeaders(pending, true),
      json: {},
    });
    expect(govTotp.status).toBe(401);

    // workflow-start-route (start & resolve)
    const fakeTaskId = createId("task");
    const wfStartOk = await apiRequest(e, `/orgs/${org.id}/tasks/${fakeTaskId}/workflow-runs`, {
      method: "POST",
      headers: cookieHeaders(session, true),
      json: {},
    });
    expect(wfStartOk.status).toBe(400);
    const wfStartTotp = await apiRequest(e, `/orgs/${org.id}/tasks/${fakeTaskId}/workflow-runs`, {
      method: "POST",
      headers: cookieHeaders(pending, true),
      json: {},
    });
    expect(wfStartTotp.status).toBe(401);

    const fakeRunId = `wfr_${crypto.randomUUID().replaceAll("-", "")}`;
    const wfResolveOk = await apiRequest(
      e,
      `/orgs/${org.id}/workflow-runs/${fakeRunId}/resolution`,
      {
        method: "POST",
        headers: cookieHeaders(session, true),
        json: {},
      },
    );
    expect(wfResolveOk.status).toBe(400);
    const wfResolveTotp = await apiRequest(
      e,
      `/orgs/${org.id}/workflow-runs/${fakeRunId}/resolution`,
      {
        method: "POST",
        headers: cookieHeaders(pending, true),
        json: {},
      },
    );
    expect(wfResolveTotp.status).toBe(401);

    // L-02: updateEmployee & deleteEmployee return 401 (not 403) for TOTP_REQUIRED
    const patchTotp = await apiRequest(e, `/orgs/${org.id}/employees/${emp.id}`, {
      method: "PATCH",
      headers: cookieHeaders(pending, true),
      json: { description: "blocked" },
    });
    expect(patchTotp.status).toBe(401);
    expect(((await patchTotp.json()) as { error: { code: string } }).error.code).toBe(
      "TOTP_REQUIRED",
    );
    const deleteTotp = await apiRequest(e, `/orgs/${org.id}/employees/${emp.id}`, {
      method: "DELETE",
      headers: cookieHeaders(pending, true),
    });
    expect(deleteTotp.status).toBe(401);
    expect(((await deleteTotp.json()) as { error: { code: string } }).error.code).toBe(
      "TOTP_REQUIRED",
    );
  });

  it("H-01 & M-01: validates Content-Length, rejects oversized chunked/JSON media uploads with 413, and preserves sandbox CSP on attachment downloads", async () => {
    const e = withEnv();
    const { store, org } = await createStudio("Media Guard");
    const ownerId = org.createdByUserId;
    const room = await createTestRoom(org.id, store, "media-room");
    const session = await seedCookieSession(org.id, ownerId, "media");

    const createdRes = await apiRequest(e, `/orgs/${org.id}/rooms/${room.id}/collab/artifacts`, {
      method: "POST",
      headers: cookieHeaders(session, true),
      json: { kind: "media", title: "Sample Media" },
    });
    expect(createdRes.status).toBe(201);
    const { artifact } = (await createdRes.json()) as { artifact: { id: string } };
    const mediaPath = `/orgs/${org.id}/rooms/${room.id}/collab/artifacts/${artifact.id}/media`;

    // Invalid Content-Length -> 400
    const badLen = await apiRequest(e, mediaPath, {
      method: "POST",
      headers: {
        ...cookieHeaders(session, true),
        "content-type": "text/plain",
        "content-length": "-12",
      },
      body: "hello",
    });
    expect(badLen.status).toBe(400);

    // Oversized Content-Length -> 413
    const hugeLen = await apiRequest(e, mediaPath, {
      method: "POST",
      headers: {
        ...cookieHeaders(session, true),
        "content-type": "text/plain",
        "content-length": String(TEN_MIB + 1),
      },
      body: "x",
    });
    expect(hugeLen.status).toBe(413);

    // Oversized chunked raw media stream (no Content-Length) -> 413 and cancels reader early
    let rawChunksPulled = 0;
    let rawCancelled = false;
    const oneMibChunk = new Uint8Array(1024 * 1024);
    const oversizedRawStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        rawChunksPulled += 1;
        if (rawChunksPulled > 20) {
          controller.close();
          return;
        }
        controller.enqueue(oneMibChunk);
      },
      cancel() {
        rawCancelled = true;
      },
    });
    const chunkedRes = await apiRequest(e, mediaPath, {
      method: "POST",
      headers: {
        ...cookieHeaders(session, true),
        "content-type": "text/plain",
      },
      body: oversizedRawStream,
    });
    expect(chunkedRes.status).toBe(413);
    expect(rawChunksPulled).toBeLessThan(20);
    expect(rawCancelled).toBe(true);

    // Invalid JSON -> 400
    const badJson = await apiRequest(e, mediaPath, {
      method: "POST",
      headers: {
        ...cookieHeaders(session, true),
        "content-type": "application/json",
      },
      body: "{not-json",
    });
    expect(badJson.status).toBe(400);

    // Oversized JSON base64 stream -> 413
    const maxB64Chars = Math.ceil((TEN_MIB * 4) / 3) + 16;
    const jsonLimit = maxB64Chars + 4096;
    const filler = new TextEncoder().encode("A".repeat(1024 * 1024));
    let jsonSent = 0;
    let jsonCancelled = false;
    const oversizedJsonStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (jsonSent === 0) {
          const head = new TextEncoder().encode('{"mime_type":"text/plain","data_b64":"');
          jsonSent += head.byteLength;
          controller.enqueue(head);
          return;
        }
        if (jsonSent > jsonLimit + 4 * 1024 * 1024) {
          controller.close();
          return;
        }
        jsonSent += filler.byteLength;
        controller.enqueue(filler);
      },
      cancel() {
        jsonCancelled = true;
      },
    });
    const oversizedJsonRes = await apiRequest(e, mediaPath, {
      method: "POST",
      headers: {
        ...cookieHeaders(session, true),
        "content-type": "application/json",
      },
      body: oversizedJsonStream,
    });
    expect(oversizedJsonRes.status).toBe(413);
    expect(jsonCancelled).toBe(true);

    // M-01: valid text/plain upload -> attachment download preserves sandbox CSP and private, no-store
    const uploadOk = await apiRequest(e, mediaPath, {
      method: "POST",
      headers: {
        ...cookieHeaders(session, true),
        "content-type": "text/plain",
      },
      body: "plain attachment text",
    });
    expect(uploadOk.status).toBe(201);

    const downloadRes = await apiRequest(e, mediaPath, {
      headers: cookieHeaders(session),
    });
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get("content-disposition")).toBe("attachment");
    expect(downloadRes.headers.get("content-security-policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; sandbox",
    );
    expect(downloadRes.headers.get("cache-control")).toBe("private, no-store");
  });

  it("H-02 & M-06: DELETE /employees revokes bridges, connectors, starter bindings, roles, OAuth grants, ephemeral tokens, and ACP sessions, and excludes [deleted] from summary", async () => {
    const e = withEnv();
    const { store, org } = await createStudio("Delete Cleanup");
    const ownerId = org.createdByUserId;
    const room = await createTestRoom(org.id, store, "cleanup-room");
    const emp = await hire(store, org.id, "Temp Agent");
    await organizationStub(org.id).adoptEmployee({
      orgId: org.id,
      actorType: "human",
      actorId: ownerId,
      employeeId: emp.id,
    });

    const now = new Date().toISOString();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const bridgeId = `brg_${crypto.randomUUID().replaceAll("-", "")}`;
    const connId = `w5c_${crypto.randomUUID().replaceAll("-", "")}`;
    const clientId = `cid_${crypto.randomUUID().replaceAll("-", "")}`;
    const grantPendingId = `grt_${crypto.randomUUID().replaceAll("-", "")}`;
    const grantApprovedId = `grt_${crypto.randomUUID().replaceAll("-", "")}`;
    const taskId = createId("task");
    const ephTokenId = `eph_${crypto.randomUUID().replaceAll("-", "")}`;
    const acpSessionId = `acp_${crypto.randomUUID().replaceAll("-", "")}`;
    const placeholderEnc = `enc:v2:${await sha256Hex(`enc:${bridgeId}`)}`;

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO chat_app_bridges
           (id, org_id, room_id, employee_id, platform, external_channel_id,
            bot_token_enc, webhook_secret_enc, bot_token_hint, status,
            created_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'slack', 'C12345', ?, ?, 'hint', 'active', ?, ?, ?)`,
      ).bind(bridgeId, org.id, room.id, emp.id, placeholderEnc, placeholderEnc, ownerId, now, now),
      env.DB.prepare(
        `INSERT INTO w5_chat_connectors
           (id, org_id, room_id, employee_id, channel, external_target_id,
            secret_enc, secret_hint, wake_policy, sender_allowlist_json, status,
            created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'discord', 'D12345', ?, 'hint', 'allowlist', '[]', 'active', ?, ?, ?)`,
      ).bind(connId, org.id, room.id, emp.id, placeholderEnc, ownerId, now, now),
      env.DB.prepare(
        `INSERT INTO v9_starter_agent_bindings
           (org_id, room_id, employee_id, starter_slug, monthly_free_runs_limit, status,
            activated_by, created_at, updated_at)
         VALUES (?, ?, ?, 'kumiro-cloud-starter', 50, 'active', ?, ?, ?)`,
      ).bind(org.id, room.id, emp.id, ownerId, now, now),
      env.DB.prepare(
        `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
         VALUES (?, ?, 'employee', ?, 'member')`,
      ).bind(org.id, room.id, emp.id),
      env.DB.prepare(
        `INSERT INTO mcp_oauth_clients (client_id, client_name, client_type, created_at)
         VALUES (?, 'Test MCP Client', 'public', ?)`,
      ).bind(clientId, now),
      env.DB.prepare(
        `INSERT INTO mcp_oauth_grants
           (id, grant_kind, client_id, org_id, actor_type, actor_id, code_hash, status, expires_at, created_at)
         VALUES (?, 'auth_code', ?, ?, 'employee', ?, ?, 'pending', ?, ?)`,
      ).bind(
        grantPendingId,
        clientId,
        org.id,
        emp.id,
        await sha256Hex(`code:${grantPendingId}`),
        future,
        now,
      ),
      env.DB.prepare(
        `INSERT INTO mcp_oauth_grants
           (id, grant_kind, client_id, org_id, actor_type, actor_id, code_hash, status, expires_at, created_at)
         VALUES (?, 'auth_code', ?, ?, 'employee', ?, ?, 'approved', ?, ?)`,
      ).bind(
        grantApprovedId,
        clientId,
        org.id,
        emp.id,
        await sha256Hex(`code:${grantApprovedId}`),
        future,
        now,
      ),
      env.DB.prepare(
        `INSERT INTO tasks
           (id, org_id, title, objective, state, creator_type, creator_id, room_id,
            handoff_count, human_review_required, version, created_at, updated_at)
         VALUES (?, ?, 'Check task', 'Obj', 'CREATED', 'human', ?, ?, 0, 0, 1, ?, ?)`,
      ).bind(taskId, org.id, ownerId, room.id, now, now),
      env.DB.prepare(
        `INSERT INTO v9_ephemeral_task_tokens
           (id, org_id, room_id, task_id, employee_id, issued_by_user_id,
            token_sha256, dpop_jkt, attenuated_scopes_json, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '["room.read"]', 'active', ?, ?)`,
      ).bind(
        ephTokenId,
        org.id,
        room.id,
        taskId,
        emp.id,
        ownerId,
        await sha256Hex(`eph:${ephTokenId}`),
        await sha256Hex(`jkt:${ephTokenId}`),
        future,
        now,
      ),
      env.DB.prepare(
        `INSERT INTO v10_acp_sessions
           (id, org_id, room_id, actor_type, actor_id, status, created_at, updated_at)
         VALUES (?, ?, ?, 'employee', ?, 'active', ?, ?)`,
      ).bind(acpSessionId, org.id, room.id, emp.id, now, now),
    ]);

    const session = await seedCookieSession(org.id, ownerId, "cleanup");
    const delRes = await apiRequest(e, `/orgs/${org.id}/employees/${emp.id}`, {
      method: "DELETE",
      headers: cookieHeaders(session, true),
    });
    expect(delRes.status).toBe(200);

    const bridgeRow = await env.DB.prepare(`SELECT id FROM chat_app_bridges WHERE id = ?`)
      .bind(bridgeId)
      .first();
    expect(bridgeRow).toBeNull();
    const connRow = await env.DB.prepare(`SELECT id FROM w5_chat_connectors WHERE id = ?`)
      .bind(connId)
      .first();
    expect(connRow).toBeNull();
    const starterRow = await env.DB.prepare(
      `SELECT employee_id FROM v9_starter_agent_bindings WHERE org_id = ? AND room_id = ?`,
    )
      .bind(org.id, room.id)
      .first();
    expect(starterRow).toBeNull();
    const roleRow = await env.DB.prepare(
      `SELECT role FROM room_roles WHERE org_id = ? AND actor_type = 'employee' AND actor_id = ?`,
    )
      .bind(org.id, emp.id)
      .first();
    expect(roleRow).toBeNull();

    const grants = await env.DB.prepare(
      `SELECT status FROM mcp_oauth_grants WHERE org_id = ? AND actor_id = ?`,
    )
      .bind(org.id, emp.id)
      .all<{ status: string }>();
    expect(grants.results.map((r) => r.status)).toEqual(["denied", "denied"]);

    const ephRow = await env.DB.prepare(
      `SELECT status, revoked_at FROM v9_ephemeral_task_tokens WHERE id = ?`,
    )
      .bind(ephTokenId)
      .first<{ status: string; revoked_at: string | null }>();
    expect(ephRow?.status).toBe("revoked");
    expect(ephRow?.revoked_at).not.toBeNull();

    const acpRow = await env.DB.prepare(`SELECT status FROM v10_acp_sessions WHERE id = ?`)
      .bind(acpSessionId)
      .first<{ status: string }>();
    expect(acpRow?.status).toBe("closed");

    // M-06: summary excludes [deleted] from employee and suspended counts
    const summaryRes = await apiRequest(e, `/orgs/${org.id}/summary`, {
      headers: cookieHeaders(session),
    });
    expect(summaryRes.status).toBe(200);
    const summaryBody = (await summaryRes.json()) as {
      counts: { employees: number };
      warnings: Array<{ code: string }>;
    };
    expect(summaryBody.counts.employees).toBe(0);
    expect(summaryBody.warnings.some((w) => w.code === "SUSPENDED_EMPLOYEES")).toBe(false);
  });

  it("M-06: rejects [deleted] (case-insensitive) in FoundationStore.createEmployee, POST /employees, and PATCH /employees", async () => {
    const e = withEnv();
    const { store, org } = await createStudio("Reserved Name");
    const ownerId = org.createdByUserId;
    const emp = await hire(store, org.id, "Valid Agent");
    await organizationStub(org.id).adoptEmployee({
      orgId: org.id,
      actorType: "human",
      actorId: ownerId,
      employeeId: emp.id,
    });

    await expect(store.createEmployee(org.id, { displayName: " [DELETED] " })).rejects.toSatisfy(
      (err: unknown) => err instanceof DomainError && err.code === "INVALID_INPUT",
    );

    const session = await seedCookieSession(org.id, ownerId, "reserved");
    const createRes = await apiRequest(e, `/orgs/${org.id}/employees`, {
      method: "POST",
      headers: {
        ...cookieHeaders(session, true),
        "x-idempotency-key": `idem_${crypto.randomUUID().replaceAll("-", "")}`,
      },
      json: { display_name: "[Deleted]" },
    });
    expect(createRes.status).toBe(400);

    const patchRes = await apiRequest(e, `/orgs/${org.id}/employees/${emp.id}`, {
      method: "PATCH",
      headers: cookieHeaders(session, true),
      json: { display_name: "[DELETED]" },
    });
    expect(patchRes.status).toBe(400);
  });

  it("M-07: PATCH records employee.updated audit log with field keys only, and concurrent DELETE returns 404 without duplicate audit log", async () => {
    const e = withEnv();
    const { store, org } = await createStudio("Audit & Concurrency");
    const ownerId = org.createdByUserId;
    const emp = await hire(store, org.id, "Audited Agent");
    await organizationStub(org.id).adoptEmployee({
      orgId: org.id,
      actorType: "human",
      actorId: ownerId,
      employeeId: emp.id,
    });
    const session = await seedCookieSession(org.id, ownerId, "audit");
    const promptMarker = `PROMPT_SENTINEL_${crypto.randomUUID().replaceAll("-", "")}`;

    const patchRes = await apiRequest(e, `/orgs/${org.id}/employees/${emp.id}`, {
      method: "PATCH",
      headers: cookieHeaders(session, true),
      json: { description: "Helpful reviewer", system_prompt: `Follow rules ${promptMarker}` },
    });
    expect(patchRes.status).toBe(200);

    const updateLogs = await env.DB.prepare(
      `SELECT category, action, metadata_json FROM org_immutable_audit_logs
       WHERE org_id = ? AND action = 'employee.updated' AND target_id = ?`,
    )
      .bind(org.id, emp.id)
      .all<{ category: string; action: string; metadata_json: string }>();
    expect(updateLogs.results).toHaveLength(1);
    expect(updateLogs.results[0]!.category).toBe("role.change");
    expect(updateLogs.results[0]!.metadata_json).not.toContain(promptMarker);
    expect(JSON.parse(updateLogs.results[0]!.metadata_json)).toEqual({
      updated_fields: ["description", "system_prompt"],
    });

    // Fire two concurrent DELETEs; exactly one succeeds (200) and one returns 404 with a single audit log entry
    const [delA, delB] = await Promise.all([
      apiRequest(e, `/orgs/${org.id}/employees/${emp.id}`, {
        method: "DELETE",
        headers: cookieHeaders(session, true),
      }),
      apiRequest(e, `/orgs/${org.id}/employees/${emp.id}`, {
        method: "DELETE",
        headers: cookieHeaders(session, true),
      }),
    ]);
    expect([delA.status, delB.status].sort((a, b) => a - b)).toEqual([200, 404]);

    const deleteLogs = await env.DB.prepare(
      `SELECT id FROM org_immutable_audit_logs
       WHERE org_id = ? AND action = 'employee.deleted' AND target_id = ?`,
    )
      .bind(org.id, emp.id)
      .all();
    expect(deleteLogs.results).toHaveLength(1);

    // PATCH after deletion returns 404
    const patchDeleted = await apiRequest(e, `/orgs/${org.id}/employees/${emp.id}`, {
      method: "PATCH",
      headers: cookieHeaders(session, true),
      json: { description: "after delete" },
    });
    expect(patchDeleted.status).toBe(404);
  });

  it("L-03 & M-08: accepts 8,000-char VI/JA system_prompt within 32 KiB, hides system_prompt from non-admin non-owners, and runs bounded task includes", async () => {
    const e = withEnv();
    const { store, org } = await createStudio("Multibyte Prompt");
    const ownerId = org.createdByUserId;
    const emp = await hire(store, org.id, "Polyglot Agent");
    await organizationStub(org.id).adoptEmployee({
      orgId: org.id,
      actorType: "human",
      actorId: ownerId,
      employeeId: emp.id,
    });
    const adminSession = await seedCookieSession(org.id, ownerId, "admin");

    const jaPrompt = "あ".repeat(8000);
    const jaRes = await apiRequest(e, `/orgs/${org.id}/employees/${emp.id}`, {
      method: "PATCH",
      headers: cookieHeaders(adminSession, true),
      json: { system_prompt: jaPrompt },
    });
    expect(jaRes.status).toBe(200);
    expect(((await jaRes.json()) as { system_prompt: string }).system_prompt).toBe(jaPrompt);

    const viPrompt = "ệ".repeat(8000);
    const viRes = await apiRequest(e, `/orgs/${org.id}/employees/${emp.id}`, {
      method: "PATCH",
      headers: cookieHeaders(adminSession, true),
      json: { system_prompt: viPrompt },
    });
    expect(viRes.status).toBe(200);
    expect(((await viRes.json()) as { system_prompt: string }).system_prompt).toBe(viPrompt);

    // > 32 KiB payload rejected with 413
    const tooBigRes = await apiRequest(e, `/orgs/${org.id}/employees/${emp.id}`, {
      method: "PATCH",
      headers: cookieHeaders(adminSession, true),
      body: JSON.stringify({ system_prompt: "a".repeat(33_000) }),
    });
    expect(tooBigRes.status).toBe(413);

    // Non-admin member cannot see system_prompt
    const member = await store.createHumanUser({ displayName: "Regular Member" });
    const upsertRes = await organizationStub(org.id).upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: ownerId,
      targetUserId: member.id,
      role: "member",
    });
    expect(upsertRes.decision).toBe("ALLOW");
    const memberSession = await seedCookieSession(org.id, member.id, "member");
    const listAsMember = await apiRequest(e, `/orgs/${org.id}/employees`, {
      headers: cookieHeaders(memberSession),
    });
    expect(listAsMember.status).toBe(200);
    const data = (await listAsMember.json()) as {
      items: Array<{ id: string; system_prompt: string | null }>;
    };
    const found = data.items.find((item) => item.id === emp.id);
    expect(found?.system_prompt).toBeNull();

    const detailAsMember = await apiRequest(e, `/orgs/${org.id}/employees/${emp.id}`, {
      headers: cookieHeaders(memberSession),
    });
    expect(detailAsMember.status).toBe(200);
    expect(
      ((await detailAsMember.json()) as { system_prompt: string | null }).system_prompt,
    ).toBeNull();

    // M-08 smoke check: bounded ROW_NUMBER() task includes execute cleanly
    const tasksRes = await apiRequest(
      e,
      `/orgs/${org.id}/tasks?include=artifacts,approvals,details`,
      { headers: cookieHeaders(adminSession) },
    );
    expect(tasksRes.status).toBe(200);
  });
});
