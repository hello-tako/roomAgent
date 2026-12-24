import { createId, sha256Hex } from "@ai-company/domain";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchA2APushNotifications } from "../src/a2a-route";
import { generateGatewayToken, randomHex } from "../src/gateway-auth";
import worker from "../src/index";
import { executePushDeliveryJob, type PushDeliveryQueueJob } from "../src/push-queue";
import {
  computeDpopAccessTokenHashB64Url,
  computeEcP256JwkThumbprintB64Url,
  type EcP256PublicJwk,
} from "../src/v9-dpop-merkle-admin2";
import { resolveAndPinSafeEgressTarget, signWebhookPayload } from "../src/webhooks-route";
import {
  agentStub,
  artifactStub,
  createStudio,
  hire,
  openBrowserSession,
  organizationStub,
  roomStub,
  taskStub,
} from "./helpers";

const BASE_URL = "https://api.kumiro.test";
const TEST_ENC_KEY = ["v11", "w1", "protocol", "enc", "key", "32chars!"].join("-");
const dummyCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function withEnv(overrides: Record<string, unknown> = {}): Env {
  const descriptors: PropertyDescriptorMap = {};
  for (const [key, value] of Object.entries(overrides)) {
    descriptors[key] = { value, enumerable: true, configurable: true };
  }
  return Object.create(env, descriptors) as Env;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function encodeJsonB64Url(value: unknown): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

async function generateDpopKeyPair() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const pubRaw = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  const publicJwk: EcP256PublicJwk = {
    kty: "EC",
    crv: "P-256",
    x: pubRaw.x!,
    y: pubRaw.y!,
  };
  const jkt = await computeEcP256JwkThumbprintB64Url(publicJwk);
  return { privateKey: pair.privateKey, publicJwk, jkt };
}

async function signDpopProof(input: {
  privateKey: CryptoKey;
  publicJwk: EcP256PublicJwk;
  htm: string;
  htu: string;
  accessToken: string;
}): Promise<string> {
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: input.publicJwk };
  const payload = {
    htm: input.htm,
    htu: input.htu,
    jti: `jti_${crypto.randomUUID()}`,
    iat: Math.floor(Date.now() / 1000),
    ath: await computeDpopAccessTokenHashB64Url(input.accessToken),
  };
  const signingInput = `${encodeJsonB64Url(header)}.${encodeJsonB64Url(payload)}`;
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    input.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(sig))}`;
}

async function insertGatewayToken(input: {
  orgId: string;
  actorType: "human" | "employee";
  actorId: string;
  kind: "bot_pat" | "oauth_access";
  scopes: string[];
  expiresAt?: string | null;
}): Promise<{ id: string; raw: string }> {
  const gen = await generateGatewayToken(input.kind);
  const id = createId("tok");
  const now = new Date().toISOString();
  const expiresAt =
    input.expiresAt === undefined ? new Date(Date.now() + 3600_000).toISOString() : input.expiresAt;
  await env.DB.prepare(
    `INSERT INTO gateway_tokens
       (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
        scopes_json, name, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      input.orgId,
      input.actorType,
      input.actorId,
      input.kind,
      gen.prefix,
      gen.hash,
      JSON.stringify(input.scopes),
      `test-${input.kind}`,
      expiresAt,
      now,
    )
    .run();
  return { id, raw: gen.raw };
}

async function insertDpopToken(input: {
  orgId: string;
  roomId: string;
  taskId: string;
  employeeId: string;
  issuedByUserId: string;
  dpopJkt: string;
  scopes: string[];
}): Promise<{ id: string; raw: string }> {
  const raw = `${["kmr", "ett"].join("_")}_${randomHex(24)}`;
  const hash = await sha256Hex(raw);
  const id = createId("tok");
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  await env.DB.prepare(
    `INSERT INTO v9_ephemeral_task_tokens (
       id, org_id, room_id, task_id, employee_id, issued_by_user_id,
       token_sha256, dpop_jkt, attenuated_scopes_json, lease_globs_json,
       status, expires_at, created_at, revoked_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 'active', ?, ?, NULL)`,
  )
    .bind(
      id,
      input.orgId,
      input.roomId,
      input.taskId,
      input.employeeId,
      input.issuedByUserId,
      hash,
      input.dpopJkt,
      JSON.stringify(input.scopes),
      expiresAt,
      now,
    )
    .run();
  return { id, raw };
}

async function setupWorkspace(label: string) {
  const { store, org } = await createStudio(label);
  const orgDo = organizationStub(org.id);
  const ownerActor = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const ownerSess = await orgDo.issueHumanSession({ ...ownerActor, ttlSeconds: 3600 });
  if (ownerSess.decision !== "ALLOW" || !ownerSess.token) {
    throw new Error(`Owner session failed: ${ownerSess.reason}`);
  }

  const roomA = await store.createRoom(org.id, { name: `${label} A`, departmentId: null });
  const roomB = await store.createRoom(org.id, { name: `${label} B`, departmentId: null });

  const makeEmployee = async (
    name: string,
    roleCode: "employee" | "manager" = "manager",
    joinRoomId: string | null = roomA.id,
  ) => {
    const emp = await hire(store, org.id, name);
    await orgDo.adoptEmployee({ ...ownerActor, employeeId: emp.id });
    const role = await store.getRoleByCode(org.id, roleCode);
    if (!role) throw new Error(`Missing role ${roleCode}`);
    await orgDo.assignRole({ ...ownerActor, employeeId: emp.id, roleId: role.id });
    if (joinRoomId) {
      const joined = await roomStub(org.id, joinRoomId).join({
        ...ownerActor,
        roomId: joinRoomId,
        employeeId: emp.id,
      });
      if (joined.decision !== "ALLOW") throw new Error(`Join failed: ${joined.reason}`);
    }
    return emp;
  };

  const memberEmp = await makeEmployee(`${label} Member`, "manager", roomA.id);
  const outsiderEmp = await makeEmployee(`${label} Outsider`, "manager", roomB.id);

  const outsiderUser = await store.createHumanUser({ displayName: `${label} Human` });
  await orgDo.upsertHumanMember({ ...ownerActor, targetUserId: outsiderUser.id, role: "member" });
  const outsiderHumanSess = await orgDo.issueHumanSession({
    orgId: org.id,
    actorType: "human",
    actorId: outsiderUser.id,
    ttlSeconds: 3600,
  });
  if (outsiderHumanSess.decision !== "ALLOW" || !outsiderHumanSess.token) {
    throw new Error(`Outsider human session failed: ${outsiderHumanSess.reason}`);
  }

  return {
    store,
    org,
    orgDo,
    ownerToken: ownerSess.token,
    roomA,
    roomB,
    memberEmp,
    outsiderEmp,
    outsiderUser,
    outsiderHumanToken: outsiderHumanSess.token,
  };
}

function stubPublicDoh(ip = "93.184.216.34") {
  const origFetch = globalThis.fetch.bind(globalThis);
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
      const isA = url.includes("type=A&") || url.endsWith("type=A");
      return Response.json(
        { Answer: isA ? [{ type: 1, data: ip }] : [] },
        { status: 200, headers: { "content-type": "application/dns-json" } },
      );
    }
    return origFetch(input, init);
  });
}

describe("Wave V11-1 protocol security hardening", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("A2A enforces push-config scopes, room membership, encrypted pushToken, and DPoP request forwarding", async () => {
    stubPublicDoh();
    const ws = await setupWorkspace("V11 A2A");
    const encEnv = withEnv({ V7_GATEWAY_ENABLED: "1", WEBHOOK_ENCRYPTION_KEY: TEST_ENC_KEY });
    const noKeyEnv = withEnv({ V7_GATEWAY_ENABLED: "1", WEBHOOK_ENCRYPTION_KEY: "" });
    const localNoKeyEnv = withEnv({
      V7_GATEWAY_ENABLED: "1",
      ENV: "test",
      WEBHOOK_ENCRYPTION_KEY: "",
    });
    const shortKeyEnv = withEnv({ V7_GATEWAY_ENABLED: "1", WEBHOOK_ENCRYPTION_KEY: "too-short" });

    const a2a = (
      method: string,
      params: Record<string, unknown>,
      headers: Record<string, string>,
      runtimeEnv: Env = encEnv,
    ) =>
      worker.fetch(
        new Request(`${BASE_URL}/orgs/${ws.org.id}/a2a`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
        runtimeEnv,
        dummyCtx,
      );

    // Owner creates A2A task in roomA
    const createRes = await a2a(
      "message/send",
      {
        employee_id: ws.memberEmp.id,
        room_id: ws.roomA.id,
        message: { role: "user", parts: [{ text: "Run release check" }] },
      },
      { authorization: `Bearer ${ws.ownerToken}` },
    );
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      result: { id: string; task_id: string };
    };
    const a2aTaskId = created.result.id;
    const linkedTaskId = created.result.task_id;
    expect(a2aTaskId).toMatch(/^a2a_/);
    expect(linkedTaskId).toMatch(/^task_/);

    // 1. task.read-only gateway token: allowed on tasks/get, rejected on tasks/pushNotificationConfig/set
    const readOnlyPat = await insertGatewayToken({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.memberEmp.id,
      kind: "bot_pat",
      scopes: ["task.read"],
    });
    const getOk = await a2a(
      "tasks/get",
      { id: a2aTaskId },
      { authorization: `Bearer ${readOnlyPat.raw}` },
    );
    expect(getOk.status).toBe(200);

    const pushReadOnly = await a2a(
      "tasks/pushNotificationConfig/set",
      { id: a2aTaskId, pushNotificationConfig: { url: "https://hooks.kumiro.test/a2a" } },
      { authorization: `Bearer ${readOnlyPat.raw}` },
    );
    expect(pushReadOnly.status).toBe(403);

    // 2. task.read-only 64-hex runtime token rejected on tasks/pushNotificationConfig/set
    const readOnlyRuntime = await openBrowserSession(ws.org, ws.memberEmp.id, ["task.read"]);
    const pushRuntimeReadOnly = await a2a(
      "tasks/pushNotificationConfig/set",
      { id: a2aTaskId, pushNotificationConfig: { url: "https://hooks.kumiro.test/a2a" } },
      {
        authorization: `Bearer ${readOnlyRuntime.token}`,
        "x-employee-id": ws.memberEmp.id,
      },
    );
    expect(pushRuntimeReadOnly.status).toBe(403);

    // 3. Non-member employee (even with full task scopes) rejected on get, push config, and cancel
    const outsiderPat = await insertGatewayToken({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.outsiderEmp.id,
      kind: "bot_pat",
      scopes: ["task.read", "task.create", "task.accept", "task.cancel"],
    });
    expect(
      (await a2a("tasks/get", { id: a2aTaskId }, { authorization: `Bearer ${outsiderPat.raw}` }))
        .status,
    ).toBe(403);
    expect(
      (
        await a2a(
          "tasks/pushNotificationConfig/set",
          { id: a2aTaskId, pushNotificationConfig: { url: "https://hooks.kumiro.test/a2a" } },
          { authorization: `Bearer ${outsiderPat.raw}` },
        )
      ).status,
    ).toBe(403);
    expect(
      (await a2a("tasks/cancel", { id: a2aTaskId }, { authorization: `Bearer ${outsiderPat.raw}` }))
        .status,
    ).toBe(403);

    // 4. Non-member human (not admin/owner, no room role) rejected on get and push config
    expect(
      (
        await a2a(
          "tasks/get",
          { id: a2aTaskId },
          { authorization: `Bearer ${ws.outsiderHumanToken}` },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await a2a(
          "tasks/pushNotificationConfig/set",
          { id: a2aTaskId, pushNotificationConfig: { url: "https://hooks.kumiro.test/a2a" } },
          { authorization: `Bearer ${ws.outsiderHumanToken}` },
        )
      ).status,
    ).toBe(403);

    // 5. Missing/short encryption key fails closed (503 ENCRYPTION_KEY_UNCONFIGURED) when pushToken is supplied
    const acceptPat = await insertGatewayToken({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.memberEmp.id,
      kind: "bot_pat",
      scopes: ["task.accept"],
    });
    const pushTokenValue = `cbv_${randomHex(16)}`;
    for (const badEnv of [env, noKeyEnv, shortKeyEnv]) {
      const failRes = await a2a(
        "tasks/pushNotificationConfig/set",
        {
          id: a2aTaskId,
          pushNotificationConfig: {
            url: "https://hooks.kumiro.test/a2a-auth",
            token: pushTokenValue,
          },
        },
        { authorization: `Bearer ${acceptPat.raw}` },
        badEnv,
      );
      expect(failRes.status).toBe(503);
      const failJson = (await failRes.json()) as {
        error: { message: string; data?: { code?: string } };
      };
      expect(failJson.error.data?.code).toBe("ENCRYPTION_KEY_UNCONFIGURED");
    }
    const beforeRow = await env.DB.prepare(
      `SELECT push_url, push_token_hash FROM a2a_tasks WHERE id = ?`,
    )
      .bind(a2aTaskId)
      .first<{ push_url: string | null; push_token_hash: string | null }>();
    expect(beforeRow?.push_token_hash).toBeNull();
    expect(beforeRow?.push_url).toBeNull();

    // 6. Without pushToken, missing encryption key is rejected in deployed/unset ENV (503) and allowed only in local/test ENV
    const deployedNoTokenFail = await a2a(
      "tasks/pushNotificationConfig/set",
      { id: a2aTaskId, pushNotificationConfig: { url: "https://hooks.kumiro.test/a2a-plain" } },
      { authorization: `Bearer ${ws.ownerToken}` },
      noKeyEnv,
    );
    expect(deployedNoTokenFail.status).toBe(503);
    const noTokenOk = await a2a(
      "tasks/pushNotificationConfig/set",
      { id: a2aTaskId, pushNotificationConfig: { url: "https://hooks.kumiro.test/a2a-plain" } },
      { authorization: `Bearer ${ws.ownerToken}` },
      localNoKeyEnv,
    );
    expect(noTokenOk.status).toBe(200);

    // 7. Member with task.accept and valid encryption key stores enc:v1: ciphertext (not plaintext or sha256)
    const setOk = await a2a(
      "tasks/pushNotificationConfig/set",
      {
        id: a2aTaskId,
        pushNotificationConfig: {
          url: "https://hooks.kumiro.test/a2a-auth",
          token: pushTokenValue,
        },
      },
      { authorization: `Bearer ${acceptPat.raw}` },
      encEnv,
    );
    expect(setOk.status).toBe(200);

    const storedRow = await env.DB.prepare(
      `SELECT push_url, push_token_hash FROM a2a_tasks WHERE id = ?`,
    )
      .bind(a2aTaskId)
      .first<{ push_url: string | null; push_token_hash: string | null }>();
    const storedUrl = storedRow?.push_url ?? "";
    expect(storedUrl.startsWith("enc:v1:")).toBe(true);
    expect(storedUrl).not.toContain("hooks.kumiro.test");
    const storedPushHash = storedRow ? (storedRow.push_token_hash ?? "") : "";
    expect(storedPushHash.startsWith("enc:v1:")).toBe(true);
    expect(storedPushHash).not.toBe(pushTokenValue);
    expect(storedPushHash).not.toContain(pushTokenValue);
    expect(storedPushHash).not.toBe(await sha256Hex(pushTokenValue));

    // 7b. Oversized or control-char pushToken and >64 KiB A2A body are rejected
    expect(
      (
        await a2a(
          "tasks/pushNotificationConfig/set",
          {
            id: a2aTaskId,
            pushNotificationConfig: {
              url: "https://hooks.kumiro.test/a2a-auth",
              token: "x".repeat(2049),
            },
          },
          { authorization: `Bearer ${acceptPat.raw}` },
          encEnv,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await a2a(
          "tasks/pushNotificationConfig/set",
          {
            id: a2aTaskId,
            pushNotificationConfig: {
              url: "https://hooks.kumiro.test/a2a-auth",
              token: "bad\r\nheader",
            },
          },
          { authorization: `Bearer ${acceptPat.raw}` },
          encEnv,
        )
      ).status,
    ).toBe(400);
    const oversizedA2a = await worker.fetch(
      new Request(`${BASE_URL}/orgs/${ws.org.id}/a2a`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ws.ownerToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tasks/get",
          pad: "a".repeat(70000),
        }),
      }),
      encEnv,
      dummyCtx,
    );
    expect(oversizedA2a.status).toBe(413);

    // 8. Both direct dispatchA2APushNotifications and queued executePushDeliveryJob deliver decrypted token
    const capturedDirect: Headers[] = [];
    const directFetch: typeof fetch = async (_input, init) => {
      capturedDirect.push(new Headers(init?.headers));
      return new Response("ok", { status: 200 });
    };
    const directRes = await dispatchA2APushNotifications(
      encEnv,
      ws.org.id,
      linkedTaskId,
      "task.updated",
      { room_id: ws.roomA.id, event_id: "evt_direct_1" },
      directFetch,
      5000,
      undefined,
      { kind: "test", fetcher: directFetch },
    );
    expect(directRes).toEqual({ attempted: 1, delivered: 1 });
    expect(capturedDirect[0]?.get("x-a2a-notification-token")).toBe(pushTokenValue);

    const capturedQueued: Headers[] = [];
    const job: PushDeliveryQueueJob = {
      kind: "v7_push_delivery",
      job_kind: "a2a_push",
      org_id: ws.org.id,
      target_id: a2aTaskId,
      delivery_id: "whd_test_a2a_queued_1",
      event_id: "evt_queued_1",
      event_type: "task.updated",
      room_id: ws.roomA.id,
      payload: { subject_id: linkedTaskId },
      attempt: 1,
    };
    const queuedFetch: typeof fetch = async (_input, init) => {
      capturedQueued.push(new Headers(init?.headers));
      return new Response("ok", { status: 200 });
    };
    const queuedRes = await executePushDeliveryJob(
      encEnv,
      job,
      queuedFetch,
      5000,
      async () =>
        Response.json(
          { Answer: [{ type: 1, data: "93.184.216.34" }] },
          { headers: { "content-type": "application/dns-json" } },
        ),
      { kind: "test", fetcher: queuedFetch },
    );
    expect(queuedRes.outcome).toBe("delivered");
    expect(capturedQueued[0]?.get("x-a2a-notification-token")).toBe(pushTokenValue);

    // 9. Signed DPoP token validates on A2A (request: c.req.raw forwarded)
    const dpopEnv = withEnv({ V7_GATEWAY_ENABLED: "1", V10_PROTOCOL_MESH_ENABLED: "1" });
    const dpopKey = await generateDpopKeyPair();
    const dpopTok = await insertDpopToken({
      orgId: ws.org.id,
      roomId: ws.roomA.id,
      taskId: linkedTaskId,
      employeeId: ws.memberEmp.id,
      issuedByUserId: ws.org.createdByUserId,
      dpopJkt: dpopKey.jkt,
      scopes: ["task.read"],
    });
    const a2aUrl = `${BASE_URL}/orgs/${ws.org.id}/a2a`;
    const proof = await signDpopProof({
      privateKey: dpopKey.privateKey,
      publicJwk: dpopKey.publicJwk,
      htm: "POST",
      htu: a2aUrl,
      accessToken: dpopTok.raw,
    });
    const dpopGet = await a2a(
      "tasks/get",
      { id: a2aTaskId },
      { authorization: `DPoP ${dpopTok.raw}`, dpop: proof },
      dpopEnv,
    );
    expect(dpopGet.status).toBe(200);

    // 10. DPoP fails closed on roomless/taskless A2A records and missing room_id / mismatched employee_id
    const roomlessA2aId = `a2a_${randomHex(16)}`;
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO a2a_tasks (id, org_id, room_id, task_id, employee_id, context_id, state, last_message_json, created_at, updated_at)
       VALUES (?, ?, NULL, NULL, ?, 'ctx_rl', 'submitted', '{}', ?, ?)`,
    )
      .bind(roomlessA2aId, ws.org.id, ws.memberEmp.id, nowIso, nowIso)
      .run();
    const proofRoomless = await signDpopProof({
      privateKey: dpopKey.privateKey,
      publicJwk: dpopKey.publicJwk,
      htm: "POST",
      htu: a2aUrl,
      accessToken: dpopTok.raw,
    });
    expect(
      (
        await a2a(
          "tasks/get",
          { id: roomlessA2aId },
          { authorization: `DPoP ${dpopTok.raw}`, dpop: proofRoomless },
          dpopEnv,
        )
      ).status,
    ).toBe(403);

    const dpopCreateTok = await insertDpopToken({
      orgId: ws.org.id,
      roomId: ws.roomA.id,
      taskId: linkedTaskId,
      employeeId: ws.memberEmp.id,
      issuedByUserId: ws.org.createdByUserId,
      dpopJkt: dpopKey.jkt,
      scopes: ["task.create"],
    });
    for (const sendParams of [
      { employee_id: ws.memberEmp.id, message: { role: "user", parts: [{ text: "No room" }] } },
      {
        employee_id: ws.outsiderEmp.id,
        room_id: ws.roomA.id,
        message: { role: "user", parts: [{ text: "Wrong emp" }] },
      },
    ]) {
      const sendProof = await signDpopProof({
        privateKey: dpopKey.privateKey,
        publicJwk: dpopKey.publicJwk,
        htm: "POST",
        htu: a2aUrl,
        accessToken: dpopCreateTok.raw,
      });
      expect(
        (
          await a2a(
            "message/send",
            sendParams,
            { authorization: `DPoP ${dpopCreateTok.raw}`, dpop: sendProof },
            dpopEnv,
          )
        ).status,
      ).toBe(403);
    }
  });

  it("ACP requires task.create for session/prompt create_task and enforces room membership on fs/read_artifact", async () => {
    const ws = await setupWorkspace("V11 ACP");

    const acp = (
      method: string,
      params: Record<string, unknown>,
      token: string,
      extraHeaders: Record<string, string> = {},
      runtimeEnv: Env = withEnv({ V7_GATEWAY_ENABLED: "1", V10_PROTOCOL_MESH_ENABLED: "1" }),
    ) =>
      worker.fetch(
        new Request(`${BASE_URL}/orgs/${ws.org.id}/acp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: extraHeaders.authorization ?? `Bearer ${token}`,
            ...extraHeaders,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
        runtimeEnv,
        dummyCtx,
      );

    // 1. session/prompt with create_task: true rejected without task.create, without posting a stray message
    const sendOnlyPat = await insertGatewayToken({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.memberEmp.id,
      kind: "bot_pat",
      scopes: ["room.message.send"],
    });
    const deniedPrompt = await acp(
      "session/prompt",
      { room_id: ws.roomA.id, text: "Should not post", create_task: true },
      sendOnlyPat.raw,
    );
    expect(deniedPrompt.status).toBe(403);

    const eventsAfterDeny = await roomStub(ws.org.id, ws.roomA.id).eventsSince({
      orgId: ws.org.id,
      roomId: ws.roomA.id,
      actorType: "human",
      actorId: ws.org.createdByUserId,
      afterSeq: 0,
    });
    expect(
      eventsAfterDeny.events.some(
        (ev) => ev.type === "message.created" && ev.data.body === "Should not post",
      ),
    ).toBe(false);

    // 2. Same send-only token succeeds when create_task is omitted
    const okMsgOnly = await acp(
      "session/prompt",
      { room_id: ws.roomA.id, text: "Plain message allowed" },
      sendOnlyPat.raw,
    );
    expect(okMsgOnly.status).toBe(200);
    const msgOnlyBody = (await okMsgOnly.json()) as { result: { task_id: string | null } };
    expect(msgOnlyBody.result.task_id).toBeNull();

    // 3. Token with both room.message.send and task.create succeeds with create_task: true
    const sendAndCreatePat = await insertGatewayToken({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.memberEmp.id,
      kind: "bot_pat",
      scopes: ["room.message.send", "task.create"],
    });
    const okWithTask = await acp(
      "session/prompt",
      { room_id: ws.roomA.id, text: "Message and task", create_task: true },
      sendAndCreatePat.raw,
    );
    expect(okWithTask.status).toBe(200);
    const withTaskBody = (await okWithTask.json()) as { result: { task_id: string | null } };
    expect(withTaskBody.result.task_id).toMatch(/^task_/);

    // 4. fs/read_artifact enforces room membership
    const putRes = await artifactStub(ws.org.id).put({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.memberEmp.id,
      roomId: ws.roomA.id,
      idempotencyKey: `v11_acp_art_${randomHex(6)}`,
      artifactId: null,
      taskId: withTaskBody.result.task_id,
      mediaType: "text/plain",
      filename: "notes.txt",
      checksum: null,
      bodyBase64: btoa("confidential roomA note"),
    });
    expect(putRes.decision).toBe("ALLOW");
    const artifactId = putRes.artifactId!;

    const memberArtPat = await insertGatewayToken({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.memberEmp.id,
      kind: "bot_pat",
      scopes: ["artifact.read"],
    });
    const outsiderArtPat = await insertGatewayToken({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.outsiderEmp.id,
      kind: "bot_pat",
      scopes: ["artifact.read"],
    });

    const memberRead = await acp("fs/read_artifact", { artifact_id: artifactId }, memberArtPat.raw);
    expect(memberRead.status).toBe(200);
    const memberReadJson = (await memberRead.json()) as {
      result: { artifact: { id: string; room_id: string; task_room_id?: unknown } };
    };
    expect(memberReadJson.result.artifact.id).toBe(artifactId);
    expect(memberReadJson.result.artifact.room_id).toBe(ws.roomA.id);
    expect("task_room_id" in memberReadJson.result.artifact).toBe(false);

    expect(
      (await acp("fs/read_artifact", { artifact_id: artifactId }, outsiderArtPat.raw)).status,
    ).toBe(403);
    expect(
      (await acp("fs/read_artifact", { artifact_id: artifactId }, ws.outsiderHumanToken)).status,
    ).toBe(403);
    expect((await acp("fs/read_artifact", { artifact_id: artifactId }, ws.ownerToken)).status).toBe(
      200,
    );

    // 5. DPoP forwarding on W5 Public API v1 (/v1/rooms/:roomId/tasks) and ACP
    const dpopEnv = withEnv({
      V7_GATEWAY_ENABLED: "1",
      W5_PUBLIC_API_SDK_ENABLED: "1",
      V10_PROTOCOL_MESH_ENABLED: "1",
    });
    const dpopKey = await generateDpopKeyPair();
    const dpopTok = await insertDpopToken({
      orgId: ws.org.id,
      roomId: ws.roomA.id,
      taskId: withTaskBody.result.task_id!,
      employeeId: ws.memberEmp.id,
      issuedByUserId: ws.org.createdByUserId,
      dpopJkt: dpopKey.jkt,
      scopes: ["task.read", "artifact.read"],
    });

    const w5Url = `${BASE_URL}/v1/rooms/${ws.roomA.id}/tasks`;
    const w5Proof = await signDpopProof({
      privateKey: dpopKey.privateKey,
      publicJwk: dpopKey.publicJwk,
      htm: "GET",
      htu: w5Url,
      accessToken: dpopTok.raw,
    });
    const w5Res = await worker.fetch(
      new Request(w5Url, {
        method: "GET",
        headers: { authorization: `DPoP ${dpopTok.raw}`, dpop: w5Proof },
      }),
      dpopEnv,
      dummyCtx,
    );
    expect(w5Res.status).toBe(200);

    const acpUrl = `${BASE_URL}/orgs/${ws.org.id}/acp`;
    const acpProof = await signDpopProof({
      privateKey: dpopKey.privateKey,
      publicJwk: dpopKey.publicJwk,
      htm: "POST",
      htu: acpUrl,
      accessToken: dpopTok.raw,
    });
    const dpopArtRes = await acp(
      "fs/read_artifact",
      { artifact_id: artifactId },
      "",
      { authorization: `DPoP ${dpopTok.raw}`, dpop: acpProof },
      dpopEnv,
    );
    expect(dpopArtRes.status).toBe(200);

    // 6. DPoP fails closed on taskless artifact (task_id IS NULL) in the same room
    const tasklessPut = await artifactStub(ws.org.id).put({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.memberEmp.id,
      roomId: ws.roomA.id,
      idempotencyKey: `v11_acp_art_notask_${randomHex(6)}`,
      artifactId: null,
      taskId: null,
      mediaType: "text/plain",
      filename: "room-wide.txt",
      checksum: null,
      bodyBase64: btoa("room-wide note"),
    });
    expect(tasklessPut.decision).toBe("ALLOW");
    const tasklessProof = await signDpopProof({
      privateKey: dpopKey.privateKey,
      publicJwk: dpopKey.publicJwk,
      htm: "POST",
      htu: acpUrl,
      accessToken: dpopTok.raw,
    });
    expect(
      (
        await acp(
          "fs/read_artifact",
          { artifact_id: tasklessPut.artifactId! },
          "",
          { authorization: `DPoP ${dpopTok.raw}`, dpop: tasklessProof },
          dpopEnv,
        )
      ).status,
    ).toBe(403);
  });

  it("webhooks management and inbound delivery remain intact with request context forwarding", async () => {
    const ws = await setupWorkspace("V11 Webhook");
    const hookEnv = withEnv({ V7_GATEWAY_ENABLED: "1", WEBHOOK_ENCRYPTION_KEY: TEST_ENC_KEY });
    const createRes = await worker.fetch(
      new Request(`${BASE_URL}/orgs/${ws.org.id}/inbound-hooks`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ws.ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          room_id: ws.roomA.id,
          name: "CI Hook",
          target_action: "room.message",
        }),
      }),
      hookEnv,
      dummyCtx,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { signing_secret: string; ingest_path: string };
    const payload = JSON.stringify({ text: "Build green" });
    const sig = await signWebhookPayload(
      created.signing_secret,
      Math.floor(Date.now() / 1000),
      payload,
    );
    const deliverRes = await worker.fetch(
      new Request(`${BASE_URL}${created.ingest_path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-kumiro-signature-256": sig },
        body: payload,
      }),
      hookEnv,
      dummyCtx,
    );
    expect(deliverRes.status).toBe(201);
    const createdWithId = created as { id?: string; signing_secret: string; ingest_path: string };
    const roomEvents = await roomStub(ws.org.id, ws.roomA.id).eventsSince({
      orgId: ws.org.id,
      roomId: ws.roomA.id,
      actorType: "human",
      actorId: ws.org.createdByUserId,
      afterSeq: 0,
    });
    const hookEv = roomEvents.events.find(
      (ev) => ev.type === "message.created" && ev.data.body === "[CI Hook] Build green",
    );
    expect(hookEv?.data.actor_type).toBe("external_chat");
    expect(hookEv?.data.source).toBe("inbound_webhook");
    expect(hookEv?.data.actor_id).toBe(`webhook:${createdWithId.id ?? ""}`);
  });

  it("agent-stream accepts valid kmr_bot_, kmr_at_, kmr_ett_ DPoP, and 64-hex tokens while enforcing revocation and identity checks", async () => {
    const ws = await setupWorkspace("V11 Stream");
    const otherWs = await setupWorkspace("V11 Stream Other");
    const v7On = withEnv({ V7_GATEWAY_ENABLED: "1" });
    const v7Off = withEnv({ V7_GATEWAY_ENABLED: "0" });
    const v10On = withEnv({ V7_GATEWAY_ENABLED: "0", V10_PROTOCOL_MESH_ENABLED: "1" });

    const streamUrl = (orgId: string, employeeId: string) =>
      `${BASE_URL}/orgs/${orgId}/agents/${employeeId}/stream`;

    const openStream = (
      orgId: string,
      employeeId: string,
      headers: Record<string, string>,
      runtimeEnv: Env = v7On,
    ) =>
      worker.fetch(
        new Request(streamUrl(orgId, employeeId), {
          method: "GET",
          headers: { Upgrade: "websocket", ...headers },
        }),
        runtimeEnv,
        dummyCtx,
      );

    // 1. Bogus token rejected 401
    const bogusAuth = ["Bearer", "not-a-token"].join(" ");
    expect(
      (await openStream(ws.org.id, ws.memberEmp.id, { authorization: bogusAuth })).status,
    ).toBe(401);

    // 2. Spoofed x-kumiro-stream-grant without auth rejected 401
    expect(
      (await openStream(ws.org.id, ws.memberEmp.id, { "x-kumiro-stream-grant": "a".repeat(64) }))
        .status,
    ).toBe(401);

    // 3. Valid 64-hex runtime token works (and survives concurrent kmr_bot_ connect + strips spoofed grant)
    const runtime = await openBrowserSession(ws.org, ws.memberEmp.id, ["room.read"]);
    const rtRes = await openStream(ws.org.id, ws.memberEmp.id, {
      authorization: `Bearer ${runtime.token}`,
      "x-kumiro-stream-grant": "f".repeat(64),
    });
    expect(rtRes.status).toBe(101);
    const rtSock = rtRes.webSocket!;
    rtSock.accept();
    const rtFrames: Array<{ type: string; data: Record<string, unknown> }> = [];
    let rtClosed = false;
    rtSock.addEventListener("message", (ev) =>
      rtFrames.push(JSON.parse(String(ev.data)) as { type: string; data: Record<string, unknown> }),
    );
    rtSock.addEventListener("close", () => {
      rtClosed = true;
    });
    await vi.waitFor(() => expect(rtFrames.some((f) => f.type === "stream.ready")).toBe(true));

    // 4. Valid kmr_bot_ with room.read connects, receives events, pongs, and survives hibernation
    const botPat = await insertGatewayToken({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.memberEmp.id,
      kind: "bot_pat",
      scopes: ["room.read"],
    });
    // Rejected when V7 flag is off
    expect(
      (
        await openStream(
          ws.org.id,
          ws.memberEmp.id,
          { authorization: `Bearer ${botPat.raw}` },
          v7Off,
        )
      ).status,
    ).toBe(401);

    const botRes = await openStream(ws.org.id, ws.memberEmp.id, {
      authorization: `Bearer ${botPat.raw}`,
    });
    expect(botRes.status).toBe(101);
    const botSock = botRes.webSocket!;
    botSock.accept();
    const botFrames: Array<{ type: string; data: Record<string, unknown> }> = [];
    const botClosed = new Promise<{ code: number }>((resolve) =>
      botSock.addEventListener("close", (ev) => resolve({ code: ev.code })),
    );
    botSock.addEventListener("message", (ev) =>
      botFrames.push(
        JSON.parse(String(ev.data)) as { type: string; data: Record<string, unknown> },
      ),
    );
    await vi.waitFor(() => expect(botFrames.some((f) => f.type === "stream.ready")).toBe(true));
    expect(rtClosed).toBe(false);

    // Ping/pong works for gateway stream socket
    botSock.send(JSON.stringify({ type: "ping" }));
    await vi.waitFor(() => expect(botFrames.some((f) => f.type === "pong")).toBe(true));

    // Survives hibernation and receives live pushStreamEvent on BOTH sockets
    const stub = agentStub(ws.org.id, ws.memberEmp.id);
    await evictDurableObject(stub, { webSockets: "hibernate" });
    await stub.pushStreamEvent({
      orgId: ws.org.id,
      employeeId: ws.memberEmp.id,
      type: "room.message",
      data: { room_id: ws.roomA.id, body: "hello gateway stream" },
    });
    await vi.waitFor(() => {
      expect(
        botFrames.some((f) => f.type === "room.message" && f.data.body === "hello gateway stream"),
      ).toBe(true);
      expect(
        rtFrames.some((f) => f.type === "room.message" && f.data.body === "hello gateway stream"),
      ).toBe(true);
    });

    // 5. Wrong employeeId, wrong org, human token, and missing room.read scope are rejected
    expect(
      (await openStream(ws.org.id, ws.outsiderEmp.id, { authorization: `Bearer ${botPat.raw}` }))
        .status,
    ).toBe(403);
    expect(
      (
        await openStream(otherWs.org.id, otherWs.memberEmp.id, {
          authorization: `Bearer ${botPat.raw}`,
        })
      ).status,
    ).toBe(404);
    const humanOauth = await insertGatewayToken({
      orgId: ws.org.id,
      actorType: "human",
      actorId: ws.org.createdByUserId,
      kind: "oauth_access",
      scopes: ["room.read"],
    });
    expect(
      (await openStream(ws.org.id, ws.memberEmp.id, { authorization: `Bearer ${humanOauth.raw}` }))
        .status,
    ).toBe(403);
    const noReadPat = await insertGatewayToken({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.memberEmp.id,
      kind: "bot_pat",
      scopes: ["task.read"],
    });
    expect(
      (await openStream(ws.org.id, ws.memberEmp.id, { authorization: `Bearer ${noReadPat.raw}` }))
        .status,
    ).toBe(403);

    // 6. Revoking the kmr_bot_ closes the active gateway stream on next push and blocks reconnects
    await env.DB.prepare(`UPDATE gateway_tokens SET revoked_at = ? WHERE id = ?`)
      .bind(new Date().toISOString(), botPat.id)
      .run();
    await stub.pushStreamEvent({
      orgId: ws.org.id,
      employeeId: ws.memberEmp.id,
      type: "room.message",
      data: { room_id: ws.roomA.id, body: "after revoke" },
    });
    expect((await botClosed).code).toBe(4001);
    expect(botFrames.some((f) => f.type === "room.message" && f.data.body === "after revoke")).toBe(
      false,
    );
    expect(
      (await openStream(ws.org.id, ws.memberEmp.id, { authorization: `Bearer ${botPat.raw}` }))
        .status,
    ).toBe(401);

    // Runtime socket remains open after unrelated gateway token revocation
    expect(rtClosed).toBe(false);
    rtSock.close();

    // 7. Valid kmr_at_ (oauth_access) also upgrades
    const empOauth = await insertGatewayToken({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.memberEmp.id,
      kind: "oauth_access",
      scopes: ["room.read"],
    });
    const oauthRes = await openStream(ws.org.id, ws.memberEmp.id, {
      authorization: `Bearer ${empOauth.raw}`,
    });
    expect(oauthRes.status).toBe(101);
    const oauthSock = oauthRes.webSocket!;
    oauthSock.accept();
    oauthSock.close();

    // 8. Valid DPoP kmr_ett_ upgrades when V10_PROTOCOL_MESH_ENABLED === "1", rejected when off or proof invalid
    const taskId = createId("task");
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO tasks
         (id, org_id, title, objective, state, creator_type, creator_id, room_id,
          handoff_count, human_review_required, version, created_at, updated_at)
       VALUES (?, ?, 'Stream task', 'Verify DPoP', 'CREATED', 'human', ?, ?, 0, 0, 1, ?, ?)`,
    )
      .bind(taskId, ws.org.id, ws.org.createdByUserId, ws.roomA.id, nowIso, nowIso)
      .run();
    const dpopKey = await generateDpopKeyPair();
    const dpopTok = await insertDpopToken({
      orgId: ws.org.id,
      roomId: ws.roomA.id,
      taskId,
      employeeId: ws.memberEmp.id,
      issuedByUserId: ws.org.createdByUserId,
      dpopJkt: dpopKey.jkt,
      scopes: ["room.read"],
    });
    const targetUrl = streamUrl(ws.org.id, ws.memberEmp.id);
    const badProofRes = await openStream(
      ws.org.id,
      ws.memberEmp.id,
      { authorization: `DPoP ${dpopTok.raw}`, dpop: "not-a-jwt" },
      v10On,
    );
    expect(badProofRes.status).toBe(401);

    const proofOff = await signDpopProof({
      privateKey: dpopKey.privateKey,
      publicJwk: dpopKey.publicJwk,
      htm: "GET",
      htu: targetUrl,
      accessToken: dpopTok.raw,
    });
    expect(
      (
        await openStream(
          ws.org.id,
          ws.memberEmp.id,
          { authorization: `DPoP ${dpopTok.raw}`, dpop: proofOff },
          v7On,
        )
      ).status,
    ).toBe(401);

    const proofOn = await signDpopProof({
      privateKey: dpopKey.privateKey,
      publicJwk: dpopKey.publicJwk,
      htm: "GET",
      htu: targetUrl,
      accessToken: dpopTok.raw,
    });
    const dpopRes = await openStream(
      ws.org.id,
      ws.memberEmp.id,
      { authorization: `DPoP ${dpopTok.raw}`, dpop: proofOn },
      v10On,
    );
    expect(dpopRes.status).toBe(101);
    const dpopSock = dpopRes.webSocket!;
    dpopSock.accept();
    const dpopFrames: Array<{ type: string; data: Record<string, unknown> }> = [];
    dpopSock.addEventListener("message", (ev) =>
      dpopFrames.push(
        JSON.parse(String(ev.data)) as { type: string; data: Record<string, unknown> },
      ),
    );
    await vi.waitFor(() => expect(dpopFrames.some((f) => f.type === "stream.ready")).toBe(true));

    // Bound DPoP stream fails closed on live events from other rooms/tasks or missing room_id/task_id
    const otherTaskId = createId("task");
    await stub.pushStreamEvent({
      orgId: ws.org.id,
      employeeId: ws.memberEmp.id,
      type: "room.message",
      data: { room_id: ws.roomB.id, task_id: taskId, body: "dpop-wrong-room" },
    });
    await stub.pushStreamEvent({
      orgId: ws.org.id,
      employeeId: ws.memberEmp.id,
      type: "room.message",
      data: { room_id: ws.roomA.id, task_id: otherTaskId, body: "dpop-wrong-task" },
    });
    await stub.pushStreamEvent({
      orgId: ws.org.id,
      employeeId: ws.memberEmp.id,
      type: "room.message",
      data: { task_id: taskId, body: "dpop-missing-room" },
    });
    await stub.pushStreamEvent({
      orgId: ws.org.id,
      employeeId: ws.memberEmp.id,
      type: "room.message",
      data: { room_id: ws.roomA.id, body: "dpop-missing-task" },
    });
    await stub.pushStreamEvent({
      orgId: ws.org.id,
      employeeId: ws.memberEmp.id,
      type: "room.message",
      data: { room_id: ws.roomA.id, task_id: taskId, body: "dpop-exact-match" },
    });
    await vi.waitFor(() =>
      expect(
        dpopFrames.some((f) => f.type === "room.message" && f.data.body === "dpop-exact-match"),
      ).toBe(true),
    );
    const liveBodies = dpopFrames.filter((f) => f.type === "room.message").map((f) => f.data.body);
    expect(liveBodies).toEqual(["dpop-exact-match"]);
    dpopSock.close();

    // Bound DPoP stream also filters resume_from replay fail-closed
    const replayProof = await signDpopProof({
      privateKey: dpopKey.privateKey,
      publicJwk: dpopKey.publicJwk,
      htm: "GET",
      htu: targetUrl,
      accessToken: dpopTok.raw,
    });
    const dpopReplayRes = await worker.fetch(
      new Request(`${targetUrl}?resume_from=0`, {
        method: "GET",
        headers: {
          Upgrade: "websocket",
          authorization: `DPoP ${dpopTok.raw}`,
          dpop: replayProof,
        },
      }),
      v10On,
      dummyCtx,
    );
    expect(dpopReplayRes.status).toBe(101);
    const dpopReplaySock = dpopReplayRes.webSocket!;
    dpopReplaySock.accept();
    const replayFrames: Array<{ type: string; data: Record<string, unknown> }> = [];
    dpopReplaySock.addEventListener("message", (ev) =>
      replayFrames.push(
        JSON.parse(String(ev.data)) as { type: string; data: Record<string, unknown> },
      ),
    );
    await vi.waitFor(() =>
      expect(
        replayFrames.some((f) => f.type === "room.message" && f.data.body === "dpop-exact-match"),
      ).toBe(true),
    );
    const replayBodies = replayFrames
      .filter((f) => f.type === "room.message")
      .map((f) => f.data.body);
    expect(replayBodies).toEqual(["dpop-exact-match"]);
    dpopReplaySock.close();

    // 9. Single-use stream grant cannot be replayed directly against AgentDO
    const granted = await stub.registerStreamGrant({
      orgId: ws.org.id,
      employeeId: ws.memberEmp.id,
      tokenId: empOauth.id,
      tokenKind: "oauth_access",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    expect(granted.decision).toBe("ALLOW");
    const firstUse = await stub.fetch(
      new Request(targetUrl, {
        headers: { Upgrade: "websocket", "x-kumiro-stream-grant": granted.grant! },
      }),
    );
    expect(firstUse.status).toBe(101);
    firstUse.webSocket!.accept();
    firstUse.webSocket!.close();
    const replayUse = await stub.fetch(
      new Request(targetUrl, {
        headers: { Upgrade: "websocket", "x-kumiro-stream-grant": granted.grant! },
      }),
    );
    expect(replayUse.status).toBe(401);
  });

  it("Gate E H4/M8: A2A push config & dispatch fail closed on DoH failures/private IPs and deployed ENV without encryption key", async () => {
    const ws = await setupWorkspace("V11 GateE H4");
    const encEnv = withEnv({ V7_GATEWAY_ENABLED: "1", WEBHOOK_ENCRYPTION_KEY: TEST_ENC_KEY });
    const a2a = (
      method: string,
      params: Record<string, unknown>,
      headers: Record<string, string>,
      runtimeEnv: Env = encEnv,
    ) =>
      worker.fetch(
        new Request(`${BASE_URL}/orgs/${ws.org.id}/a2a`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
        runtimeEnv,
        dummyCtx,
      );

    // Parallel A and AAAA DoH lookup check (M5 support)
    const startedTypes: string[] = [];
    const resolvers: Array<() => void> = [];
    const parallelPromise = resolveAndPinSafeEgressTarget(
      "https://parallel.kumiro.test/hook",
      (async (input) => {
        const url = String(input);
        const rr = url.endsWith("type=AAAA") ? "AAAA" : "A";
        startedTypes.push(rr);
        await new Promise<void>((resolve) => resolvers.push(resolve));
        return Response.json({ Answer: rr === "A" ? [{ type: 1, data: "93.184.216.34" }] : [] });
      }) as typeof fetch,
      { requireDnsAnswer: true },
    );
    expect(startedTypes.sort()).toEqual(["A", "AAAA"]);
    for (const resolve of resolvers) resolve();
    const parallelRes = await parallelPromise;
    expect(parallelRes.ok).toBe(true);

    const createRes = await a2a(
      "message/send",
      {
        employee_id: ws.memberEmp.id,
        room_id: ws.roomA.id,
        message: { role: "user", parts: [{ text: "Check push egress" }] },
      },
      { authorization: `Bearer ${ws.ownerToken}` },
    );
    expect(createRes.status).toBe(200);
    const { id: a2aTaskId, task_id: linkedTaskId } = (
      (await createRes.json()) as { result: { id: string; task_id: string } }
    ).result;

    // M8: deployed ENV without WEBHOOK_ENCRYPTION_KEY rejects pushNotificationConfig/set with 503 even without pushToken
    const publicSpy = stubPublicDoh();
    const prodNoKeyEnv = withEnv({
      V7_GATEWAY_ENABLED: "1",
      ENV: "prod-kumiro",
      ACCESS_AUD: "",
      OAUTH_ENABLED: "1",
      WEBHOOK_ENCRYPTION_KEY: "",
    });
    const prodRes = await a2a(
      "tasks/pushNotificationConfig/set",
      { id: a2aTaskId, pushNotificationConfig: { url: "https://hooks.kumiro.test/no-tok" } },
      { authorization: `Bearer ${ws.ownerToken}` },
      prodNoKeyEnv,
    );
    expect(prodRes.status).toBe(503);
    const prodBody = (await prodRes.json()) as { error: { data?: { code?: string } } };
    expect(prodBody.error.data?.code).toBe("ENCRYPTION_KEY_UNCONFIGURED");
    const prodRow = await env.DB.prepare(
      `SELECT push_url FROM a2a_tasks WHERE org_id = ? AND id = ?`,
    )
      .bind(ws.org.id, a2aTaskId)
      .first<{ push_url: string | null }>();
    expect(prodRow?.push_url).toBeNull();
    publicSpy.mockRestore();

    // H4: empty Answer, HTTP 500, and private IP DoH responses all fail closed on config set
    const badDohResponses: Array<() => Response> = [
      () => Response.json({ Answer: [] }, { headers: { "content-type": "application/dns-json" } }),
      () => new Response("upstream error", { status: 500 }),
      () =>
        Response.json(
          { Answer: [{ type: 1, data: "10.0.0.8" }] },
          { headers: { "content-type": "application/dns-json" } },
        ),
    ];
    for (const makeResp of badDohResponses) {
      const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => makeResp());
      const res = await a2a(
        "tasks/pushNotificationConfig/set",
        { id: a2aTaskId, pushNotificationConfig: { url: "https://hooks.kumiro.test/blocked" } },
        { authorization: `Bearer ${ws.ownerToken}` },
      );
      expect(res.status).toBe(400);
      spy.mockRestore();
    }

    // Store a valid push config while DoH resolves publicly, then confirm dispatchA2APushNotifications & executePushDeliveryJob fail closed
    const okSpy = stubPublicDoh();
    expect(
      (
        await a2a(
          "tasks/pushNotificationConfig/set",
          { id: a2aTaskId, pushNotificationConfig: { url: "https://hooks.kumiro.test/ok" } },
          { authorization: `Bearer ${ws.ownerToken}` },
        )
      ).status,
    ).toBe(200);
    okSpy.mockRestore();

    let outboundHits = 0;
    const outboundFetch: typeof fetch = async () => {
      outboundHits += 1;
      return new Response("ok", { status: 200 });
    };
    for (const makeResp of badDohResponses) {
      const badDns: typeof fetch = async () => makeResp();
      const dispatched = await dispatchA2APushNotifications(
        encEnv,
        ws.org.id,
        linkedTaskId,
        "task.updated",
        { room_id: ws.roomA.id, event_id: `evt_${randomHex(4)}` },
        outboundFetch,
        2000,
        badDns,
        { kind: "test", fetcher: outboundFetch },
      );
      expect(dispatched).toEqual({ attempted: 0, delivered: 0 });
      const queued = await executePushDeliveryJob(
        encEnv,
        {
          kind: "v7_push_delivery",
          job_kind: "a2a_push",
          org_id: ws.org.id,
          target_id: a2aTaskId,
          delivery_id: `whd_${randomHex(8)}`,
          event_id: `evt_${randomHex(4)}`,
          event_type: "task.updated",
          room_id: ws.roomA.id,
          payload: { subject_id: linkedTaskId },
          attempt: 1,
        },
        outboundFetch,
        2000,
        badDns,
        { kind: "test", fetcher: outboundFetch },
      );
      expect(queued.outcome).toBe("dead_letter");
    }
    expect(outboundHits).toBe(0);
  });

  it("Gate E H5/M7: A2A message/send validates room_id & membership on empty parts, enforces W7 RBAC on org-level tasks, and guards tasks/cancel", async () => {
    const ws = await setupWorkspace("V11 GateE H5");
    const otherWs = await setupWorkspace("V11 GateE H5 Other");
    const baseEnv = withEnv({ V7_GATEWAY_ENABLED: "1" });
    const w7Env = withEnv({ V7_GATEWAY_ENABLED: "1", W7_TEAM_RBAC_V2_ENABLED: "1" });
    const a2a = (
      method: string,
      params: Record<string, unknown>,
      headers: Record<string, string>,
      runtimeEnv: Env = baseEnv,
    ) =>
      worker.fetch(
        new Request(`${BASE_URL}/orgs/${ws.org.id}/a2a`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
        runtimeEnv,
        dummyCtx,
      );

    // Invalid room_id values with empty parts -> 400
    for (const badRoom of ["not-a-room", "", 123, { id: ws.roomA.id }]) {
      const res = await a2a(
        "message/send",
        {
          employee_id: ws.memberEmp.id,
          room_id: badRoom,
          message: { role: "user", parts: [] },
        },
        { authorization: `Bearer ${ws.ownerToken}` },
      );
      expect(res.status).toBe(400);
    }

    // Unknown and cross-org room_id with empty parts -> 404
    for (const missingRoom of [createId("room"), otherWs.roomA.id]) {
      const res = await a2a(
        "message/send",
        {
          employee_id: ws.memberEmp.id,
          room_id: missingRoom,
          message: { role: "user", parts: [] },
        },
        { authorization: `Bearer ${ws.ownerToken}` },
      );
      expect(res.status).toBe(404);
    }

    // Non-member employee with empty parts -> 403
    const outsiderPat = await insertGatewayToken({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.outsiderEmp.id,
      kind: "bot_pat",
      scopes: ["task.create", "task.cancel", "task.read"],
    });
    const outsiderSend = await a2a(
      "message/send",
      {
        employee_id: ws.memberEmp.id,
        room_id: ws.roomA.id,
        message: { role: "user", parts: [] },
      },
      { authorization: `Bearer ${outsiderPat.raw}` },
    );
    expect(outsiderSend.status).toBe(403);

    // Member employee with empty parts creates an unlinked A2A task in roomA
    const memberPat = await insertGatewayToken({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.memberEmp.id,
      kind: "bot_pat",
      scopes: ["task.create", "task.cancel", "task.read"],
    });
    const memberSend = await a2a(
      "message/send",
      {
        employee_id: ws.memberEmp.id,
        room_id: ws.roomA.id,
        message: { role: "user", parts: [] },
      },
      { authorization: `Bearer ${memberPat.raw}` },
    );
    expect(memberSend.status).toBe(200);
    const unlinked = ((await memberSend.json()) as { result: { id: string; task_id: null } })
      .result;
    expect(unlinked.task_id).toBeNull();

    // M7: unrelated room-member employee cannot cancel memberEmp's unlinked A2A task (403)
    const ownerActor = {
      orgId: ws.org.id,
      actorType: "human" as const,
      actorId: ws.org.createdByUserId,
    };
    const peerEmp = await hire(ws.store, ws.org.id, "GateE Peer");
    await ws.orgDo.adoptEmployee({ ...ownerActor, employeeId: peerEmp.id });
    const empRole = await ws.store.getRoleByCode(ws.org.id, "manager");
    await ws.orgDo.assignRole({ ...ownerActor, employeeId: peerEmp.id, roleId: empRole!.id });
    await roomStub(ws.org.id, ws.roomA.id).join({
      ...ownerActor,
      roomId: ws.roomA.id,
      employeeId: peerEmp.id,
    });
    const peerPat = await insertGatewayToken({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: peerEmp.id,
      kind: "bot_pat",
      scopes: ["task.cancel", "task.read"],
    });
    expect(
      (await a2a("tasks/cancel", { id: unlinked.id }, { authorization: `Bearer ${peerPat.raw}` }))
        .status,
    ).toBe(403);

    // M7: canceling a completed unlinked task returns 409 INVALID_TRANSITION
    await env.DB.prepare(`UPDATE a2a_tasks SET state = 'completed' WHERE org_id = ? AND id = ?`)
      .bind(ws.org.id, unlinked.id)
      .run();
    const cancelCompleted = await a2a(
      "tasks/cancel",
      { id: unlinked.id },
      { authorization: `Bearer ${memberPat.raw}` },
    );
    expect(cancelCompleted.status).toBe(409);
    expect(
      ((await cancelCompleted.json()) as { error: { data?: { code?: string } } }).error.data?.code,
    ).toBe("INVALID_TRANSITION");

    // H5: org-level (room_id: null) A2A task enforces W7 RBAC for billing-bound admin human
    const orgLevelRes = await a2a(
      "message/send",
      { employee_id: ws.memberEmp.id, message: { role: "user", parts: [] } },
      { authorization: `Bearer ${ws.ownerToken}` },
    );
    expect(orgLevelRes.status).toBe(200);
    const orgLevelId = ((await orgLevelRes.json()) as { result: { id: string } }).result.id;

    await ws.orgDo.upsertHumanMember({
      ...ownerActor,
      targetUserId: ws.outsiderUser.id,
      role: "admin",
    });
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO w7_org_role_bindings
         (id, org_id, user_id, role, room_scope_json, status, granted_by, created_at, updated_at)
       VALUES (?, ?, ?, 'billing', '[]', 'active', ?, ?, ?)`,
    )
      .bind(
        `w7rb_${randomHex(12)}`,
        ws.org.id,
        ws.outsiderUser.id,
        ws.org.createdByUserId,
        nowIso,
        nowIso,
      )
      .run();
    const billingGet = await a2a(
      "tasks/get",
      { id: orgLevelId },
      { authorization: `Bearer ${ws.outsiderHumanToken}` },
      w7Env,
    );
    expect(billingGet.status).toBe(403);
    const billingSend = await a2a(
      "message/send",
      { employee_id: ws.memberEmp.id, message: { role: "user", parts: [] } },
      { authorization: `Bearer ${ws.outsiderHumanToken}` },
      w7Env,
    );
    expect(billingSend.status).toBe(403);
  });

  it("Gate E M9/M10/M11/M12: ACP DPoP lease isolation & 64 KiB body limit, AgentDO transient D1 isolation, and TaskDO handoff room membership", async () => {
    const ws = await setupWorkspace("V11 GateE M9");
    const ownerActor = {
      orgId: ws.org.id,
      actorType: "human" as const,
      actorId: ws.org.createdByUserId,
    };
    const peerEmp = await hire(ws.store, ws.org.id, "GateE Lease Peer");
    await ws.orgDo.adoptEmployee({ ...ownerActor, employeeId: peerEmp.id });
    const empRole = await ws.store.getRoleByCode(ws.org.id, "employee");
    await ws.orgDo.assignRole({ ...ownerActor, employeeId: peerEmp.id, roleId: empRole!.id });
    await roomStub(ws.org.id, ws.roomA.id).join({
      ...ownerActor,
      roomId: ws.roomA.id,
      employeeId: peerEmp.id,
    });

    const tStub = taskStub(ws.org.id);
    const t1 = await tStub.execute({
      ...ownerActor,
      idempotencyKey: `ge_t1_${randomHex(6)}`,
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Task 1",
      objective: "Obj 1",
      roomId: ws.roomA.id,
      dependsOn: [],
    });
    const t2 = await tStub.execute({
      ...ownerActor,
      idempotencyKey: `ge_t2_${randomHex(6)}`,
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Task 2",
      objective: "Obj 2",
      roomId: ws.roomA.id,
      dependsOn: [],
    });
    expect(t1.decision).toBe("ALLOW");
    expect(t2.decision).toBe("ALLOW");

    const l1 = await tStub.acquireLease({
      orgId: ws.org.id,
      employeeId: ws.memberEmp.id,
      taskId: t1.taskId!,
      repo: "kumiro/demo",
      paths: ["src/one.ts"],
      idempotencyKey: `ge_l1_${randomHex(6)}`,
    });
    const l2 = await tStub.acquireLease({
      orgId: ws.org.id,
      employeeId: ws.memberEmp.id,
      taskId: t2.taskId!,
      repo: "kumiro/demo",
      paths: ["src/two.ts"],
      idempotencyKey: `ge_l2_${randomHex(6)}`,
    });
    const l3 = await tStub.acquireLease({
      orgId: ws.org.id,
      employeeId: peerEmp.id,
      taskId: t1.taskId!,
      repo: "kumiro/demo",
      paths: ["src/peer.ts"],
      idempotencyKey: `ge_l3_${randomHex(6)}`,
    });
    expect([l1.decision, l2.decision, l3.decision]).toEqual(["ALLOW", "ALLOW", "ALLOW"]);

    // M9: DPoP token bound to (roomA, t1, memberEmp) sees only l1
    const dpopEnv = withEnv({ V7_GATEWAY_ENABLED: "1", V10_PROTOCOL_MESH_ENABLED: "1" });
    const dpopKey = await generateDpopKeyPair();
    const dpopTok = await insertDpopToken({
      orgId: ws.org.id,
      roomId: ws.roomA.id,
      taskId: t1.taskId!,
      employeeId: ws.memberEmp.id,
      issuedByUserId: ws.org.createdByUserId,
      dpopJkt: dpopKey.jkt,
      scopes: ["room.read"],
    });
    const acpUrl = `${BASE_URL}/orgs/${ws.org.id}/acp`;
    const proof = await signDpopProof({
      privateKey: dpopKey.privateKey,
      publicJwk: dpopKey.publicJwk,
      htm: "POST",
      htu: acpUrl,
      accessToken: dpopTok.raw,
    });
    const leaseRes = await worker.fetch(
      new Request(acpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `DPoP ${dpopTok.raw}`,
          dpop: proof,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "fs/list_leases",
          params: { room_id: ws.roomA.id },
        }),
      }),
      dpopEnv,
      dummyCtx,
    );
    expect(leaseRes.status).toBe(200);
    const leaseBody = (await leaseRes.json()) as {
      result: { leases: Array<{ leaseId: string; taskId: string; employeeId: string }> };
    };
    expect(leaseBody.result.leases.map((l) => l.leaseId)).toEqual([l1.lease!.leaseId]);

    // M10: ACP body > 64 KiB returns 413
    const oversizedAcp = await worker.fetch(
      new Request(acpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ws.ownerToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "initialize",
          pad: "x".repeat(70_000),
        }),
      }),
      dpopEnv,
      dummyCtx,
    );
    expect(oversizedAcp.status).toBe(413);

    // M12: TaskDO isHandoff to a non-member of current.room_id returns DENY NOT_MEMBER
    const assigned = await tStub.execute({
      ...ownerActor,
      idempotencyKey: `ge_asg_${randomHex(6)}`,
      command: "assign",
      taskId: t1.taskId!,
      assigneeId: ws.memberEmp.id,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    expect(assigned.decision).toBe("ALLOW");
    const badHandoff = await tStub.execute({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.memberEmp.id,
      idempotencyKey: `ge_ho_bad_${randomHex(6)}`,
      command: "assign",
      taskId: t1.taskId!,
      assigneeId: ws.outsiderEmp.id,
      isHandoff: true,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    expect(badHandoff.decision).toBe("DENY");
    expect(badHandoff.reason).toBe("NOT_MEMBER");

    // M11: transient D1 error on one gateway stream socket does not close it or abort delivery to remaining sockets
    const pat1 = await insertGatewayToken({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.memberEmp.id,
      kind: "bot_pat",
      scopes: ["room.read"],
    });
    const pat2 = await insertGatewayToken({
      orgId: ws.org.id,
      actorType: "employee",
      actorId: ws.memberEmp.id,
      kind: "bot_pat",
      scopes: ["room.read"],
    });
    const streamUrl = `${BASE_URL}/orgs/${ws.org.id}/agents/${ws.memberEmp.id}/stream`;
    const open = (raw: string) =>
      worker.fetch(
        new Request(streamUrl, {
          headers: { Upgrade: "websocket", authorization: `Bearer ${raw}` },
        }),
        withEnv({ V7_GATEWAY_ENABLED: "1" }),
        dummyCtx,
      );
    const res1 = await open(pat1.raw);
    const res2 = await open(pat2.raw);
    expect([res1.status, res2.status]).toEqual([101, 101]);
    const sock1 = res1.webSocket!;
    const sock2 = res2.webSocket!;
    sock1.accept();
    sock2.accept();
    const frames1: Array<{ type: string; data: Record<string, unknown> }> = [];
    const frames2: Array<{ type: string; data: Record<string, unknown> }> = [];
    let sock1Closed = false;
    sock1.addEventListener("message", (ev) =>
      frames1.push(JSON.parse(String(ev.data)) as { type: string; data: Record<string, unknown> }),
    );
    sock2.addEventListener("message", (ev) =>
      frames2.push(JSON.parse(String(ev.data)) as { type: string; data: Record<string, unknown> }),
    );
    sock1.addEventListener("close", () => {
      sock1Closed = true;
    });
    await vi.waitFor(() => {
      expect(frames1.some((f) => f.type === "stream.ready")).toBe(true);
      expect(frames2.some((f) => f.type === "stream.ready")).toBe(true);
    });

    const aStub = agentStub(ws.org.id, ws.memberEmp.id);
    await runInDurableObject(aStub, (instance) => {
      const rec = instance as unknown as {
        checkGatewayStreamAuth: (...args: unknown[]) => Promise<unknown>;
      };
      const orig = rec.checkGatewayStreamAuth.bind(instance);
      rec.checkGatewayStreamAuth = async (...args: unknown[]) => {
        if (args[1] === pat1.id) {
          throw new Error("D1_TRANSIENT");
        }
        return orig(...args);
      };
    });
    await aStub.pushStreamEvent({
      orgId: ws.org.id,
      employeeId: ws.memberEmp.id,
      type: "room.message",
      data: { room_id: ws.roomA.id, body: "after-transient-d1" },
    });
    await vi.waitFor(() =>
      expect(
        frames2.some((f) => f.type === "room.message" && f.data.body === "after-transient-d1"),
      ).toBe(true),
    );
    expect(
      frames1.some((f) => f.type === "room.message" && f.data.body === "after-transient-d1"),
    ).toBe(false);
    expect(sock1Closed).toBe(false);
    sock1.close();
    sock2.close();
  });
});
