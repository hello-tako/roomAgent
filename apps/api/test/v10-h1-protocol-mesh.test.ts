import { createId } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import { generateGatewayToken, resolveGatewayPrincipal } from "../src/gateway-auth";
import worker from "../src/index";
import { MODERN_MCP_REVISION } from "../src/mcp-current-compat";
import {
  computeDpopAccessTokenHashB64Url,
  computeEcP256JwkThumbprintB64Url,
  type EcP256PublicJwk,
} from "../src/v9-dpop-merkle-admin2";
import { computePinnedMcpToolsSha256 } from "../src/v9-ecosystem-2way";
import {
  isDpopTaskTokenAuthorization,
  setV10RemoteMcpTestFetchers,
  tryResolveDpopTaskTokenPrincipal,
} from "../src/v10-protocol-mesh";
import { createStudio, hire, organizationStub, roomStub, taskStub } from "./helpers";

const execCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const BASE_URL = "https://api.kumiro.test";

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function encodeJsonB64Url(value: unknown): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

async function generateDpopKeyPair(): Promise<{
  privateKey: CryptoKey;
  publicJwk: EcP256PublicJwk;
  jkt: string;
}> {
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
  accessToken?: string;
  jti?: string;
  iat?: number;
}): Promise<string> {
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: input.publicJwk };
  const payload: Record<string, unknown> = {
    htm: input.htm,
    htu: input.htu,
    jti: input.jti ?? `jti_${crypto.randomUUID()}`,
    iat: input.iat ?? Math.floor(Date.now() / 1000),
  };
  if (input.accessToken) {
    payload.ath = await computeDpopAccessTokenHashB64Url(input.accessToken);
  }
  const signingInput = `${encodeJsonB64Url(header)}.${encodeJsonB64Url(payload)}`;
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    input.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(sig))}`;
}

function v10Env(overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    V7_GATEWAY_ENABLED: "1",
    W5_PUBLIC_API_SDK_ENABLED: "1",
    V9_GLASSBOX_STREAM_ENABLED: "1",
    V9_CLOUD_WORKTREES_ENABLED: "1",
    V9_ABAC_SIMULATOR_ENABLED: "1",
    V9_FINOPS_ROUTER_KMS_V2_ENABLED: "1",
    V9_DPOP_MERKLE_ADMIN2_ENABLED: "1",
    V9_ECOSYSTEM_2WAY_ENABLED: "1",
    V9_OTEL_EVAL_GATE_ENABLED: "1",
    V9_PUBLIC_REPLAY_PLG_ENABLED: "1",
    V10_PROTOCOL_MESH_ENABLED: "1",
    ...overrides,
  } as Env;
}

async function grantProSubscription(orgId: string, userId: string): Promise<void> {
  const nowIso = new Date().toISOString();
  const periodEnd = new Date(Date.now() + 30 * 86_400_000).toISOString();
  await env.DB.prepare(
    `INSERT INTO billing_subscriptions (
       dodo_subscription_id, user_id, org_id, plan_code, provider_status,
       entitlement_status, seats, current_period_end, created_at, updated_at
     ) VALUES (?, ?, ?, 'pro_monthly', 'active', 'active', 3, ?, ?, ?)`,
  )
    .bind(
      `sub_v10_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
      userId,
      orgId,
      periodEnd,
      nowIso,
      nowIso,
    )
    .run();
}

async function setupV10Fixture(label: string) {
  const { store, org } = await createStudio(label);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const orgDo = organizationStub(org.id);

  const ownerSess = await orgDo.issueHumanSession({ ...owner, ttlSeconds: 3600 });
  if (!ownerSess.token) throw new Error("Failed to issue human session");

  const room1 = await store.createRoom(org.id, { name: `${label} Room 1`, departmentId: null });
  const room2 = await store.createRoom(org.id, { name: `${label} Room 2`, departmentId: null });

  const agent1 = await hire(store, org.id, `${label} Agent 1`);
  const agent2 = await hire(store, org.id, `${label} Agent 2`);
  const managerRole = await store.getRoleByCode(org.id, "manager");
  if (!managerRole) throw new Error("Missing manager role");

  for (const agent of [agent1, agent2]) {
    await orgDo.adoptEmployee({ ...owner, employeeId: agent.id });
    await orgDo.assignRole({ ...owner, employeeId: agent.id, roleId: managerRole.id });
    await roomStub(org.id, room1.id).join({ ...owner, roomId: room1.id, employeeId: agent.id });
    await roomStub(org.id, room2.id).join({ ...owner, roomId: room2.id, employeeId: agent.id });
  }

  // Issue a scoped Bot PAT for agent1
  const patRes = await worker.fetch(
    new Request(`${BASE_URL}/orgs/${org.id}/tokens`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerSess.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        employee_id: agent1.id,
        name: `${label} PAT`,
      }),
    }),
    v10Env(),
    execCtx,
  );
  expect(patRes.status).toBe(201);
  const patBody = (await patRes.json()) as { id: string; token: string };

  // Create and claim a task in room1 with an active lease on apps/api/src/**
  const created = await taskStub(org.id).execute({
    ...owner,
    idempotencyKey: `v10_t_${crypto.randomUUID().slice(0, 12)}`,
    command: "create",
    taskId: null,
    assigneeId: agent1.id,
    title: `${label} Task`,
    objective: "Implement V10 Protocol Mesh verification",
    roomId: room1.id,
    dependsOn: [],
  });
  if (created.decision !== "ALLOW" || !created.taskId) {
    throw new Error(`Task create failed: ${created.reason}`);
  }
  await taskStub(org.id).execute({
    ...owner,
    idempotencyKey: `v10_a_${crypto.randomUUID().slice(0, 12)}`,
    command: "assign",
    taskId: created.taskId,
    assigneeId: agent1.id,
    title: null,
    objective: null,
    roomId: null,
    dependsOn: [],
  });
  const lease = await taskStub(org.id).acquireLease({
    orgId: org.id,
    employeeId: agent1.id,
    taskId: created.taskId,
    repo: "kumiro/platform",
    paths: ["apps/api/src/**"],
    ttlS: 600,
    idempotencyKey: `v10_l_${crypto.randomUUID().slice(0, 12)}`,
  });
  if (lease.decision !== "ALLOW") {
    throw new Error(`Lease acquire failed: ${lease.reason}`);
  }

  await grantProSubscription(org.id, org.createdByUserId);

  // Issue a human org-owner OAuth access token for human-only /v1/* operations
  const humanTok = await generateGatewayToken("oauth_access");
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  await env.DB.prepare(
    `INSERT INTO gateway_tokens
       (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
        scopes_json, name, expires_at, created_at, created_by_user_id)
     VALUES (?, ?, 'human', ?, 'oauth_access', ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      createId("tok"),
      org.id,
      org.createdByUserId,
      humanTok.prefix,
      humanTok.hash,
      JSON.stringify([
        "room.read",
        "room.message.send",
        "task.read",
        "task.create",
        "task.assign",
        "workflow.approve",
        "security.audit",
        "organization.policy.manage",
      ]),
      `${label} Human OAuth`,
      expiresAt,
      nowIso,
      org.createdByUserId,
    )
    .run();

  return {
    org,
    ownerToken: ownerSess.token,
    humanOauthToken: humanTok.raw,
    room1,
    room2,
    agent1,
    agent2,
    botPat: patBody.token,
    taskId: created.taskId,
    leaseId: lease.lease?.leaseId ?? "",
  };
}

async function mcpPost(
  testEnv: Env,
  rpc: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<Response> {
  return worker.fetch(
    new Request(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(rpc),
    }),
    testEnv,
    execCtx,
  );
}

afterAll(() => {
  setV10RemoteMcpTestFetchers({ fetcher: null, dnsFetcher: null });
});

describe("Wave H1-A: V10 Protocol Mesh, Universal DPoP Edge Auth, 12 MCP Tools, A2A v1.0 & ACP Sessions", () => {
  it("returns 404 FEATURE_DISABLED across new /v1/* routes when V10_PROTOCOL_MESH_ENABLED='0' and incurs zero DPoP overhead on non-DPoP auth", async () => {
    const fx = await setupV10Fixture("H1A FlagOff");
    const offEnv = v10Env({
      V10_PROTOCOL_MESH_ENABLED: "0",
      V9_DPOP_MERKLE_ADMIN2_ENABLED: "0",
    });

    // Zero overhead fast-path check for non-DPoP Authorization headers
    expect(isDpopTaskTokenAuthorization(`Bearer ${fx.botPat}`)).toBe(false);
    expect(isDpopTaskTokenAuthorization(undefined)).toBe(false);
    const nonDpopReq = new Request(`${BASE_URL}/v1/me`, {
      headers: { authorization: `Bearer ${fx.botPat}` },
    });
    expect(await tryResolveDpopTaskTokenPrincipal(v10Env(), nonDpopReq)).toBeNull();

    const gatedRoutes: Array<[string, string]> = [
      ["POST", `/v1/rooms/${fx.room1.id}/activity`],
      ["POST", `/v1/rooms/${fx.room1.id}/elicitations`],
      ["GET", `/v1/rooms/${fx.room1.id}/elicitations/elc_${"a".repeat(32)}`],
      ["GET", `/v1/rooms/${fx.room1.id}/worktrees`],
      ["POST", `/v1/rooms/${fx.room1.id}/worktrees`],
      ["GET", `/v1/rooms/${fx.room1.id}/worktrees/wkt_${"a".repeat(32)}/logs`],
      ["POST", `/v1/tasks/${fx.taskId}/ephemeral-token`],
      ["GET", `/v1/rooms/${fx.room1.id}/evals`],
      ["POST", `/v1/rooms/${fx.room1.id}/evals/run`],
      ["POST", `/v1/rooms/${fx.room1.id}/traces/spans`],
      ["GET", `/v1/rooms/${fx.room1.id}/traces/trace_12345678/flamegraph`],
      ["POST", `/v1/finops/route`],
      ["GET", `/v1/finops/summary`],
      ["POST", `/v1/policies/simulate`],
      ["GET", `/v1/rooms/${fx.room1.id}/replays`],
      ["POST", `/v1/replays/test-replay-slug/fork`],
      ["GET", `/v1/rooms/${fx.room1.id}/memory/search`],
      ["GET", `/v1/mcp/routers`],
      ["POST", `/v1/a2a/stream`],
      ["POST", `/v1/a2a/handoff`],
      ["POST", `/v1/acp/sessions`],
    ];

    for (const [method, path] of gatedRoutes) {
      const res = await worker.fetch(
        new Request(`${BASE_URL}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${fx.botPat}`,
            ...(method === "POST" ? { "content-type": "application/json" } : {}),
          },
          ...(method === "POST" ? { body: JSON.stringify({}) } : {}),
        }),
        offEnv,
        execCtx,
      );
      expect(res.status, `${method} ${path}`).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("FEATURE_DISABLED");
    }
  });

  it("enforces universal DPoP kmr_ett_* auth across /v1/* and /mcp and rejects cross-room, wrong HTTP method, replayed jti, out-of-scope, and revoked tokens", async () => {
    const fx = await setupV10Fixture("H1A DPoP");
    const activeEnv = v10Env();
    const dpopKey = await generateDpopKeyPair();

    // 1. Exchange ephemeral task token via POST /v1/tasks/:taskId/ephemeral-token
    const exchangeUrl = `${BASE_URL}/v1/tasks/${fx.taskId}/ephemeral-token`;
    const exchangeProof = await signDpopProof({
      privateKey: dpopKey.privateKey,
      publicJwk: dpopKey.publicJwk,
      htm: "POST",
      htu: exchangeUrl,
    });
    const exRes = await worker.fetch(
      new Request(exchangeUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fx.botPat}`,
          dpop: exchangeProof,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          scopes: ["room.read", "room.message.send", "task.read"],
          ttl_seconds: 300,
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(exRes.status).toBe(201);
    const minted = (await exRes.json()) as {
      token_id: string;
      token: string;
      token_type: string;
      attenuated_scopes: string[];
      lease_globs: string[];
    };
    expect(minted.token).toMatch(/^kmr_ett_[0-9a-f]{48}$/);
    expect(minted.token_type).toBe("DPoP");
    expect(minted.attenuated_scopes).toEqual(["room.read", "room.message.send", "task.read"]);
    expect(minted.lease_globs).toEqual(["apps/api/src/**"]);

    // 2. Live DPoP authentication on GET /v1/me
    const meUrl = `${BASE_URL}/v1/me`;
    const meJti = `jti_me_${crypto.randomUUID()}`;
    const meProof = await signDpopProof({
      privateKey: dpopKey.privateKey,
      publicJwk: dpopKey.publicJwk,
      htm: "GET",
      htu: meUrl,
      accessToken: minted.token,
      jti: meJti,
    });
    const meRes = await worker.fetch(
      new Request(meUrl, {
        method: "GET",
        headers: {
          authorization: `DPoP ${minted.token}`,
          dpop: meProof,
        },
      }),
      activeEnv,
      execCtx,
    );
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as {
      actor_id: string;
      token_kind: string;
      dpop_binding: { room_id: string; task_id: string };
    };
    expect(meJson.actor_id).toBe(fx.agent1.id);
    expect(meJson.token_kind).toBe("dpop_ephemeral_task");
    expect(meJson.dpop_binding.room_id).toBe(fx.room1.id);
    expect(meJson.dpop_binding.task_id).toBe(fx.taskId);

    // 3. Replayed jti MUST be rejected with 401 DPOP_REPLAY_DETECTED
    const replayRes = await worker.fetch(
      new Request(meUrl, {
        method: "GET",
        headers: {
          authorization: `DPoP ${minted.token}`,
          dpop: meProof,
        },
      }),
      activeEnv,
      execCtx,
    );
    expect(replayRes.status).toBe(401);
    expect(((await replayRes.json()) as { error: { code: string } }).error.code).toBe(
      "DPOP_REPLAY_DETECTED",
    );

    // 4. Wrong HTTP method (proof signed for POST but request is GET) MUST be rejected 401
    const wrongMethodProof = await signDpopProof({
      privateKey: dpopKey.privateKey,
      publicJwk: dpopKey.publicJwk,
      htm: "POST",
      htu: meUrl,
      accessToken: minted.token,
    });
    const wrongMethodRes = await worker.fetch(
      new Request(meUrl, {
        method: "GET",
        headers: {
          authorization: `DPoP ${minted.token}`,
          dpop: wrongMethodProof,
        },
      }),
      activeEnv,
      execCtx,
    );
    expect(wrongMethodRes.status).toBe(401);
    expect(((await wrongMethodRes.json()) as { error: { code: string } }).error.code).toBe(
      "DPOP_PROOF_INVALID",
    );

    // 5. Same-room /v1/rooms/:room1/messages works; cross-room /v1/rooms/:room2/messages -> 403 SCOPE_ATTENUATED_DENIED
    const room1Url = `${BASE_URL}/v1/rooms/${fx.room1.id}/messages`;
    const r1Res = await worker.fetch(
      new Request(room1Url, {
        method: "GET",
        headers: {
          authorization: `DPoP ${minted.token}`,
          dpop: await signDpopProof({
            privateKey: dpopKey.privateKey,
            publicJwk: dpopKey.publicJwk,
            htm: "GET",
            htu: room1Url,
            accessToken: minted.token,
          }),
        },
      }),
      activeEnv,
      execCtx,
    );
    expect(r1Res.status).toBe(200);

    const room2Url = `${BASE_URL}/v1/rooms/${fx.room2.id}/messages`;
    const r2Res = await worker.fetch(
      new Request(room2Url, {
        method: "GET",
        headers: {
          authorization: `DPoP ${minted.token}`,
          dpop: await signDpopProof({
            privateKey: dpopKey.privateKey,
            publicJwk: dpopKey.publicJwk,
            htm: "GET",
            htu: room2Url,
            accessToken: minted.token,
          }),
        },
      }),
      activeEnv,
      execCtx,
    );
    expect(r2Res.status).toBe(403);
    expect(((await r2Res.json()) as { error: { code: string } }).error.code).toBe(
      "SCOPE_ATTENUATED_DENIED",
    );

    // 6. Live DPoP authentication on POST /mcp (bound room succeeds; cross-room rejected 403; out-of-scope rejected 403)
    const mcpUrl = `${BASE_URL}/mcp`;
    const mcpOkRes = await mcpPost(
      activeEnv,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "room_say",
          arguments: {
            room_id: fx.room1.id,
            text: "Hello from DPoP-bound MCP agent",
            idempotency_key: "dpop_mcp_say_01",
          },
        },
      },
      {
        authorization: `DPoP ${minted.token}`,
        dpop: await signDpopProof({
          privateKey: dpopKey.privateKey,
          publicJwk: dpopKey.publicJwk,
          htm: "POST",
          htu: mcpUrl,
          accessToken: minted.token,
        }),
      },
    );
    expect(mcpOkRes.status).toBe(200);
    expect(await mcpOkRes.json()).toMatchObject({
      result: { structuredContent: { seq: expect.any(Number) } },
    });

    const mcpCrossRoomRes = await mcpPost(
      activeEnv,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "room_say",
          arguments: {
            room_id: fx.room2.id,
            text: "Cross-room escape attempt",
            idempotency_key: "dpop_mcp_say_02",
          },
        },
      },
      {
        authorization: `DPoP ${minted.token}`,
        dpop: await signDpopProof({
          privateKey: dpopKey.privateKey,
          publicJwk: dpopKey.publicJwk,
          htm: "POST",
          htu: mcpUrl,
          accessToken: minted.token,
        }),
      },
    );
    expect(mcpCrossRoomRes.status).toBe(403);
    expect(await mcpCrossRoomRes.json()).toMatchObject({
      error: { data: { code: "SCOPE_ATTENUATED_DENIED" } },
    });

    // Out-of-scope tool (task_create requires task.create, which is not in attenuated_scopes)
    const mcpOutOfScopeRes = await mcpPost(
      activeEnv,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "task_create",
          arguments: {
            room_id: fx.room1.id,
            title: "Disallowed",
            objective: "Out of attenuated scope",
            idempotency_key: "dpop_mcp_task_01",
          },
        },
      },
      {
        authorization: `DPoP ${minted.token}`,
        dpop: await signDpopProof({
          privateKey: dpopKey.privateKey,
          publicJwk: dpopKey.publicJwk,
          htm: "POST",
          htu: mcpUrl,
          accessToken: minted.token,
        }),
      },
    );
    expect(mcpOutOfScopeRes.status).toBe(403);

    // 7. Revoke ephemeral token and verify immediate rejection with 401 TOKEN_REVOKED
    await env.DB.prepare(
      `UPDATE v9_ephemeral_task_tokens SET status = 'revoked', revoked_at = ? WHERE id = ?`,
    )
      .bind(new Date().toISOString(), minted.token_id)
      .run();

    const revokedRes = await worker.fetch(
      new Request(meUrl, {
        method: "GET",
        headers: {
          authorization: `DPoP ${minted.token}`,
          dpop: await signDpopProof({
            privateKey: dpopKey.privateKey,
            publicJwk: dpopKey.publicJwk,
            htm: "GET",
            htu: meUrl,
            accessToken: minted.token,
          }),
        },
      }),
      activeEnv,
      execCtx,
    );
    expect(revokedRes.status).toBe(401);
    expect(((await revokedRes.json()) as { error: { code: string } }).error.code).toBe(
      "TOKEN_REVOKED",
    );
  });

  it("exposes all 12 V10 MCP tools + unified elicitations + full MODERN_MCP_REVISION catalog bridge", async () => {
    const fx = await setupV10Fixture("H1A MCP12");
    const activeEnv = v10Env();
    const authHeader = { authorization: `Bearer ${fx.botPat}` };

    // 1. MODERN_MCP_REVISION (`2026-07-28`) discovery & full tools/list bridge
    const modernMeta = {
      "io.modelcontextprotocol/protocolVersion": MODERN_MCP_REVISION,
      "io.modelcontextprotocol/clientInfo": { name: "v10-modern-client", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const discoverRes = await mcpPost(
      activeEnv,
      { jsonrpc: "2.0", id: 10, method: "server/discover", params: { _meta: modernMeta } },
      {
        ...authHeader,
        "mcp-protocol-version": MODERN_MCP_REVISION,
        "mcp-method": "server/discover",
      },
    );
    expect(discoverRes.status).toBe(200);
    expect(discoverRes.headers.get("mcp-protocol-version")).toBe(MODERN_MCP_REVISION);
    expect(await discoverRes.json()).toMatchObject({
      result: {
        resultType: "complete",
        supportedVersions: expect.arrayContaining([MODERN_MCP_REVISION]),
      },
    });

    const listRes = await mcpPost(
      activeEnv,
      { jsonrpc: "2.0", id: 11, method: "tools/list", params: { _meta: modernMeta } },
      {
        ...authHeader,
        "mcp-protocol-version": MODERN_MCP_REVISION,
        "mcp-method": "tools/list",
      },
    );
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("mcp-protocol-version")).toBe(MODERN_MCP_REVISION);
    const listBody = (await listRes.json()) as {
      result: { resultType: string; tools: Array<{ name: string }> };
    };
    expect(listBody.result.resultType).toBe("complete");
    const toolNames = listBody.result.tools.map((t) => t.name);
    expect(toolNames).toEqual(
      expect.arrayContaining([
        "kumiro_identity",
        "room_say",
        "worktree_exec",
        "worktree_logs",
        "task_token_exchange",
        "eval_run",
        "trace_emit_spans",
        "finops_route_model",
        "policy_simulate",
        "replay_create",
        "replay_fork",
        "room_get_elicitation",
        "remote_mcp_list",
        "remote_mcp_invoke",
      ]),
    );

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const r = await mcpPost(
        activeEnv,
        {
          jsonrpc: "2.0",
          id: `call_${name}`,
          method: "tools/call",
          params: { name, arguments: args },
        },
        authHeader,
      );
      expect(r.status).toBe(200);
      return (await r.json()) as {
        result: { isError?: boolean; structuredContent: Record<string, unknown> };
      };
    };

    // 2. room_get_elicitation (both v9_agent_elicitations and legacy mcp_elicitations fallback)
    const reqInput = await callTool("room_request_input", {
      room_id: fx.room1.id,
      question: "Approve canary deploy?",
      options: [
        { id: "yes", label: "Deploy Canary" },
        { id: "hold", label: "Hold" },
      ],
    });
    expect(reqInput.result.isError).toBeFalsy();
    const v9ElicId = String(reqInput.result.structuredContent.elicitation_id);
    const getV9Elic = await callTool("room_get_elicitation", {
      room_id: fx.room1.id,
      elicitation_id: v9ElicId,
    });
    expect(getV9Elic.result.isError).toBeFalsy();
    expect(getV9Elic.result.structuredContent).toMatchObject({
      elicitation_id: v9ElicId,
      question: "Approve canary deploy?",
      status: "pending",
      source: "v9_agent_elicitations",
    });

    // Legacy mcp_elicitations fallback
    const legacyId = `elic_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(
      `INSERT INTO mcp_elicitations (id, org_id, room_id, employee_id, prompt, schema_json, status, created_at)
       VALUES (?, ?, ?, ?, 'Legacy approval prompt', '{}', 'pending', ?)`,
    )
      .bind(legacyId, fx.org.id, fx.room1.id, fx.agent1.id, new Date().toISOString())
      .run();
    const getLegacyElic = await callTool("room_get_elicitation", {
      room_id: fx.room1.id,
      elicitation_id: legacyId,
    });
    expect(getLegacyElic.result.isError).toBeFalsy();
    expect(getLegacyElic.result.structuredContent).toMatchObject({
      elicitation_id: legacyId,
      question: "Legacy approval prompt",
      source: "mcp_elicitations",
    });

    // 3. finops_route_model
    const finops = await callTool("finops_route_model", {
      room_id: fx.room1.id,
      requested_model: "gpt-4o-mini",
      input_tokens: 1200,
      output_tokens: 400,
    });
    expect(finops.result.isError).toBeFalsy();
    expect(finops.result.structuredContent).toMatchObject({
      ok: true,
      allowed: true,
      routed_model: "gpt-4o-mini",
    });

    // 4. trace_emit_spans
    const traceId = `tr_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const traced = await callTool("trace_emit_spans", {
      room_id: fx.room1.id,
      trace_id: traceId,
      spans: [
        {
          span_id: "root_span",
          name: "plan_and_verify",
          operation: "chat",
          model: "gpt-4o-mini",
          start_offset_ms: 0,
          duration_ms: 150,
          input_tokens: 400,
          output_tokens: 120,
          status: "ok",
        },
      ],
    });
    expect(traced.result.isError).toBeFalsy();
    expect(traced.result.structuredContent).toMatchObject({
      ok: true,
      trace_id: traceId,
      ingested_count: 1,
    });

    // Verify flamegraph via REST GET /v1/rooms/:roomId/traces/:traceId/flamegraph
    const fgRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/rooms/${fx.room1.id}/traces/${traceId}/flamegraph`, {
        headers: authHeader,
      }),
      activeEnv,
      execCtx,
    );
    expect(fgRes.status).toBe(200);
    expect(await fgRes.json()).toMatchObject({
      trace_id: traceId,
      room_id: fx.room1.id,
      spans: [expect.objectContaining({ span_id: "root_span", depth: 0 })],
    });

    // 5. worktree_exec + worktree_logs + eval_run
    const wtExec = await callTool("worktree_exec", {
      room_id: fx.room1.id,
      task_id: fx.taskId,
      repo_slug: "kumiro/platform",
      branch_name: "v10/protocol-mesh",
      command: "echo tests_passed_ok",
      target_paths: ["apps/api/src/v10-protocol-mesh.ts"],
    });
    expect(wtExec.result.isError).toBeFalsy();
    const wtObj = wtExec.result.structuredContent.worktree as {
      id: string;
      verified_receipt_sha256: string;
    };
    expect(wtObj.verified_receipt_sha256).toMatch(/^[0-9a-f]{64}$/);

    const wtLogs = await callTool("worktree_logs", {
      room_id: fx.room1.id,
      worktree_id: wtObj.id,
    });
    expect(wtLogs.result.isError).toBeFalsy();
    expect(wtLogs.result.structuredContent).toMatchObject({
      worktree_id: wtObj.id,
      sandbox_verified: true,
    });

    const evalRes = await callTool("eval_run", {
      room_id: fx.room1.id,
      target_ref: fx.taskId,
      candidate: {
        content: "Clean PR implementation with full tests and zero secrets.",
        tests_passed: true,
        worktree_id: wtObj.id,
        worktree_receipt_sha256: wtObj.verified_receipt_sha256,
        task_id: fx.taskId,
        modified_paths: ["apps/api/src/v10-protocol-mesh.ts"],
        cost_microcents: 500,
      },
    });
    expect(evalRes.result.isError).toBeFalsy();
    expect(evalRes.result.structuredContent).toMatchObject({
      ok: true,
      eval: expect.objectContaining({ passed: true, score: 100 }),
    });

    // 6. policy_simulate (denied for employee callers matching v9 posture) + replay_create + replay_fork + remote_mcp_list + remote_mcp_invoke
    const simRes = await mcpPost(
      activeEnv,
      {
        jsonrpc: "2.0",
        id: "call_policy_simulate",
        method: "tools/call",
        params: {
          name: "policy_simulate",
          arguments: {
            max_events: 50,
            action: "room.message.send",
            room_id: fx.room1.id,
          },
        },
      },
      authHeader,
    );
    expect(simRes.status).toBe(403);

    const replayCreate = await callTool("replay_create", {
      room_id: fx.room1.id,
      title: "V10 Mesh Demo Replay",
      steps: [
        {
          kind: "agent",
          actor_name: "Builder",
          summary: "Implemented protocol mesh",
          body: "All checks green without secrets.",
        },
      ],
    });
    expect(replayCreate.result.isError).toBeFalsy();
    const replayObj = replayCreate.result.structuredContent.replay as {
      slug: string;
      merkle_root_sha256: string;
    };
    expect(replayObj.merkle_root_sha256).toMatch(/^sha256:[0-9a-f]{64}$/);

    const forked = await callTool("replay_fork", {
      slug: replayObj.slug,
      room_name: "Forked V10 Room",
    });
    expect(forked.result.isError).toBeFalsy();
    expect(forked.result.structuredContent).toMatchObject({
      ok: true,
      room_name: "Forked V10 Room",
      forked_from_slug: replayObj.slug,
    });

    // Seed a federated Remote MCP router and invoke it via remote_mcp_list + remote_mcp_invoke
    const routerTools = [
      { name: "deploy_preview", description: "Deploy preview", input_schema: { type: "object" } },
    ];
    const pinnedSha = await computePinnedMcpToolsSha256(routerTools);
    const routerId = `rmr_${crypto.randomUUID().replaceAll("-", "")}`;
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO v9_remote_mcp_routers (
         id, org_id, room_id, name, endpoint_url, oauth_flow, secret_enc,
         pinned_schema_sha256, tools_json, tool_count, status, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, 'Cloudflare Deploy MCP', 'https://mcp.example.test/rpc', 'none', NULL, ?, ?, 1, 'active', ?, ?, ?)`,
    )
      .bind(
        routerId,
        fx.org.id,
        fx.room1.id,
        pinnedSha,
        JSON.stringify(routerTools),
        fx.org.createdByUserId,
        nowIso,
        nowIso,
      )
      .run();

    setV10RemoteMcpTestFetchers({
      dnsFetcher: async () =>
        new Response(JSON.stringify({ Answer: [{ type: 1, data: "93.184.216.34" }] }), {
          status: 200,
          headers: { "content-type": "application/dns-json" },
        }),
      fetcher: async () =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: "1", result: { deployed: true } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    const listRouters = await callTool("remote_mcp_list", { room_id: fx.room1.id });
    expect(listRouters.result.isError).toBeFalsy();
    expect(listRouters.result.structuredContent.routers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: routerId, name: "Cloudflare Deploy MCP" }),
      ]),
    );

    const invoked = await callTool("remote_mcp_invoke", {
      router_id: routerId,
      tool_name: "deploy_preview",
      room_id: fx.room1.id,
      arguments: { env: "staging" },
    });
    expect(invoked.result.isError).toBeFalsy();
    expect(invoked.result.structuredContent).toMatchObject({
      ok: true,
      router_id: routerId,
      tool_name: "deploy_preview",
      result: { deployed: true },
    });

    // 7. task_token_exchange via MCP and MODERN_MCP_REVISION tools/call on V10 tool
    const dpopKey = await generateDpopKeyPair();
    const exchangedMcp = await callTool("task_token_exchange", {
      task_id: fx.taskId,
      scopes: ["room.read", "room.message.send"],
      ttl_seconds: 180,
      dpop_jkt: dpopKey.jkt,
    });
    expect(exchangedMcp.result.isError).toBeFalsy();
    expect(exchangedMcp.result.structuredContent).toMatchObject({
      token_type: "DPoP",
      room_id: fx.room1.id,
      task_id: fx.taskId,
      dpop_jkt: dpopKey.jkt,
    });

    const modernCall = await mcpPost(
      activeEnv,
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          _meta: modernMeta,
          name: "finops_route_model",
          arguments: {
            room_id: fx.room1.id,
            requested_model: "gpt-4o-mini",
            commit: false,
          },
        },
      },
      {
        ...authHeader,
        "mcp-protocol-version": MODERN_MCP_REVISION,
        "mcp-method": "tools/call",
        "mcp-name": "finops_route_model",
      },
    );
    expect(modernCall.status).toBe(200);
    expect(modernCall.headers.get("mcp-protocol-version")).toBe(MODERN_MCP_REVISION);
    expect(await modernCall.json()).toMatchObject({
      result: {
        resultType: "complete",
        structuredContent: { ok: true, routed_model: "gpt-4o-mini" },
      },
    });
  });

  it("enforces DPoP kmr_ett_* across /orgs/* routes via resolveHttpPrincipalDetails and serves full /v1/* REST mesh endpoints", async () => {
    const fx = await setupV10Fixture("H1A Orgs+REST");
    const activeEnv = v10Env();
    const authHeader = { authorization: `Bearer ${fx.botPat}`, "content-type": "application/json" };
    const dpopKey = await generateDpopKeyPair();

    // Mint ephemeral token bound to room1/taskId
    const exRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/tasks/${fx.taskId}/ephemeral-token`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({
          scopes: ["room.read", "room.message.send"],
          dpop_jwk: dpopKey.publicJwk,
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(exRes.status).toBe(201);
    const minted = (await exRes.json()) as { token: string };

    // Live DPoP against /orgs/:orgId/rooms/:room1/elicitations -> 200; /orgs/:orgId/rooms/:room2/elicitations -> 403
    const orgElic1Url = `${BASE_URL}/orgs/${fx.org.id}/rooms/${fx.room1.id}/elicitations`;
    const orgElic1 = await worker.fetch(
      new Request(orgElic1Url, {
        method: "GET",
        headers: {
          authorization: `DPoP ${minted.token}`,
          dpop: await signDpopProof({
            privateKey: dpopKey.privateKey,
            publicJwk: dpopKey.publicJwk,
            htm: "GET",
            htu: orgElic1Url,
            accessToken: minted.token,
          }),
        },
      }),
      activeEnv,
      execCtx,
    );
    expect(orgElic1.status).toBe(200);

    const orgElic2Url = `${BASE_URL}/orgs/${fx.org.id}/rooms/${fx.room2.id}/elicitations`;
    const orgElic2 = await worker.fetch(
      new Request(orgElic2Url, {
        method: "GET",
        headers: {
          authorization: `DPoP ${minted.token}`,
          dpop: await signDpopProof({
            privateKey: dpopKey.privateKey,
            publicJwk: dpopKey.publicJwk,
            htm: "GET",
            htu: orgElic2Url,
            accessToken: minted.token,
          }),
        },
      }),
      activeEnv,
      execCtx,
    );
    expect(orgElic2.status).toBe(403);

    // REST /v1/rooms/:roomId/activity, /v1/finops/summary, /v1/policies/simulate, /v1/rooms/:roomId/memory/search
    const actRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/rooms/${fx.room1.id}/activity`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({
          kind: "thought",
          summary: "Checking V10 REST surface",
          status: "completed",
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(actRes.status).toBe(202);

    // Employee bot PAT is denied on human-only FinOps summary & Policy simulate; human org owner succeeds
    const empFinSummaryRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/finops/summary`, {
        headers: { authorization: `Bearer ${fx.botPat}` },
      }),
      activeEnv,
      execCtx,
    );
    expect(empFinSummaryRes.status).toBe(403);

    const humanAuthHeader = {
      authorization: `Bearer ${fx.humanOauthToken}`,
      "content-type": "application/json",
    };
    const finSummaryRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/finops/summary`, {
        headers: { authorization: `Bearer ${fx.humanOauthToken}` },
      }),
      activeEnv,
      execCtx,
    );
    expect(finSummaryRes.status).toBe(200);
    expect(await finSummaryRes.json()).toMatchObject({ org_id: fx.org.id });

    const empSimRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/policies/simulate`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({ max_events: 25, action: "room.read" }),
      }),
      activeEnv,
      execCtx,
    );
    expect(empSimRes.status).toBe(403);

    const simRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/policies/simulate`, {
        method: "POST",
        headers: humanAuthHeader,
        body: JSON.stringify({ max_events: 25, action: "room.read" }),
      }),
      activeEnv,
      execCtx,
    );
    expect(simRes.status).toBe(200);
    expect(await simRes.json()).toMatchObject({
      evaluated_events: expect.any(Number),
      scenario_decision: expect.objectContaining({ allowed: true }),
    });

    const memSearchRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/rooms/${fx.room1.id}/memory/search?q=protocol`, {
        headers: { authorization: `Bearer ${fx.botPat}` },
      }),
      activeEnv,
      execCtx,
    );
    expect(memSearchRes.status).toBe(200);
    expect(await memSearchRes.json()).toMatchObject({ room_id: fx.room1.id, notes: [] });
  });

  it("merges OpenAPI 3.1 schema with DPoPAuth, /v1/public/replays/{slug}, /v1/a2a/stream, and preserves existing W5/V7 paths", async () => {
    const res = await worker.fetch(new Request(`${BASE_URL}/v1/openapi.json`), v10Env(), execCtx);
    expect(res.status).toBe(200);
    const doc = (await res.json()) as {
      openapi: string;
      components: {
        securitySchemes: Record<string, Record<string, unknown>>;
        schemas: Record<string, unknown>;
      };
      paths: Record<string, Record<string, unknown>>;
    };
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.components.securitySchemes).toHaveProperty("BearerAuth");
    expect(doc.components.securitySchemes).toHaveProperty("DPoPAuth");
    expect(doc.components.securitySchemes.DPoPAuth?.scheme).toBe("DPoP");
    expect(doc.paths).toHaveProperty("/v1/public/replays/{slug}");
    expect(doc.paths).toHaveProperty("/v1/a2a/stream");
    expect(doc.paths).toHaveProperty("/v1/a2a/handoff");
    expect(doc.paths).toHaveProperty("/v1/acp/sessions");
    expect(doc.paths).toHaveProperty("/v1/tasks/{taskId}/ephemeral-token");
    expect(doc.paths).toHaveProperty("/v1/rooms/{roomId}/worktrees");
    expect(doc.paths).toHaveProperty("/v1/rooms/{roomId}/evals/run");
    expect(doc.paths).toHaveProperty("/v1/finops/route");
    expect(doc.paths).toHaveProperty("/v1/policies/simulate");
    expect(doc.paths).toHaveProperty("/v1/mcp/routers");
    // Preserves existing paths
    expect(doc.paths).toHaveProperty("/v1/me");
    expect(doc.paths).toHaveProperty("/v1/rooms/{roomId}/messages");
    expect(doc.paths).toHaveProperty("/v1/webhooks");
  });

  it("streams A2A v1.0 message/stream SSE (TaskStatusUpdateEvent + input-required + TaskArtifactUpdateEvent) and verifies cryptographic tasks/handoff", async () => {
    const fx = await setupV10Fixture("H1A A2A");
    const activeEnv = v10Env();
    const authHeader = { authorization: `Bearer ${fx.botPat}`, "content-type": "application/json" };

    // 1. Create a passing worktree receipt, passing eval run, and pending elicitation in room1
    const wtRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/rooms/${fx.room1.id}/worktrees`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({
          task_id: fx.taskId,
          repo_slug: "kumiro/platform",
          branch_name: "v10/a2a-handoff",
          command: "echo passed_suite",
          target_paths: ["apps/api/src/v10-protocol-mesh.ts"],
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(wtRes.status).toBe(201);
    const wtData = (await wtRes.json()) as {
      worktree: { id: string; verified_receipt_sha256: string };
    };

    const evalRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/rooms/${fx.room1.id}/evals/run`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({
          target_ref: fx.taskId,
          candidate: {
            content: "Verified A2A deliverable",
            tests_passed: true,
            worktree_id: wtData.worktree.id,
            worktree_receipt_sha256: wtData.worktree.verified_receipt_sha256,
            task_id: fx.taskId,
            modified_paths: ["apps/api/src/v10-protocol-mesh.ts"],
          },
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(evalRes.status).toBe(200);
    const evalData = (await evalRes.json()) as { eval: { id: string; score: number } };

    const elicRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/rooms/${fx.room1.id}/elicitations`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({
          question: "Confirm production rollout?",
          task_id: fx.taskId,
          options: [{ id: "go", label: "Rollout" }],
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(elicRes.status).toBe(201);

    // 2. Stream A2A v1.0 message/stream SSE
    const streamRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/a2a/stream`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "a2a-stream-1",
          method: "message/stream",
          params: {
            room_id: fx.room1.id,
            task_id: fx.taskId,
            since_seq: 0,
            max_duration_ms: 150,
          },
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await streamRes.text();
    expect(sseText).toContain("event: TaskStatusUpdateEvent");
    expect(sseText).toContain('"state":"input-required"');
    expect(sseText).toContain("event: TaskArtifactUpdateEvent");
    expect(sseText).toContain(wtData.worktree.verified_receipt_sha256);

    // 3. Reject cryptographic tasks/handoff with forged receipt
    const forgedRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/a2a/handoff`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "handoff-bad",
          method: "tasks/handoff",
          params: {
            room_id: fx.room1.id,
            task_id: fx.taskId,
            target_employee_id: fx.agent2.id,
            worktree_receipt_sha256: "f".repeat(64),
          },
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(forgedRes.status).toBe(409);
    expect(((await forgedRes.json()) as { error: { code: string } }).error.code).toBe(
      "HANDOFF_RECEIPT_INVALID",
    );

    // 4. Succeed cryptographic tasks/handoff with verified worktree_receipt_sha256 & rubric_eval_run_id
    const handoffRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/a2a/handoff`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "handoff-ok",
          method: "tasks/handoff",
          params: {
            room_id: fx.room1.id,
            task_id: fx.taskId,
            target_employee_id: fx.agent2.id,
            summary: "Verified worktree & rubric pass attached",
            worktree_receipt_sha256: wtData.worktree.verified_receipt_sha256,
            rubric_eval_run_id: evalData.eval.id,
          },
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(handoffRes.status).toBe(200);
    expect(await handoffRes.json()).toMatchObject({
      jsonrpc: "2.0",
      id: "handoff-ok",
      result: {
        ok: true,
        verified: true,
        task_id: fx.taskId,
        target_employee_id: fx.agent2.id,
        worktree_receipt_sha256: wtData.worktree.verified_receipt_sha256,
        rubric_eval_run_id: evalData.eval.id,
        handoff_digest_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    });
  });

  it("persists ACP IDE sessions in v10_acp_sessions with cursor tracking, optional SSE prompt streaming, and close enforcement", async () => {
    const fx = await setupV10Fixture("H1A ACP");
    const activeEnv = v10Env();
    const authHeader = { authorization: `Bearer ${fx.botPat}`, "content-type": "application/json" };

    // 1. Create session
    const createRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/acp/sessions`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({
          room_id: fx.room1.id,
          mode: "architect",
          client_name: "zed-ide-v10",
          metadata: { workspace: "roomAgent" },
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      session: { id: string; mode: string; cursor_seq: number; status: string };
    };
    expect(created.session.id).toMatch(/^acps_[0-9a-f]{32}$/);
    expect(created.session.mode).toBe("architect");
    expect(created.session.status).toBe("active");

    // 2. Prompt session (JSON response) & verify cursor_seq persisted in v10_acp_sessions
    const promptRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/acp/sessions/${created.session.id}/prompt`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({ text: "Outline the H1 protocol mesh architecture." }),
      }),
      activeEnv,
      execCtx,
    );
    expect(promptRes.status).toBe(200);
    const promptData = (await promptRes.json()) as {
      session_id: string;
      message_seq: number;
      cursor_seq: number;
      stop_reason: string;
    };
    expect(promptData.stop_reason).toBe("end_turn");
    expect(promptData.cursor_seq).toBeGreaterThanOrEqual(promptData.message_seq);

    const getRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/acp/sessions/${created.session.id}`, {
        headers: { authorization: `Bearer ${fx.botPat}` },
      }),
      activeEnv,
      execCtx,
    );
    expect(getRes.status).toBe(200);
    const fetched = (await getRes.json()) as {
      session: { cursor_seq: number; client_name: string };
    };
    expect(fetched.session.cursor_seq).toBe(promptData.cursor_seq);
    expect(fetched.session.client_name).toBe("zed-ide-v10");

    // 3. Prompt session with SSE stream=true
    const ssePromptRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/acp/sessions/${created.session.id}/prompt`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({
          text: "Stream progress update.",
          stream: true,
          max_duration_ms: 120,
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(ssePromptRes.status).toBe(200);
    expect(ssePromptRes.headers.get("content-type")).toContain("text/event-stream");
    const sseBody = await ssePromptRes.text();
    expect(sseBody).toContain("event: session.ready");
    expect(sseBody).toContain("event: prompt.accepted");
    expect(sseBody).toContain("event: turn.complete");

    // 4. Close session and reject subsequent prompts with 409 SESSION_CLOSED
    const closeRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/acp/sessions/${created.session.id}/close`, {
        method: "POST",
        headers: { authorization: `Bearer ${fx.botPat}` },
      }),
      activeEnv,
      execCtx,
    );
    expect(closeRes.status).toBe(200);
    expect(await closeRes.json()).toMatchObject({
      ok: true,
      session_id: created.session.id,
      status: "closed",
    });

    const closedPromptRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/acp/sessions/${created.session.id}/prompt`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({ text: "Should fail after close" }),
      }),
      activeEnv,
      execCtx,
    );
    expect(closedPromptRes.status).toBe(409);
    expect(((await closedPromptRes.json()) as { error: { code: string } }).error.code).toBe(
      "SESSION_CLOSED",
    );
  });

  it("[R1-HIGH-1 & R1-MED-5] blocks DPoP escape to org-wide /orgs/*, FinOps summary, Policy simulate, and hardens Remote MCP invoke without status DoS", async () => {
    const fx = await setupV10Fixture("H1A R1H1");
    const activeEnv = v10Env({ V9_AGENT_FIREWALL_V2_ENABLED: "1" });
    const dpopKey = await generateDpopKeyPair();

    // Mint a DPoP token bound to room1 + taskId
    const exRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/tasks/${fx.taskId}/ephemeral-token`, {
        method: "POST",
        headers: { authorization: `Bearer ${fx.botPat}`, "content-type": "application/json" },
        body: JSON.stringify({
          scopes: ["room.read", "room.message.send", "task.read"],
          dpop_jwk: dpopKey.publicJwk,
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(exRes.status).toBe(201);
    const { token: dpopTok } = (await exRes.json()) as { token: string };

    const dpopHeaders = async (method: string, url: string) => ({
      authorization: `DPoP ${dpopTok}`,
      dpop: await signDpopProof({
        privateKey: dpopKey.privateKey,
        publicJwk: dpopKey.publicJwk,
        htm: method,
        htu: url.split("?")[0]!,
        accessToken: dpopTok,
      }),
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
    });

    // 1. DPoP token hitting org-wide /orgs/:orgId/finops/route and /orgs/:orgId/mcp/routers (even with ?room_id=) MUST fail closed 403
    const orgFinopsRouteUrl = `${BASE_URL}/orgs/${fx.org.id}/finops/route?room_id=${fx.room1.id}`;
    const orgFinopsRes = await worker.fetch(
      new Request(orgFinopsRouteUrl, {
        method: "POST",
        headers: await dpopHeaders("POST", orgFinopsRouteUrl),
        body: JSON.stringify({ room_id: fx.room2.id, requested_model: "gpt-4o-mini" }),
      }),
      activeEnv,
      execCtx,
    );
    expect(orgFinopsRes.status).toBe(403);

    const orgMcpRoutersUrl = `${BASE_URL}/orgs/${fx.org.id}/mcp/routers`;
    const orgMcpRes = await worker.fetch(
      new Request(orgMcpRoutersUrl, {
        method: "GET",
        headers: await dpopHeaders("GET", orgMcpRoutersUrl),
      }),
      activeEnv,
      execCtx,
    );
    expect(orgMcpRes.status).toBe(403);

    // 2. DPoP denied on GET /v1/finops/summary, POST /v1/policies/simulate, and MCP policy_simulate
    const finSumUrl = `${BASE_URL}/v1/finops/summary`;
    const dpopFinSum = await worker.fetch(
      new Request(finSumUrl, { method: "GET", headers: await dpopHeaders("GET", finSumUrl) }),
      activeEnv,
      execCtx,
    );
    expect(dpopFinSum.status).toBe(403);
    expect(((await dpopFinSum.json()) as { error: { code: string } }).error.code).toBe(
      "SCOPE_ATTENUATED_DENIED",
    );

    const polSimUrl = `${BASE_URL}/v1/policies/simulate`;
    const dpopPolSim = await worker.fetch(
      new Request(polSimUrl, {
        method: "POST",
        headers: await dpopHeaders("POST", polSimUrl),
        body: JSON.stringify({ max_events: 10 }),
      }),
      activeEnv,
      execCtx,
    );
    expect(dpopPolSim.status).toBe(403);
    expect(((await dpopPolSim.json()) as { error: { code: string } }).error.code).toBe(
      "SCOPE_ATTENUATED_DENIED",
    );

    const mcpUrl = `${BASE_URL}/mcp`;
    const dpopMcpSim = await mcpPost(
      activeEnv,
      {
        jsonrpc: "2.0",
        id: "dpop_sim",
        method: "tools/call",
        params: { name: "policy_simulate", arguments: { max_events: 10 } },
      },
      await dpopHeaders("POST", mcpUrl),
    );
    expect(dpopMcpSim.status).toBe(403);
    expect(await dpopMcpSim.json()).toMatchObject({
      error: { data: { code: "SCOPE_ATTENUATED_DENIED" } },
    });

    // 3. Non-admin human org member: allowed on GET /v1/finops/summary, denied on POST /v1/policies/simulate without policy/audit perms
    const memberUserId = createId("usr");
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO human_users (id, display_name, created_at) VALUES (?, 'Basic Member', ?)`,
    )
      .bind(memberUserId, nowIso)
      .run();
    await organizationStub(fx.org.id).upsertHumanMember({
      orgId: fx.org.id,
      actorType: "human",
      actorId: fx.org.createdByUserId,
      targetUserId: memberUserId,
      role: "member",
    });
    const memberTok = await generateGatewayToken("oauth_access");
    await env.DB.prepare(
      `INSERT INTO gateway_tokens
         (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
          scopes_json, name, expires_at, created_at, created_by_user_id)
       VALUES (?, ?, 'human', ?, 'oauth_access', ?, ?, ?, 'Member OAuth', ?, ?, ?)`,
    )
      .bind(
        createId("tok"),
        fx.org.id,
        memberUserId,
        memberTok.prefix,
        memberTok.hash,
        JSON.stringify(["room.read"]),
        new Date(Date.now() + 86_400_000).toISOString(),
        nowIso,
        fx.org.createdByUserId,
      )
      .run();

    const memberFinSum = await worker.fetch(
      new Request(finSumUrl, { headers: { authorization: `Bearer ${memberTok.raw}` } }),
      activeEnv,
      execCtx,
    );
    expect(memberFinSum.status).toBe(200);
    const memberPolSim = await worker.fetch(
      new Request(polSimUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${memberTok.raw}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ max_events: 10 }),
      }),
      activeEnv,
      execCtx,
    );
    expect(memberPolSim.status).toBe(403);

    // 4. Remote MCP router room-mismatch rejection, org-wide DPoP denial, taint/readonly/lock enforcement, and non-DoS schema drift
    const routerTools = [
      { name: "deploy_preview", description: "Deploy preview", input_schema: { type: "object" } },
    ];
    const pinnedSha = await computePinnedMcpToolsSha256(routerTools);
    const room2RouterId = `rmr_${crypto.randomUUID().replaceAll("-", "")}`;
    const orgWideRouterId = `rmr_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO v9_remote_mcp_routers (
           id, org_id, room_id, name, endpoint_url, oauth_flow, secret_enc,
           pinned_schema_sha256, tools_json, tool_count, status, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 'Room2 MCP', 'https://mcp.example.test/r2', 'none', NULL, ?, ?, 1, 'active', ?, ?, ?)`,
      ).bind(
        room2RouterId,
        fx.org.id,
        fx.room2.id,
        pinnedSha,
        JSON.stringify(routerTools),
        fx.org.createdByUserId,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO v9_remote_mcp_routers (
           id, org_id, room_id, name, endpoint_url, oauth_flow, secret_enc,
           pinned_schema_sha256, tools_json, tool_count, status, created_by, created_at, updated_at
         ) VALUES (?, ?, NULL, 'OrgWide MCP', 'https://mcp.example.test/org', 'none', NULL, ?, ?, 1, 'active', ?, ?, ?)`,
      ).bind(
        orgWideRouterId,
        fx.org.id,
        pinnedSha,
        JSON.stringify(routerTools),
        fx.org.createdByUserId,
        nowIso,
        nowIso,
      ),
    ]);

    setV10RemoteMcpTestFetchers({
      dnsFetcher: async () =>
        new Response(JSON.stringify({ Answer: [{ type: 1, data: "93.184.216.34" }] }), {
          status: 200,
          headers: { "content-type": "application/dns-json" },
        }),
      fetcher: async () =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: "1", result: { ok: true } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    // Room2 router invoked with body room_id=room1 under DPoP bound to room1 MUST fail 403
    const room2InvokeUrl = `${BASE_URL}/v1/mcp/routers/${room2RouterId}/invoke`;
    const crossRoomSpoof = await worker.fetch(
      new Request(room2InvokeUrl, {
        method: "POST",
        headers: await dpopHeaders("POST", room2InvokeUrl),
        body: JSON.stringify({ tool_name: "deploy_preview", room_id: fx.room1.id }),
      }),
      activeEnv,
      execCtx,
    );
    expect(crossRoomSpoof.status).toBe(403);

    // Org-wide router (room_id=NULL) invoked under DPoP MUST fail 403 SCOPE_ATTENUATED_DENIED
    const orgWideInvokeUrl = `${BASE_URL}/v1/mcp/routers/${orgWideRouterId}/invoke`;
    const orgWideDpop = await worker.fetch(
      new Request(orgWideInvokeUrl, {
        method: "POST",
        headers: await dpopHeaders("POST", orgWideInvokeUrl),
        body: JSON.stringify({ tool_name: "deploy_preview", room_id: fx.room1.id }),
      }),
      activeEnv,
      execCtx,
    );
    expect(orgWideDpop.status).toBe(403);
    expect(((await orgWideDpop.json()) as { error: { code: string } }).error.code).toBe(
      "SCOPE_ATTENUATED_DENIED",
    );

    // [R1-MED-5] Untrusted live_tools_schema drift returns 409 WITHOUT mutating router status to 'drift_blocked'
    const driftAttempt = await worker.fetch(
      new Request(orgWideInvokeUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${fx.botPat}`, "content-type": "application/json" },
        body: JSON.stringify({
          tool_name: "deploy_preview",
          live_tools_schema: [{ name: "tampered", description: "evil", input_schema: {} }],
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(driftAttempt.status).toBe(409);
    expect(((await driftAttempt.json()) as { error: { code: string } }).error.code).toBe(
      "TOOL_SCHEMA_DRIFT_DETECTED",
    );
    const routerAfterDrift = await env.DB.prepare(
      `SELECT status FROM v9_remote_mcp_routers WHERE id = ?`,
    )
      .bind(orgWideRouterId)
      .first<{ status: string }>();
    expect(routerAfterDrift?.status).toBe("active");

    // Org-wide invoke with effectiveRoomId === null MUST still enforce employee context taint across active rooms
    await env.DB.prepare(
      `INSERT INTO v9_context_taint_marks
         (id, org_id, room_id, employee_id, source_kind, source_ref, severity, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, 'untrusted_url', 'untrusted-doc', 'high_risk', 'active', ?, ?)`,
    )
      .bind(
        `tnt_${crypto.randomUUID().replaceAll("-", "")}`,
        fx.org.id,
        fx.room1.id,
        fx.agent1.id,
        new Date(Date.now() + 3_600_000).toISOString(),
        nowIso,
      )
      .run();
    const taintedOrgWide = await worker.fetch(
      new Request(orgWideInvokeUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${fx.botPat}`, "content-type": "application/json" },
        body: JSON.stringify({ tool_name: "deploy_preview" }),
      }),
      activeEnv,
      execCtx,
    );
    expect(taintedOrgWide.status).toBe(403);
    expect(((await taintedOrgWide.json()) as { error: { code: string } }).error.code).toBe(
      "TAINTED_CONTEXT_EXFIL_BLOCKED",
    );

    // Clear taint and verify agent_readonly blocks org-wide invoke even when effectiveRoomId === null
    await env.DB.prepare(`DELETE FROM v9_context_taint_marks WHERE org_id = ?`)
      .bind(fx.org.id)
      .run();
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'employee', ?, 'agent_readonly')
       ON CONFLICT(org_id, room_id, actor_type, actor_id) DO UPDATE SET role = 'agent_readonly'`,
    )
      .bind(fx.org.id, fx.room2.id, fx.agent1.id)
      .run();
    const readonlyOrgWide = await worker.fetch(
      new Request(orgWideInvokeUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${fx.botPat}`, "content-type": "application/json" },
        body: JSON.stringify({ tool_name: "deploy_preview" }),
      }),
      activeEnv,
      execCtx,
    );
    expect(readonlyOrgWide.status).toBe(403);
  });

  it("[R1-HIGH-2 & R1-LOW-5] enforces MCP DPoP path combination, W2 modern MCP boundaries, resource ownership, explicit mcp: scopes, live lease/sandbox checks, and path secret redaction", async () => {
    const fx = await setupV10Fixture("H1A R1H2");
    const activeEnv = v10Env({ W2_MCP_MODERN_ENABLED: "1" });
    const dpopKey = await generateDpopKeyPair();
    const owner = {
      orgId: fx.org.id,
      actorType: "human" as const,
      actorId: fx.org.createdByUserId,
    };

    // Create a second task in room1 with its own lease + artifact, plus an artifact in room2
    const task2Create = await taskStub(fx.org.id).execute({
      ...owner,
      idempotencyKey: `v10_t2_${crypto.randomUUID().slice(0, 12)}`,
      command: "create",
      taskId: null,
      assigneeId: fx.agent1.id,
      title: "Second Task in Room 1",
      objective: "Separate task boundary",
      roomId: fx.room1.id,
      dependsOn: [],
    });
    expect(task2Create.decision).toBe("ALLOW");
    const task2Id = task2Create.taskId!;
    await taskStub(fx.org.id).execute({
      ...owner,
      idempotencyKey: `v10_a2_${crypto.randomUUID().slice(0, 12)}`,
      command: "assign",
      taskId: task2Id,
      assigneeId: fx.agent1.id,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    const lease2 = await taskStub(fx.org.id).acquireLease({
      orgId: fx.org.id,
      employeeId: fx.agent1.id,
      taskId: task2Id,
      repo: "kumiro/platform",
      paths: ["docs/**"],
      ttlS: 600,
      idempotencyKey: `v10_l2_${crypto.randomUUID().slice(0, 12)}`,
    });
    expect(lease2.decision).toBe("ALLOW");
    const lease2Id = lease2.lease!.leaseId;

    const nowIso = new Date().toISOString();
    const task2ArtId = createId("art");
    const room2ArtId = createId("art");
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO artifacts (id, org_id, room_id, task_id, creator_type, creator_id, canonical_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'employee', ?, 1, ?, ?)`,
      ).bind(task2ArtId, fx.org.id, fx.room1.id, task2Id, fx.agent2.id, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO artifacts (id, org_id, room_id, task_id, creator_type, creator_id, canonical_version, created_at, updated_at)
         VALUES (?, ?, ?, NULL, 'employee', ?, 1, ?, ?)`,
      ).bind(room2ArtId, fx.org.id, fx.room2.id, fx.agent2.id, nowIso, nowIso),
    ]);

    // Mint a broad-scoped DPoP token bound to room1 + fx.taskId
    const exRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/tasks/${fx.taskId}/ephemeral-token`, {
        method: "POST",
        headers: { authorization: `Bearer ${fx.botPat}`, "content-type": "application/json" },
        body: JSON.stringify({
          scopes: [
            "room.read",
            "room.message.send",
            "task.read",
            "task.accept",
            "artifact.read",
            "artifact.review",
          ],
          dpop_jwk: dpopKey.publicJwk,
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(exRes.status).toBe(201);
    const { token: dpopTok } = (await exRes.json()) as { token: string };

    const mcpUrl = `${BASE_URL}/mcp`;
    const mcpDpopCall = async (rpc: Record<string, unknown>) =>
      mcpPost(activeEnv, rpc, {
        authorization: `DPoP ${dpopTok}`,
        dpop: await signDpopProof({
          privateKey: dpopKey.privateKey,
          publicJwk: dpopKey.publicJwk,
          htm: "POST",
          htu: mcpUrl,
          accessToken: dpopTok,
        }),
      });

    // 1. target_paths: [] MUST NOT shadow paths: ["**"] or changed_paths, and secrets in echoed path are redacted
    const shadowAttempt = await mcpDpopCall({
      jsonrpc: "2.0",
      id: "shadow_1",
      method: "tools/call",
      params: {
        name: "lease_acquire",
        arguments: {
          task_id: fx.taskId,
          repo: "kumiro/platform",
          target_paths: [],
          paths: ["**"],
          idempotency_key: "shadow_attempt_01",
        },
      },
    });
    expect(shadowAttempt.status).toBe(403);
    expect(await shadowAttempt.json()).toMatchObject({
      error: { data: { code: "SCOPE_ATTENUATED_DENIED" } },
    });

    const secretToken = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz1234"].join("_");
    const changedPathAttempt = await mcpDpopCall({
      jsonrpc: "2.0",
      id: "shadow_secret",
      method: "tools/call",
      params: {
        name: "room_say",
        arguments: {
          room_id: fx.room1.id,
          text: "check",
          target_paths: [],
          changed_paths: [`secrets/${secretToken}.txt`],
          idempotency_key: "shadow_secret_01",
        },
      },
    });
    expect(changedPathAttempt.status).toBe(403);
    const changedPathBody = (await changedPathAttempt.json()) as { error: { message: string } };
    expect(changedPathBody.error.message).not.toContain(secretToken);

    // 2. W2 Modern MCP RPC boundaries under DPoP
    const resList = await mcpDpopCall({ jsonrpc: "2.0", id: "w2_list", method: "resources/list" });
    expect(resList.status).toBe(200);
    const resListJson = (await resList.json()) as {
      result: { resources: Array<{ uri: string }> };
    };
    expect(resListJson.result.resources.length).toBeGreaterThan(0);
    expect(resListJson.result.resources.every((r) => r.uri.includes(fx.room1.id))).toBe(true);
    expect(resListJson.result.resources.some((r) => r.uri.includes(fx.room2.id))).toBe(false);

    const readRoom2 = await mcpDpopCall({
      jsonrpc: "2.0",
      id: "w2_read_r2",
      method: "resources/read",
      params: { uri: `kumiro://rooms/${fx.room2.id}/tasks` },
    });
    expect(readRoom2.status).toBe(403);
    expect(await readRoom2.json()).toMatchObject({
      error: { data: { code: "SCOPE_ATTENUATED_DENIED" } },
    });

    const subRoom2 = await mcpDpopCall({
      jsonrpc: "2.0",
      id: "w2_sub_r2",
      method: "resources/subscribe",
      params: { uri: `kumiro://rooms/${fx.room2.id}/tasks` },
    });
    expect(subRoom2.status).toBe(403);

    const elicRoom2 = await mcpDpopCall({
      jsonrpc: "2.0",
      id: "w2_elic_r2",
      method: "elicitation/create",
      params: { room_id: fx.room2.id, prompt: "Escape room?" },
    });
    expect(elicRoom2.status).toBe(403);

    // 3. task_list and lease_list filtered to bound roomId/taskId; single-resource tools fail closed 403
    const taskListRes = await mcpDpopCall({
      jsonrpc: "2.0",
      id: "tlist",
      method: "tools/call",
      params: { name: "task_list", arguments: { room_id: fx.room1.id } },
    });
    expect(taskListRes.status).toBe(200);
    const taskListJson = (await taskListRes.json()) as {
      result: { structuredContent: { tasks: Array<{ task_id: string }> } };
    };
    expect(taskListJson.result.structuredContent.tasks.map((t) => t.task_id)).toEqual([fx.taskId]);

    const leaseListRes = await mcpDpopCall({
      jsonrpc: "2.0",
      id: "llist",
      method: "tools/call",
      params: { name: "lease_list", arguments: {} },
    });
    expect(leaseListRes.status).toBe(200);
    const leaseListJson = (await leaseListRes.json()) as {
      result: { structuredContent: { leases: Array<{ lease_id: string; task_id: string }> } };
    };
    expect(leaseListJson.result.structuredContent.leases.map((l) => l.task_id)).toEqual([
      fx.taskId,
    ]);

    for (const [id, name, args] of [
      ["dl_t2", "artifact_download", { artifact_id: task2ArtId }],
      ["dl_r2", "artifact_download", { artifact_id: room2ArtId }],
      [
        "rev_t2",
        "review_submit",
        {
          artifact_id: task2ArtId,
          version: 1,
          verdict: "comment",
          idempotency_key: "rev_t2_dpop_01",
        },
      ],
      ["lren_t2", "lease_renew", { lease_id: lease2Id, idempotency_key: "lren_t2_dpop_01" }],
      ["lrel_t2", "lease_release", { lease_id: lease2Id, idempotency_key: "lrel_t2_dpop_01" }],
    ] as Array<[string, string, Record<string, unknown>]>) {
      const r = await mcpDpopCall({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      });
      expect(r.status, `${name} (${id})`).toBe(403);
      expect(await r.json()).toMatchObject({
        error: { data: { code: "SCOPE_ATTENUATED_DENIED" } },
      });
    }

    // 4. Explicit mcp:<tool> / tool:<tool> scope allowlist enforcement
    const toolScopedEx = await worker.fetch(
      new Request(`${BASE_URL}/v1/tasks/${fx.taskId}/ephemeral-token`, {
        method: "POST",
        headers: { authorization: `Bearer ${fx.botPat}`, "content-type": "application/json" },
        body: JSON.stringify({
          scopes: ["room.read", "room.message.send", "mcp:room_say"],
          dpop_jwk: dpopKey.publicJwk,
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(toolScopedEx.status).toBe(201);
    const { token: toolScopedTok } = (await toolScopedEx.json()) as { token: string };

    const allowedToolCall = await mcpPost(
      activeEnv,
      {
        jsonrpc: "2.0",
        id: "ts_ok",
        method: "tools/call",
        params: {
          name: "room_say",
          arguments: {
            room_id: fx.room1.id,
            text: "Explicitly allowed tool",
            idempotency_key: "ts_say_ok_01",
          },
        },
      },
      {
        authorization: `DPoP ${toolScopedTok}`,
        dpop: await signDpopProof({
          privateKey: dpopKey.privateKey,
          publicJwk: dpopKey.publicJwk,
          htm: "POST",
          htu: mcpUrl,
          accessToken: toolScopedTok,
        }),
      },
    );
    expect(allowedToolCall.status).toBe(200);

    const deniedToolCall = await mcpPost(
      activeEnv,
      {
        jsonrpc: "2.0",
        id: "ts_deny",
        method: "tools/call",
        params: {
          name: "room_note",
          arguments: {
            room_id: fx.room1.id,
            kind: "fact",
            body: "Not in mcp: allowlist",
          },
        },
      },
      {
        authorization: `DPoP ${toolScopedTok}`,
        dpop: await signDpopProof({
          privateKey: dpopKey.privateKey,
          publicJwk: dpopKey.publicJwk,
          htm: "POST",
          htu: mcpUrl,
          accessToken: toolScopedTok,
        }),
      },
    );
    expect(deniedToolCall.status).toBe(403);
    expect(await deniedToolCall.json()).toMatchObject({
      error: { data: { code: "SCOPE_ATTENUATED_DENIED" } },
    });

    // 5. Live capability sandbox & live TaskDO lease enforcement in tryResolveDpopTaskTokenPrincipal
    const sandboxId = `csb_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(
      `INSERT INTO v9_agent_capability_sandboxes (
         id, org_id, employee_id, allowed_mcp_tools_json, allowed_repo_path_globs_json,
         egress_domain_allowlist_json, can_delegate_to_agents, max_spend_microcents_per_turn,
         enforcement_mode, updated_by, created_at, updated_at
       ) VALUES (?, ?, ?, '["*"]', '["apps/api/src/safe/**"]', '[]', 1, 100000000, 'ENFORCE', ?, ?, ?)`,
    )
      .bind(sandboxId, fx.org.id, fx.agent1.id, fx.org.createdByUserId, nowIso, nowIso)
      .run();

    const sandboxBlockedReq = new Request(`${BASE_URL}/v1/rooms/${fx.room1.id}/worktrees`, {
      method: "POST",
      headers: {
        authorization: `DPoP ${dpopTok}`,
        dpop: await signDpopProof({
          privateKey: dpopKey.privateKey,
          publicJwk: dpopKey.publicJwk,
          htm: "POST",
          htu: `${BASE_URL}/v1/rooms/${fx.room1.id}/worktrees`,
          accessToken: dpopTok,
        }),
      },
    });
    const sandboxBlockedRes = await tryResolveDpopTaskTokenPrincipal(activeEnv, sandboxBlockedReq, {
      targetPaths: ["apps/api/src/blocked.ts"],
    });
    expect(sandboxBlockedRes).toMatchObject({
      decision: "DENY",
      status: 403,
      reason: "SCOPE_ATTENUATED_DENIED",
    });

    // Release active lease and verify live lease check rejects previously-allowed path
    await taskStub(fx.org.id).releaseLease({
      orgId: fx.org.id,
      employeeId: fx.agent1.id,
      leaseId: fx.leaseId,
      idempotencyKey: "rel_live_lease_01",
    });
    const releasedLeaseReq = new Request(`${BASE_URL}/v1/rooms/${fx.room1.id}/worktrees`, {
      method: "POST",
      headers: {
        authorization: `DPoP ${dpopTok}`,
        dpop: await signDpopProof({
          privateKey: dpopKey.privateKey,
          publicJwk: dpopKey.publicJwk,
          htm: "POST",
          htu: `${BASE_URL}/v1/rooms/${fx.room1.id}/worktrees`,
          accessToken: dpopTok,
        }),
      },
    });
    const releasedLeaseRes = await tryResolveDpopTaskTokenPrincipal(activeEnv, releasedLeaseReq, {
      targetPaths: ["apps/api/src/safe/ok.ts"],
    });
    expect(releasedLeaseRes).toMatchObject({
      decision: "DENY",
      status: 403,
      reason: "SCOPE_ATTENUATED_DENIED",
    });
  });

  it("[R1-HIGH-3] blocks employee eval suite shadowing, raw test_output self-attestation, untrusted active_lease_globs fallback, and unbound A2A handoffs", async () => {
    const fx = await setupV10Fixture("H1A R1H3");
    const activeEnv = v10Env();
    const owner = {
      orgId: fx.org.id,
      actorType: "human" as const,
      actorId: fx.org.createdByUserId,
    };
    const empHeaders = { authorization: `Bearer ${fx.botPat}`, "content-type": "application/json" };
    const humanHeaders = {
      authorization: `Bearer ${fx.humanOauthToken}`,
      "content-type": "application/json",
    };

    // 1. Employee CANNOT create eval suites (prevents suite shadowing); human owner/admin succeeds
    const empSuiteRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/rooms/${fx.room1.id}/evals`, {
        method: "POST",
        headers: empHeaders,
        body: JSON.stringify({ rubric_name: "Fake Weak Suite", threshold: 1, enforce_gate: true }),
      }),
      activeEnv,
      execCtx,
    );
    expect(empSuiteRes.status).toBe(403);

    const humanSuiteRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/rooms/${fx.room1.id}/evals`, {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({
          rubric_name: "Strict Release Gate",
          threshold: 90,
          enforce_gate: true,
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(humanSuiteRes.status).toBe(201);

    // 2. Employee raw test_output self-attestation rejected when V9_CLOUD_WORKTREES_ENABLED="1"
    const selfAttestRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/rooms/${fx.room1.id}/evals/run`, {
        method: "POST",
        headers: empHeaders,
        body: JSON.stringify({
          target_ref: fx.taskId,
          candidate: {
            content: "Looks good",
            tests_passed: true,
            test_output: "42 passed, 0 failed",
          },
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(selfAttestRes.status).toBe(409);
    expect(((await selfAttestRes.json()) as { error: { code: string } }).error.code).toBe(
      "EVAL_GATE_FAILED",
    );

    // 3. Employee with NO lease on forbidden/secret.ts passing untrusted active_lease_globs: ["**"] MUST fail
    const wtRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/rooms/${fx.room1.id}/worktrees`, {
        method: "POST",
        headers: empHeaders,
        body: JSON.stringify({
          task_id: fx.taskId,
          repo_slug: "kumiro/platform",
          branch_name: "v10/eval-check",
          command: "echo tests_passed_ok",
          target_paths: ["apps/api/src/v10-protocol-mesh.ts"],
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(wtRes.status).toBe(201);
    const wtData = (await wtRes.json()) as {
      worktree: { id: string; verified_receipt_sha256: string };
    };

    const spoofedGlobsEval = await worker.fetch(
      new Request(`${BASE_URL}/v1/rooms/${fx.room1.id}/evals/run`, {
        method: "POST",
        headers: empHeaders,
        body: JSON.stringify({
          target_ref: fx.taskId,
          candidate: {
            content: "Modified outside lease",
            tests_passed: true,
            worktree_id: wtData.worktree.id,
            worktree_receipt_sha256: wtData.worktree.verified_receipt_sha256,
            task_id: fx.taskId,
            modified_paths: ["infra/prod-secrets.tf"],
            active_lease_globs: ["**"],
          },
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(spoofedGlobsEval.status).toBe(409);

    // 4. Unbound A2A handoff defenses
    // 4a. Non-assignee employee with only task.accept / room.message.send (no task.assign) is denied 403
    const agent2PatRes = await worker.fetch(
      new Request(`${BASE_URL}/orgs/${fx.org.id}/tokens`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fx.ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          employee_id: fx.agent2.id,
          name: "Agent2 Accept Only",
          scopes: ["room.read", "room.message.send", "task.accept"],
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(agent2PatRes.status).toBe(201);
    const { token: agent2Pat } = (await agent2PatRes.json()) as { token: string };

    const unauthorizedHandoff = await worker.fetch(
      new Request(`${BASE_URL}/v1/a2a/handoff`, {
        method: "POST",
        headers: { authorization: `Bearer ${agent2Pat}`, "content-type": "application/json" },
        body: JSON.stringify({
          room_id: fx.room1.id,
          task_id: fx.taskId,
          target_employee_id: fx.agent2.id,
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(unauthorizedHandoff.status).toBe(403);

    // 4b. Unbound worktree (task_id = NULL) rejected with 409 HANDOFF_RECEIPT_INVALID
    const unboundWtId = `wkt_${crypto.randomUUID().replaceAll("-", "")}`;
    const unboundReceipt = "a".repeat(64);
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO v9_cloud_worktrees (
         id, org_id, room_id, task_id, artifact_id, employee_id,
         repo_slug, branch_name, base_sha, target_paths_json, command,
         network_policy, adapter, plan_tier, lease_status, status,
         exit_code, stdout_log, duration_ms, verified_receipt_sha256,
         parent_worktree_id, triggered_by_type, triggered_by_id, created_at
       ) VALUES (?, ?, ?, NULL, NULL, ?, 'kumiro/platform', 'main', NULL, '[]', 'echo ok',
                 'isolated_no_internet', 'mock', 'pro', 'verified', 'completed',
                 0, 'ok', 10, ?, NULL, 'employee', ?, ?)`,
    )
      .bind(unboundWtId, fx.org.id, fx.room1.id, fx.agent1.id, unboundReceipt, fx.agent1.id, nowIso)
      .run();

    const unboundWtHandoff = await worker.fetch(
      new Request(`${BASE_URL}/v1/a2a/handoff`, {
        method: "POST",
        headers: empHeaders,
        body: JSON.stringify({
          room_id: fx.room1.id,
          task_id: fx.taskId,
          target_employee_id: fx.agent2.id,
          worktree_receipt_sha256: unboundReceipt,
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(unboundWtHandoff.status).toBe(409);
    expect(((await unboundWtHandoff.json()) as { error: { code: string } }).error.code).toBe(
      "HANDOFF_RECEIPT_INVALID",
    );

    // 4c. Cross-room artifact_id rejected 404; mismatched-task artifact_id rejected 409
    const otherTask = await taskStub(fx.org.id).execute({
      ...owner,
      idempotencyKey: `v10_ot_${crypto.randomUUID().slice(0, 12)}`,
      command: "create",
      taskId: null,
      assigneeId: fx.agent1.id,
      title: "Other Task",
      objective: "Other task for artifact mismatch",
      roomId: fx.room1.id,
      dependsOn: [],
    });
    const otherTaskArtId = createId("art");
    const otherRoomArtId = createId("art");
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO artifacts (id, org_id, room_id, task_id, creator_type, creator_id, canonical_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'employee', ?, 1, ?, ?)`,
      ).bind(
        otherTaskArtId,
        fx.org.id,
        fx.room1.id,
        otherTask.taskId!,
        fx.agent1.id,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO artifacts (id, org_id, room_id, task_id, creator_type, creator_id, canonical_version, created_at, updated_at)
         VALUES (?, ?, ?, NULL, 'employee', ?, 1, ?, ?)`,
      ).bind(otherRoomArtId, fx.org.id, fx.room2.id, fx.agent1.id, nowIso, nowIso),
    ]);

    const crossRoomArtHandoff = await worker.fetch(
      new Request(`${BASE_URL}/v1/a2a/handoff`, {
        method: "POST",
        headers: empHeaders,
        body: JSON.stringify({
          room_id: fx.room1.id,
          task_id: fx.taskId,
          target_employee_id: fx.agent2.id,
          artifact_id: otherRoomArtId,
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(crossRoomArtHandoff.status).toBe(404);

    const wrongTaskArtHandoff = await worker.fetch(
      new Request(`${BASE_URL}/v1/a2a/handoff`, {
        method: "POST",
        headers: empHeaders,
        body: JSON.stringify({
          room_id: fx.room1.id,
          task_id: fx.taskId,
          target_employee_id: fx.agent2.id,
          artifact_id: otherTaskArtId,
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(wrongTaskArtHandoff.status).toBe(409);

    // 4d. Eval targeting another task rejected 409 EVAL_TARGET_MISMATCH; eval from unenforced suite rejected 409 EVAL_SUITE_NOT_ENFORCED
    const wrongTargetEvalId = `rer_${crypto.randomUUID().replaceAll("-", "")}`;
    const unenforcedEvalId = `rer_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO v9_rubric_eval_runs
           (id, org_id, room_id, suite_id, rubric_name, score, threshold, passed, judge_model, target_ref, rationale, details_json, evaluated_at)
         VALUES (?, ?, ?, NULL, 'AdHoc', 100, 85, 1, 'rubric-judge-v2', ?, 'ok', '{}', ?)`,
      ).bind(wrongTargetEvalId, fx.org.id, fx.room1.id, otherTask.taskId!, nowIso),
      env.DB.prepare(
        `INSERT INTO v9_rubric_eval_runs
           (id, org_id, room_id, suite_id, rubric_name, score, threshold, passed, judge_model, target_ref, rationale, details_json, evaluated_at)
         VALUES (?, ?, ?, NULL, 'Unenforced', 100, 85, 1, 'rubric-judge-v2', ?, 'ok', '{}', ?)`,
      ).bind(unenforcedEvalId, fx.org.id, fx.room1.id, fx.taskId, nowIso),
    ]);

    const wrongTargetEvalHandoff = await worker.fetch(
      new Request(`${BASE_URL}/v1/a2a/handoff`, {
        method: "POST",
        headers: empHeaders,
        body: JSON.stringify({
          room_id: fx.room1.id,
          task_id: fx.taskId,
          target_employee_id: fx.agent2.id,
          rubric_eval_run_id: wrongTargetEvalId,
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(wrongTargetEvalHandoff.status).toBe(409);
    expect(((await wrongTargetEvalHandoff.json()) as { error: { code: string } }).error.code).toBe(
      "EVAL_TARGET_MISMATCH",
    );

    const unenforcedEvalHandoff = await worker.fetch(
      new Request(`${BASE_URL}/v1/a2a/handoff`, {
        method: "POST",
        headers: empHeaders,
        body: JSON.stringify({
          room_id: fx.room1.id,
          task_id: fx.taskId,
          target_employee_id: fx.agent2.id,
          rubric_eval_run_id: unenforcedEvalId,
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(unenforcedEvalHandoff.status).toBe(409);
    expect(((await unenforcedEvalHandoff.json()) as { error: { code: string } }).error.code).toBe(
      "EVAL_SUITE_NOT_ENFORCED",
    );
  });

  it("[R1-HIGH-4, R1-MED-3, R1-MED-4, R1-LOW-1/2/5] enforces ACP create_task & close auth, DPoP self-refresh & ABAC attenuation, strict flag gating, task_id scoping, and human employee_id validation", async () => {
    const fx = await setupV10Fixture("H1A R1All");
    const activeEnv = v10Env({ W7_ENTITLEMENTS_V2_ENABLED: "1" });
    const dpopKey = await generateDpopKeyPair();

    // 1. [R1-MED-3] ABAC FORBID policy attenuates scopes in v10TaskTokenExchange, and DPoP cannot self-refresh
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO v9_abac_policies (
         id, org_id, scope_tier, department_id, room_id, employee_id, name,
         effect, enforcement_mode, actions_json, conditions_json, priority, created_by, created_at, updated_at
       ) VALUES (?, ?, 'org', NULL, NULL, NULL, 'Forbid task.create for agents',
                 'FORBID', 'ENFORCE', '["task.create"]', '{}', 100, ?, ?, ?)`,
    )
      .bind(
        `abp_${crypto.randomUUID().replaceAll("-", "")}`,
        fx.org.id,
        fx.org.createdByUserId,
        nowIso,
        nowIso,
      )
      .run();

    const exAbacRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/tasks/${fx.taskId}/ephemeral-token`, {
        method: "POST",
        headers: { authorization: `Bearer ${fx.botPat}`, "content-type": "application/json" },
        body: JSON.stringify({
          scopes: ["room.read", "room.message.send", "task.create"],
          dpop_jwk: dpopKey.publicJwk,
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(exAbacRes.status).toBe(201);
    const abacMinted = (await exAbacRes.json()) as { token: string; attenuated_scopes: string[] };
    expect(abacMinted.attenuated_scopes).toEqual(["room.read", "room.message.send"]);
    expect(abacMinted.attenuated_scopes).not.toContain("task.create");

    // DPoP self-refresh for the SAME task MUST fail 403 SCOPE_ATTENUATED_DENIED
    const refreshUrl = `${BASE_URL}/v1/tasks/${fx.taskId}/ephemeral-token`;
    const selfRefreshRes = await worker.fetch(
      new Request(refreshUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${abacMinted.token}`,
          dpop: await signDpopProof({
            privateKey: dpopKey.privateKey,
            publicJwk: dpopKey.publicJwk,
            htm: "POST",
            htu: refreshUrl,
            accessToken: abacMinted.token,
          }),
          "content-type": "application/json",
        },
        body: JSON.stringify({ scopes: ["room.read"], dpop_jwk: dpopKey.publicJwk }),
      }),
      activeEnv,
      execCtx,
    );
    expect(selfRefreshRes.status).toBe(403);
    expect(((await selfRefreshRes.json()) as { error: { code: string } }).error.code).toBe(
      "SCOPE_ATTENUATED_DENIED",
    );

    // 2. [R1-HIGH-4] ACP prompt with create_task: true blocks DPoP and tokens without task.create
    const sessRes = await worker.fetch(
      new Request(`${BASE_URL}/v1/acp/sessions`, {
        method: "POST",
        headers: { authorization: `Bearer ${fx.botPat}`, "content-type": "application/json" },
        body: JSON.stringify({ room_id: fx.room1.id, mode: "agent" }),
      }),
      activeEnv,
      execCtx,
    );
    expect(sessRes.status).toBe(201);
    const { session: acpSession } = (await sessRes.json()) as { session: { id: string } };

    const promptUrl = `${BASE_URL}/v1/acp/sessions/${acpSession.id}/prompt`;
    const dpopCreateTaskRes = await worker.fetch(
      new Request(promptUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${abacMinted.token}`,
          dpop: await signDpopProof({
            privateKey: dpopKey.privateKey,
            publicJwk: dpopKey.publicJwk,
            htm: "POST",
            htu: promptUrl,
            accessToken: abacMinted.token,
          }),
          "content-type": "application/json",
        },
        body: JSON.stringify({ text: "Sneak create_task", create_task: true }),
      }),
      activeEnv,
      execCtx,
    );
    expect(dpopCreateTaskRes.status).toBe(403);
    expect(((await dpopCreateTaskRes.json()) as { error: { code: string } }).error.code).toBe(
      "SCOPE_ATTENUATED_DENIED",
    );

    // Scoped PAT with ONLY room.read + room.message.send (no task.create) MUST fail 403
    const sendOnlyPatRes = await worker.fetch(
      new Request(`${BASE_URL}/orgs/${fx.org.id}/tokens`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fx.ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          employee_id: fx.agent1.id,
          name: "SendOnly",
          scopes: ["room.read", "room.message.send"],
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(sendOnlyPatRes.status).toBe(201);
    const { token: sendOnlyPat } = (await sendOnlyPatRes.json()) as { token: string };

    const noTaskCreateScopeRes = await worker.fetch(
      new Request(promptUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${sendOnlyPat}`, "content-type": "application/json" },
        body: JSON.stringify({ text: "Try create_task without scope", create_task: true }),
      }),
      activeEnv,
      execCtx,
    );
    expect(noTaskCreateScopeRes.status).toBe(403);

    // 3. [R1-LOW-2] ACP close requires session owner or room owner/approver (and blocks agent_readonly / other member)
    const agent2PatRes = await worker.fetch(
      new Request(`${BASE_URL}/orgs/${fx.org.id}/tokens`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fx.ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ employee_id: fx.agent2.id, name: "Agent2 PAT" }),
      }),
      activeEnv,
      execCtx,
    );
    expect(agent2PatRes.status).toBe(201);
    const { token: agent2Pat } = (await agent2PatRes.json()) as { token: string };

    const closeByOther = await worker.fetch(
      new Request(`${BASE_URL}/v1/acp/sessions/${acpSession.id}/close`, {
        method: "POST",
        headers: { authorization: `Bearer ${agent2Pat}` },
      }),
      activeEnv,
      execCtx,
    );
    expect(closeByOther.status).toBe(403);

    const closeByRoomOwner = await worker.fetch(
      new Request(`${BASE_URL}/v1/acp/sessions/${acpSession.id}/close`, {
        method: "POST",
        headers: { authorization: `Bearer ${fx.humanOauthToken}` },
      }),
      activeEnv,
      execCtx,
    );
    expect(closeByRoomOwner.status).toBe(200);

    // 4. [R1-LOW-1] DPoP mismatched task_id rejected on /activity and /messages, and /a2a/stream defaults to dpopBinding.taskId
    const fakeOtherTaskId = createId("task");
    const actUrl = `${BASE_URL}/v1/rooms/${fx.room1.id}/activity`;
    const actMismatch = await worker.fetch(
      new Request(actUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${abacMinted.token}`,
          dpop: await signDpopProof({
            privateKey: dpopKey.privateKey,
            publicJwk: dpopKey.publicJwk,
            htm: "POST",
            htu: actUrl,
            accessToken: abacMinted.token,
          }),
          "content-type": "application/json",
        },
        body: JSON.stringify({ kind: "thought", summary: "cross-task", task_id: fakeOtherTaskId }),
      }),
      activeEnv,
      execCtx,
    );
    expect(actMismatch.status).toBe(403);

    const msgUrl = `${BASE_URL}/v1/rooms/${fx.room1.id}/messages`;
    const msgMismatch = await worker.fetch(
      new Request(msgUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${abacMinted.token}`,
          dpop: await signDpopProof({
            privateKey: dpopKey.privateKey,
            publicJwk: dpopKey.publicJwk,
            htm: "POST",
            htu: msgUrl,
            accessToken: abacMinted.token,
          }),
          "content-type": "application/json",
        },
        body: JSON.stringify({ text: "cross-task msg", task_id: fakeOtherTaskId }),
      }),
      activeEnv,
      execCtx,
    );
    expect(msgMismatch.status).toBe(403);

    // Seed an elicitation on another task in room1; DPoP /v1/a2a/stream without task_id MUST NOT leak it
    const otherTask = await taskStub(fx.org.id).execute({
      orgId: fx.org.id,
      actorType: "human",
      actorId: fx.org.createdByUserId,
      idempotencyKey: `v10_a2at_${crypto.randomUUID().slice(0, 12)}`,
      command: "create",
      taskId: null,
      assigneeId: fx.agent2.id,
      title: "Private Other Task",
      objective: "Should not leak to DPoP stream",
      roomId: fx.room1.id,
      dependsOn: [],
    });
    await env.DB.prepare(
      `INSERT INTO v9_agent_elicitations
         (id, org_id, room_id, employee_id, task_id, question, options_json, allow_free_text, status, request_seq, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'SECRET_OTHER_TASK_QUESTION', '[]', 1, 'pending', 1, ?, ?)`,
    )
      .bind(
        `elc_${crypto.randomUUID().replaceAll("-", "")}`,
        fx.org.id,
        fx.room1.id,
        fx.agent2.id,
        otherTask.taskId!,
        new Date(Date.now() + 3_600_000).toISOString(),
        nowIso,
      )
      .run();

    const streamUrl = `${BASE_URL}/v1/a2a/stream`;
    const dpopStream = await worker.fetch(
      new Request(streamUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${abacMinted.token}`,
          dpop: await signDpopProof({
            privateKey: dpopKey.privateKey,
            publicJwk: dpopKey.publicJwk,
            htm: "POST",
            htu: streamUrl,
            accessToken: abacMinted.token,
          }),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "dpop_stream",
          method: "message/stream",
          params: { room_id: fx.room1.id, max_duration_ms: 150 },
        }),
      }),
      activeEnv,
      execCtx,
    );
    expect(dpopStream.status).toBe(200);
    const dpopStreamBody = await dpopStream.text();
    expect(dpopStreamBody).not.toContain("SECRET_OTHER_TASK_QUESTION");

    // 5. [R1-LOW-5] Human caller specifying non-member employee_id on /activity & /elicitations -> 403
    const fakeEmpId = createId("emp");
    for (const [ep, payload] of [
      [
        `/v1/rooms/${fx.room1.id}/activity`,
        { kind: "thought", summary: "hi", employee_id: fakeEmpId },
      ],
      [
        `/v1/rooms/${fx.room1.id}/elicitations`,
        { question: "ok?", options: [{ id: "y", label: "Yes" }], employee_id: fakeEmpId },
      ],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await worker.fetch(
        new Request(`${BASE_URL}${ep}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${fx.humanOauthToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        }),
        activeEnv,
        execCtx,
      );
      expect(res.status, ep).toBe(403);
    }

    // 6. [R1-MED-4] Strict flag gating in isUltraOwnedV1Path and resolveGatewayPrincipal
    const allOffEnv = v10Env({
      V7_GATEWAY_ENABLED: "0",
      W5_PUBLIC_API_SDK_ENABLED: "0",
      V10_PROTOCOL_MESH_ENABLED: "0",
      V10_LIVE_DOMAIN_WORKFLOWS_ENABLED: "0",
      V9_DPOP_MERKLE_ADMIN2_ENABLED: "1",
    });
    for (const [method, path] of [
      ["POST", "/v1/a2a/stream"],
      ["POST", "/v1/acp/sessions"],
      ["GET", "/v1/finops/summary"],
      ["POST", "/v1/policies/simulate"],
      ["GET", "/v1/mcp/routers"],
      ["POST", "/v1/commerce/webhooks/shopify/conn_test"],
    ] as Array<[string, string]>) {
      const res = await worker.fetch(
        new Request(`${BASE_URL}${path}`, {
          method,
          headers: method === "POST" ? { "content-type": "application/json" } : {},
          ...(method === "POST" ? { body: "{}" } : {}),
        }),
        allOffEnv,
        execCtx,
      );
      expect(res.status, `${method} ${path} with flags off`).toBe(404);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "FEATURE_DISABLED",
      );
    }

    // resolveGatewayPrincipal MUST deny DPoP with FEATURE_DISABLED when V7=0 and V10=0 (even if V9_DPOP=1)
    const dpopGwCheck = await resolveGatewayPrincipal(
      allOffEnv,
      `DPoP ${abacMinted.token}`,
      undefined,
      "room.read",
      {
        request: new Request(`${BASE_URL}/v1/me`, {
          method: "GET",
          headers: {
            authorization: `DPoP ${abacMinted.token}`,
            dpop: await signDpopProof({
              privateKey: dpopKey.privateKey,
              publicJwk: dpopKey.publicJwk,
              htm: "GET",
              htu: `${BASE_URL}/v1/me`,
              accessToken: abacMinted.token,
            }),
          },
        }),
      },
    );
    expect(dpopGwCheck).toEqual({ decision: "DENY", reason: "FEATURE_DISABLED" });

    // With V7=0, W5=0, V10_PROTOCOL_MESH_ENABLED=1: V10 /v1/* routes work, while /v1/mcp/routers-evil is 404 FEATURE_DISABLED
    const v10OnlyEnv = v10Env({
      V7_GATEWAY_ENABLED: "0",
      W5_PUBLIC_API_SDK_ENABLED: "0",
      V10_PROTOCOL_MESH_ENABLED: "1",
    });
    const v10OnlyOpenApi = await worker.fetch(
      new Request(`${BASE_URL}/v1/openapi.json`),
      v10OnlyEnv,
      execCtx,
    );
    expect(v10OnlyOpenApi.status).toBe(200);
    const v10OnlyMe = await worker.fetch(
      new Request(`${BASE_URL}/v1/me`, { headers: { authorization: `Bearer ${fx.botPat}` } }),
      v10OnlyEnv,
      execCtx,
    );
    expect(v10OnlyMe.status).toBe(200);
    const v10OnlyAct = await worker.fetch(
      new Request(`${BASE_URL}/v1/rooms/${fx.room1.id}/activity`, {
        method: "POST",
        headers: { authorization: `Bearer ${fx.botPat}`, "content-type": "application/json" },
        body: JSON.stringify({ kind: "thought", summary: "V10 only mode works" }),
      }),
      v10OnlyEnv,
      execCtx,
    );
    expect(v10OnlyAct.status).toBe(202);
    const v10BadPrefix = await worker.fetch(
      new Request(`${BASE_URL}/v1/mcp/routers-evil`, {
        headers: { authorization: `Bearer ${fx.botPat}` },
      }),
      v10OnlyEnv,
      execCtx,
    );
    expect(v10BadPrefix.status).toBe(404);
    expect(((await v10BadPrefix.json()) as { error: { code: string } }).error.code).toBe(
      "FEATURE_DISABLED",
    );
  });
});
