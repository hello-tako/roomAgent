import { createId } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { handleQueue } from "../src/events/consumer";
import worker from "../src/index";
import {
  flushActiveSiemSinks,
  runPeriodicWatchdogScans,
} from "../src/v10-compliance-siem-watchdog";
import { setV10RemoteMcpTestFetchers, v10RemoteMcpInvoke } from "../src/v10-protocol-mesh";
import {
  setV9EcosystemDnsFetchForTests,
  setV9EcosystemFetchForTests,
} from "../src/v9-ecosystem-2way";
import { decryptOrgEnvelopeV2, encryptOrgEnvelopeV2 } from "../src/v9-finops-kms-v2";
import { appendImmutableAuditEvent } from "../src/w1-audit-log";
import { dispatchW5PublicApiWebhooks } from "../src/w5-public-api-sdk";
import { protectSigningSecret } from "../src/webhooks-route";
import { createStudio, hire, organizationStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const TEST_MASTER_KEK = "placeholder-v10-runtime-wiring-master-kek-32";
const TEST_WEBHOOK_KEY = "placeholder-v10-runtime-wiring-webhook-key32";
const TEST_AUDIT_CHAIN_KEY = "placeholder-v10-runtime-wiring-audit-key-32!";

function makeEnv(overrides: Record<string, unknown> = {}): Env {
  const base: Record<string, unknown> = {
    ...env,
    V7_GATEWAY_ENABLED: "1",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    W1_SECURITY_HARDENING_ENABLED: "1",
    W5_TOOL_CONNECTORS_ENABLED: "1",
    W5_PUBLIC_API_SDK_ENABLED: "1",
    V9_CLOUD_WORKTREES_ENABLED: "1",
    V9_ECOSYSTEM_2WAY_ENABLED: "1",
    V9_FINOPS_ROUTER_KMS_V2_ENABLED: "1",
    V10_PROTOCOL_MESH_ENABLED: "1",
    V10_TIME_TRAVEL_BRANCHING_ENABLED: "1",
    V10_LIVE_DOMAIN_WORKFLOWS_ENABLED: "1",
    V10_COMPLIANCE_SIEM_WATCHDOG_ENABLED: "1",
    KMS_MASTER_KEK: TEST_MASTER_KEK,
    WEBHOOK_ENCRYPTION_KEY: TEST_WEBHOOK_KEY,
    AUDIT_CHAIN_KEY: TEST_AUDIT_CHAIN_KEY,
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) {
      delete base[k];
    } else {
      base[k] = v;
    }
  }
  return base as unknown as Env;
}

async function issueHumanToken(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (!issued.token) {
    throw new Error("Missing human session token");
  }
  return issued.token;
}

async function apiJson<T>(
  targetEnv: Env,
  method: string,
  path: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) {
    headers.authorization = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const res = await worker.fetch(
    new Request(`https://api.runtime-wiring.test${path}`, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    }),
    targetEnv,
    ctx,
  );
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

function publicDnsResponse(input: RequestInfo | URL, ip = "93.184.216.34"): Response {
  const url =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.includes("type=AAAA")) {
    return Response.json({ Answer: [] });
  }
  return Response.json({ Answer: [{ type: 1, data: ip }] });
}

async function seedSpeculativeBranchChain(input: {
  store: Awaited<ReturnType<typeof createStudio>>["store"];
  orgId: string;
  rootRoomId: string;
  ownerId: string;
}): Promise<{
  specRoomId: string;
  nestedRoomId: string;
  specBranchId: string;
  nestedBranchId: string;
}> {
  const nowIso = new Date().toISOString();
  const specRoom = await input.store.createRoom(input.orgId, {
    name: "Speculative Branch",
    departmentId: null,
  });
  const nestedRoom = await input.store.createRoom(input.orgId, {
    name: "Nested Child Branch",
    departmentId: null,
  });
  const cp1 = `v10cp_${crypto.randomUUID().replaceAll("-", "")}`;
  const cp2 = `v10cp_${crypto.randomUUID().replaceAll("-", "")}`;
  const specBranchId = `v10rb_${crypto.randomUUID().replaceAll("-", "")}`;
  const nestedBranchId = `v10rb_${crypto.randomUUID().replaceAll("-", "")}`;

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO v10_room_checkpoints (
         id, org_id, room_id, label, events_merkle_root, created_by, created_at
       ) VALUES (?, ?, ?, 'cp-root', ?, ?, ?)`,
    ).bind(cp1, input.orgId, input.rootRoomId, "a".repeat(64), input.ownerId, nowIso),
    env.DB.prepare(
      `INSERT INTO v10_room_branches (
         id, org_id, parent_room_id, branch_room_id, checkpoint_id, name,
         branch_mode, status, shadow_outbound_log_json, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'spec-1', 'speculative', 'active', '[]', ?, ?, ?)`,
    ).bind(
      specBranchId,
      input.orgId,
      input.rootRoomId,
      specRoom.id,
      cp1,
      input.ownerId,
      nowIso,
      nowIso,
    ),
    env.DB.prepare(
      `INSERT INTO v10_room_checkpoints (
         id, org_id, room_id, label, events_merkle_root, created_by, created_at
       ) VALUES (?, ?, ?, 'cp-spec', ?, ?, ?)`,
    ).bind(cp2, input.orgId, specRoom.id, "b".repeat(64), input.ownerId, nowIso),
    env.DB.prepare(
      `INSERT INTO v10_room_branches (
         id, org_id, parent_room_id, branch_room_id, checkpoint_id, name,
         branch_mode, status, shadow_outbound_log_json, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'child-2', 'parallel', 'active', '[]', ?, ?, ?)`,
    ).bind(
      nestedBranchId,
      input.orgId,
      specRoom.id,
      nestedRoom.id,
      cp2,
      input.ownerId,
      nowIso,
      nowIso,
    ),
  ]);

  return {
    specRoomId: specRoom.id,
    nestedRoomId: nestedRoom.id,
    specBranchId,
    nestedBranchId,
  };
}

async function readShadowLog(branchId: string): Promise<Array<Record<string, unknown>>> {
  const row = await env.DB.prepare(
    `SELECT shadow_outbound_log_json FROM v10_room_branches WHERE id = ?`,
  )
    .bind(branchId)
    .first<{ shadow_outbound_log_json: string }>();
  return JSON.parse(row?.shadow_outbound_log_json ?? "[]") as Array<Record<string, unknown>>;
}

afterEach(() => {
  vi.restoreAllMocks();
  setV9EcosystemFetchForTests(null);
  setV9EcosystemDnsFetchForTests(null);
  setV10RemoteMcpTestFetchers({ fetcher: null, dnsFetcher: null });
});

describe("V10 Release Hardening — Runtime Wiring", () => {
  it("shadow-captures outbound calls for speculative rooms across w5-tool-connectors, v9-ecosystem-2way, v10-protocol-mesh, w5-public-api-sdk, events/consumer, and nested 2-hop sync-live", async () => {
    const { store, org } = await createStudio("Speculative Shadow Org");
    const ownerId = org.createdByUserId;
    const ownerToken = await issueHumanToken(org.id, ownerId);
    const rootRoom = await store.createRoom(org.id, { name: "Root Room", departmentId: null });
    const { specRoomId, nestedRoomId, specBranchId } = await seedSpeculativeBranchChain({
      store,
      orgId: org.id,
      rootRoomId: rootRoom.id,
      ownerId,
    });
    const onEnv = makeEnv();

    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM w5_tool_connectors WHERE org_id = ?`).bind(org.id).run();
      await env.DB.prepare(`DELETE FROM v9_remote_mcp_routers WHERE org_id = ?`).bind(org.id).run();
      await env.DB.prepare(`DELETE FROM w5_public_api_webhooks WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM webhook_endpoints WHERE org_id = ?`).bind(org.id).run();
      await env.DB.prepare(`DELETE FROM w4_commerce_products WHERE org_id = ?`).bind(org.id).run();
    });

    // 1. w5-tool-connectors /sync on speculative room -> intercepted with 0 outbound HTTP calls
    const unexpectedOutboundUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
        return publicDnsResponse(input);
      }
      unexpectedOutboundUrls.push(url);
      throw new Error(`Unexpected outbound fetch: ${url}`);
    });

    const createdConn = await apiJson<{ connector: { id: string } }>(
      onEnv,
      "POST",
      `/orgs/${org.id}/rooms/${specRoomId}/tool-connectors`,
      {
        token: ownerToken,
        body: {
          provider: "webhook",
          mode: "read_write",
          target_ref: "https://hooks.partner.example/spec-target",
          secret: "whsec_spec_secret_1234567890",
        },
      },
    );
    expect(createdConn.status).toBe(201);

    const fakeSecret = ["sk", "live", "1234567890abcdefghij"].join("_");
    const connSync = await apiJson<{
      ok: boolean;
      shadow_captured: boolean;
      speculative_branch: boolean;
      external_mutated: boolean;
      branch_id: string;
    }>(
      onEnv,
      "POST",
      `/orgs/${org.id}/rooms/${specRoomId}/tool-connectors/${createdConn.data.connector.id}/sync`,
      {
        token: ownerToken,
        body: {
          direction: "outbound",
          event_type: "issue.created",
          payload: { note: `leak ${fakeSecret}` },
        },
      },
    );
    expect(connSync.status).toBe(200);
    expect(connSync.data.ok).toBe(true);
    expect(connSync.data.shadow_captured).toBe(true);
    expect(connSync.data.speculative_branch).toBe(true);
    expect(connSync.data.external_mutated).toBe(false);
    expect(connSync.data.branch_id).toBe(specBranchId);
    expect(unexpectedOutboundUrls).toHaveLength(0);

    // 2. v9-ecosystem-2way remote MCP invoke on nested 2-hop speculative room -> intercepted
    let mcpFetchCount = 0;
    const dnsMock: typeof fetch = async (input) => publicDnsResponse(input);
    const failFetch: typeof fetch = async () => {
      mcpFetchCount += 1;
      throw new Error("MCP upstream must not be called in speculative room");
    };
    setV9EcosystemDnsFetchForTests(dnsMock);
    setV9EcosystemFetchForTests(failFetch);
    setV10RemoteMcpTestFetchers({ fetcher: failFetch, dnsFetcher: dnsMock });

    const createdRouter = await apiJson<{ router: { id: string } }>(
      onEnv,
      "POST",
      `/orgs/${org.id}/rooms/${nestedRoomId}/mcp/routers`,
      {
        token: ownerToken,
        body: {
          name: "Speculative MCP",
          endpoint_url: "https://mcp.partner.example/rpc",
          tools: [
            {
              name: "create_ticket",
              description: "Create external ticket",
              input_schema: { type: "object", properties: { title: { type: "string" } } },
            },
          ],
        },
      },
    );
    expect(createdRouter.status).toBe(201);
    const routerId = createdRouter.data.router.id;

    const v9Invoke = await apiJson<{
      ok: boolean;
      shadow_captured: boolean;
      speculative_branch: boolean;
      external_mutated: boolean;
    }>(onEnv, "POST", `/orgs/${org.id}/rooms/${nestedRoomId}/mcp/routers/${routerId}/invoke`, {
      token: ownerToken,
      body: { tool_name: "create_ticket", arguments: { title: "What-if ticket" } },
    });
    expect(v9Invoke.status).toBe(200);
    expect(v9Invoke.data.shadow_captured).toBe(true);
    expect(v9Invoke.data.speculative_branch).toBe(true);
    expect(v9Invoke.data.external_mutated).toBe(false);
    expect(mcpFetchCount).toBe(0);

    // 3. v10-protocol-mesh v10RemoteMcpInvoke on nested speculative room -> intercepted
    const v10Invoke = await v10RemoteMcpInvoke(
      onEnv,
      {
        orgId: org.id,
        actorType: "human",
        actorId: ownerId,
        permissions: new Set(["room.message.send"]),
      },
      routerId,
      { tool_name: "create_ticket", arguments: { title: "Mesh what-if" } },
    );
    expect(v10Invoke.ok).toBe(true);
    if (v10Invoke.ok) {
      expect(v10Invoke.data.shadow_captured).toBe(true);
      expect(v10Invoke.data.speculative_branch).toBe(true);
      expect(v10Invoke.data.external_mutated).toBe(false);
    }
    expect(mcpFetchCount).toBe(0);

    // 4. w5-public-api-sdk dispatchW5PublicApiWebhooks -> 0 delivered, shadow recorded
    const nowIso = new Date().toISOString();
    const whSecretEnc = await protectSigningSecret(onEnv, "whsec_pub_api_secret_123456");
    await env.DB.prepare(
      `INSERT INTO w5_public_api_webhooks (
         id, org_id, name, target_url, secret_enc, secret_hint, events_json, status, created_by, created_at, updated_at
       ) VALUES (?, ?, 'Spec Hook', 'https://hooks.partner.example/pub', ?, '...3456', '["task.updated"]', 'active', ?, ?, ?)`,
    )
      .bind(
        `w5wh_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        whSecretEnc,
        ownerId,
        nowIso,
        nowIso,
      )
      .run();

    let pubWebhookCalls = 0;
    const delivered = await dispatchW5PublicApiWebhooks(
      onEnv,
      org.id,
      "task.updated",
      { event_id: createId("evt"), room_id: specRoomId, actor_id: ownerId },
      {
        webhookFetcher: async () => {
          pubWebhookCalls += 1;
          return new Response("ok", { status: 200 });
        },
        dnsFetcher: dnsMock,
      },
    );
    expect(delivered).toBe(0);
    expect(pubWebhookCalls).toBe(0);

    // 5. events/consumer.ts domain event queue skips enqueueDomainPushJobs for speculative room
    const epSecretEnc = await protectSigningSecret(onEnv, "whsec_org_ep_secret_123456");
    await env.DB.prepare(
      `INSERT INTO webhook_endpoints (
         id, org_id, url, description, signing_secret, events_json, status, created_by, created_at, updated_at
       ) VALUES (?, ?, 'https://hooks.partner.example/org', 'Org Hook', ?, '["task.created"]', 'active', ?, ?, ?)`,
    )
      .bind(
        `wh_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        epSecretEnc,
        ownerId,
        nowIso,
        nowIso,
      )
      .run();

    const enqueuedPushJobs: unknown[] = [];
    const queueEnv = makeEnv({
      W5_PUBLIC_API_SDK_ENABLED: "0",
      AGENT_DELIVERY: {
        send: async (msg: unknown) => {
          enqueuedPushJobs.push(msg);
        },
      },
    });
    const ack = vi.fn();
    const retry = vi.fn();
    const evtId = createId("evt");
    const specTaskId = createId("task");
    const specCorrId = createId("corr");
    await env.DB.prepare(
      `INSERT INTO tasks (
         id, org_id, title, objective, state, creator_type, creator_id,
         assignee_id, room_id, handoff_count, human_review_required,
         pause_reason, version, created_at, updated_at, completion_policy, correlation_id
       ) VALUES (?, ?, 'Spec Task', 'Spec Obj', 'CREATED', 'human', ?, NULL, ?, 0, 0, NULL, 1, ?, ?, 'NONE', ?)`,
    )
      .bind(specTaskId, org.id, ownerId, nestedRoomId, nowIso, nowIso, specCorrId)
      .run();
    await handleQueue(
      {
        queue: "ai-company-os-domain-events",
        messages: [
          {
            id: "msg-spec-1",
            timestamp: new Date(),
            attempts: 1,
            body: {
              event_id: evtId,
              event_version: 1,
              org_id: org.id,
              room_id: nestedRoomId,
              type: "task.created",
              actor_type: "human",
              actor_id: ownerId,
              subject_type: "task",
              subject_id: specTaskId,
              seq: 1,
              correlation_id: specCorrId,
              causation_id: `cause_${evtId}`,
              occurred_at: nowIso,
              idempotency_key: `idem_${evtId}`,
              payload: {
                from_state: null,
                to_state: "CREATED",
                assignee_id: null,
                handoff_count: 0,
                human_review_required: 0,
                pause_reason: null,
              },
            },
            ack,
            retry,
          },
        ],
        ackAll: () => {},
        retryAll: () => {},
      } as unknown as MessageBatch<unknown>,
      queueEnv,
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(enqueuedPushJobs).toHaveLength(0);

    // 6. v10-live-domain-workflows sync-live catches nested 2-hop speculative branch recursively
    const nestedProdId = `cpr_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(
      `INSERT INTO w4_commerce_products (
         id, org_id, room_id, sku, title, locale, description, price_cents, currency,
         image_url, publish_channel, publish_status, approved_by, approved_at, published_at,
         created_at, updated_at
       ) VALUES (?, ?, ?, 'SKU-NESTED-1', 'Nested Lamp', 'en', 'Desc', 5500, 'USD',
                 NULL, 'shopify', 'approved', ?, ?, NULL, ?, ?)`,
    )
      .bind(nestedProdId, org.id, nestedRoomId, ownerId, nowIso, nowIso, nowIso)
      .run();

    const nestedSync = await apiJson<{
      ok: boolean;
      shadow_mode: boolean;
      external_mutated: boolean;
      phases: { commit: { status: string } };
    }>(
      makeEnv({ V10_TIME_TRAVEL_BRANCHING_ENABLED: "0" }),
      "POST",
      `/orgs/${org.id}/rooms/${nestedRoomId}/commerce/products/${nestedProdId}/sync-live`,
      { token: ownerToken, body: {} },
    );
    expect(nestedSync.status).toBe(200);
    expect(nestedSync.data.shadow_mode).toBe(true);
    expect(nestedSync.data.external_mutated).toBe(false);
    expect(nestedSync.data.phases.commit.status).toBe("shadow_intercepted");

    const prodAfter = await env.DB.prepare(
      `SELECT publish_status FROM w4_commerce_products WHERE id = ?`,
    )
      .bind(nestedProdId)
      .first<{ publish_status: string }>();
    expect(prodAfter?.publish_status).toBe("approved");

    // All 6 intercepted outbound actions recorded on ancestor speculative branch with canonical schema & redaction
    const shadowLog = await readShadowLog(specBranchId);
    expect(shadowLog).toHaveLength(6);
    expect(JSON.stringify(shadowLog)).not.toContain(fakeSecret);
    expect(
      shadowLog.every((e) => typeof e.id === "string" && typeof e.captured_at === "string"),
    ).toBe(true);

    // 7. Honest github/pr-inline-review flags (github_synced: false, recorded_only: true)
    const reviewRes = await apiJson<{
      ok: boolean;
      github_synced: boolean;
      recorded_only: boolean;
      review: { id: string };
    }>(onEnv, "POST", `/orgs/${org.id}/rooms/${rootRoom.id}/github/pr-inline-review`, {
      token: ownerToken,
      body: {
        repo: "hello-tako/roomAgent",
        pr_number: 7,
        commit_id: "0123456789abcdef",
        path: "apps/api/src/index.ts",
        line: 10,
        body: "Looks good.",
      },
    });
    expect(reviewRes.status).toBe(201);
    expect(reviewRes.data.github_synced).toBe(false);
    expect(reviewRes.data.recorded_only).toBe(true);
    expect(reviewRes.data.review.id).toBeTruthy();
  });

  it("fails closed with 503 WORKTREE_RUNTIME_UNCONFIGURED on deployed ENV without container/sandbox binding", async () => {
    const { store, org } = await createStudio("Worktree FailClosed Org");
    const ownerId = org.createdByUserId;
    const ownerToken = await issueHumanToken(org.id, ownerId);
    const room = await store.createRoom(org.id, { name: "Worktree Room", departmentId: null });
    const nowIso = new Date().toISOString();
    const periodEnd = new Date(Date.now() + 30 * 86_400_000).toISOString();

    await env.DB.prepare(
      `INSERT INTO billing_subscriptions (
         dodo_subscription_id, user_id, org_id, plan_code, provider_status,
         entitlement_status, seats, current_period_end, created_at, updated_at
       ) VALUES (?, ?, ?, 'pro_monthly', 'active', 'active', 1, ?, ?, ?)`,
    )
      .bind(
        `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
        ownerId,
        org.id,
        periodEnd,
        nowIso,
        nowIso,
      )
      .run();

    for (const deployedEnv of ["prod-kumiro", "staging-kumiro", "production", "staging", "dark"]) {
      const res = await apiJson<{ error: { code: string } }>(
        makeEnv({
          ENV: deployedEnv,
          ACCESS_TEAM_DOMAIN: undefined,
          ACCESS_AUD: undefined,
          OAUTH_ENABLED: "1",
          CF_WORKTREE_CONTAINER: undefined,
          CF_SANDBOX: undefined,
        }),
        "POST",
        `/orgs/${org.id}/rooms/${room.id}/worktrees`,
        {
          token: ownerToken,
          body: {
            repo_slug: "hello-tako/roomagent",
            branch_name: "feat/check-fail-closed",
            command: "echo hi",
          },
        },
      );
      expect(res.status, `ENV=${deployedEnv}`).toBe(503);
      expect(res.data.error.code, `ENV=${deployedEnv}`).toBe("WORKTREE_RUNTIME_UNCONFIGURED");
    }

    // Local env continues to allow the mock adapter
    const localRes = await apiJson<{ worktree: { adapter: string; exit_code: number } }>(
      makeEnv({ ENV: "local", CF_WORKTREE_CONTAINER: undefined, CF_SANDBOX: undefined }),
      "POST",
      `/orgs/${org.id}/rooms/${room.id}/worktrees`,
      {
        token: ownerToken,
        body: {
          repo_slug: "hello-tako/roomagent",
          branch_name: "feat/local-ok",
          command: "echo hi",
        },
      },
    );
    expect(localRes.status).toBe(201);
    expect(localRes.data.worktree.adapter).toBe("mock");
    expect(localRes.data.worktree.exit_code).toBe(0);
  });

  it("fails closed with 503 MERKLE_SIGNING_KEY_UNCONFIGURED on dark and unrecognized non-local envs", async () => {
    const { org } = await createStudio("Compliance Dark Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);

    for (const nonLocal of ["dark", "staging-kumiro", "prod-kumiro", "preview-canary"]) {
      const res = await apiJson<{ error: { code: string } }>(
        makeEnv({
          ENV: nonLocal,
          ACCESS_TEAM_DOMAIN: undefined,
          ACCESS_AUD: undefined,
          OAUTH_ENABLED: "1",
          MERKLE_SIGNING_KEY_PKCS8_B64: "",
        }),
        "POST",
        `/orgs/${org.id}/compliance/evidence-bundles`,
        { token: ownerToken, body: { framework: "all", window_days: 7, format: "json" } },
      );
      expect(res.status, `ENV=${nonLocal}`).toBe(503);
      expect(res.data.error.code, `ENV=${nonLocal}`).toBe("MERKLE_SIGNING_KEY_UNCONFIGURED");
    }

    const localRes = await apiJson<{ bundle: { id: string } }>(
      makeEnv({ ENV: "local", MERKLE_SIGNING_KEY_PKCS8_B64: "" }),
      "POST",
      `/orgs/${org.id}/compliance/evidence-bundles`,
      { token: ownerToken, body: { framework: "all", window_days: 7, format: "json" } },
    );
    expect(localRes.status).toBe(201);
    expect(localRes.data.bundle.id).toBeTruthy();
  });

  it("executes flushActiveSiemSinks and runPeriodicWatchdogScans cron helpers with flag gating and fault isolation", async () => {
    const { store, org } = await createStudio("Cron Sweep Org");
    const ownerId = org.createdByUserId;
    const ownerToken = await issueHumanToken(org.id, ownerId);
    const room = await store.createRoom(org.id, { name: "Cron Watchdog Room", departmentId: null });
    const emp = await hire(store, org.id, "Cron Agent");
    const onEnv = makeEnv();
    const offEnv = makeEnv({ V10_COMPLIANCE_SIEM_WATCHDOG_ENABLED: "0" });

    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM v10_siem_stream_sinks WHERE org_id = ?`).bind(org.id).run();
      await env.DB.prepare(`DELETE FROM v10_watchdog_incidents WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM leases WHERE org_id = ?`).bind(org.id).run();
    });

    // Flag off -> zero work
    const offSiem = await flushActiveSiemSinks(offEnv, 20);
    expect(offSiem).toEqual({ checked: 0, delivered: 0, failed: 0, events: 0 });
    const offWatchdog = await runPeriodicWatchdogScans(offEnv, 20);
    expect(offWatchdog).toEqual({ scanned: 0, findings: 0, incidents: 0, failed: 0 });

    // Create 1 healthy HTTP SIEM sink and 1 corrupt sink (must not block healthy sink)
    const siemUrl = "https://siem.partner.example/ocsf";
    let deliveredBatches = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
        return publicDnsResponse(input);
      }
      if (url === siemUrl) {
        deliveredBatches += 1;
        return new Response('{"ok":true}', { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const createdSink = await apiJson<{ sink: { id: string } }>(
      onEnv,
      "POST",
      `/orgs/${org.id}/enterprise/siem-sinks`,
      {
        token: ownerToken,
        body: {
          name: "Healthy OCSF Sink",
          provider: "generic_ocsf",
          endpoint_url: siemUrl,
          signing_secret: ["siem_signing", "secret_cron_123456"].join("_"),
          min_severity_id: 1,
        },
      },
    );
    expect(createdSink.status).toBe(201);
    const healthySinkId = createdSink.data.sink.id;

    const nowIso = new Date().toISOString();
    const brokenSinkId = `siem_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(
      `INSERT INTO v10_siem_stream_sinks (
         id, org_id, name, provider, endpoint_url, auth_header_name, signing_secret_enc,
         min_severity_id, cursor_seq, consecutive_failures, status, created_by, created_at, updated_at
       ) VALUES (?, ?, 'Broken Sink', 'generic_ocsf', ?, 'Authorization', 'enc:v2:bad:1:00:00',
                 1, 0, 0, 'active', ?, ?, ?)`,
    )
      .bind(brokenSinkId, org.id, siemUrl, ownerId, nowIso, nowIso)
      .run();

    await appendImmutableAuditEvent(
      env.DB,
      {
        orgId: org.id,
        actorType: "human",
        actorId: ownerId,
        category: "role.change",
        action: "test.cron.siem_event",
      },
      { auditChainKey: TEST_AUDIT_CHAIN_KEY },
    );

    const siemResult = await flushActiveSiemSinks(onEnv, 50);
    expect(siemResult.delivered).toBeGreaterThanOrEqual(1);
    expect(siemResult.failed).toBeGreaterThanOrEqual(1);
    expect(deliveredBatches).toBe(1);

    const healthyAfter = await env.DB.prepare(
      `SELECT cursor_seq, last_delivered_at FROM v10_siem_stream_sinks WHERE id = ?`,
    )
      .bind(healthySinkId)
      .first<{ cursor_seq: number; last_delivered_at: string | null }>();
    expect(healthyAfter?.cursor_seq).toBeGreaterThanOrEqual(1);
    expect(healthyAfter?.last_delivered_at).toBeTruthy();

    // Seed expired lease in room and verify runPeriodicWatchdogScans heals it
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const taskId = createId("task");
    const leaseId = createId("lse");
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO tasks (
           id, org_id, title, objective, state, creator_type, creator_id,
           assignee_id, room_id, handoff_count, human_review_required,
           pause_reason, version, created_at, updated_at, completion_policy, correlation_id
         ) VALUES (?, ?, 'Expired Lease Task', 'Obj', 'WORKING', 'human', ?, ?, ?, 0, 0, NULL, 1, ?, ?, 'NONE', ?)`,
      ).bind(taskId, org.id, ownerId, emp.id, room.id, nowIso, nowIso, createId("corr")),
      env.DB.prepare(
        `INSERT INTO leases (
           id, org_id, room_id, task_id, employee_id, repo, paths_json,
           status, acquired_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, 'kumiro/api', '["apps/api/**"]', 'active', ?, ?)`,
      ).bind(leaseId, org.id, room.id, taskId, emp.id, pastIso, pastIso),
    ]);

    const wdResult = await runPeriodicWatchdogScans(onEnv, 50);
    expect(wdResult.scanned).toBeGreaterThanOrEqual(1);
    expect(wdResult.incidents).toBeGreaterThanOrEqual(1);

    const leaseAfter = await env.DB.prepare(`SELECT status FROM leases WHERE id = ?`)
      .bind(leaseId)
      .first<{ status: string }>();
    expect(leaseAfter?.status).toBe("expired");
  });

  it("rewraps v10_commerce_connectors, v10_siem_stream_sinks, and inbound_webhook_hooks during /kms/rotate without aborting on corrupt rows", async () => {
    const { store, org } = await createStudio("KMS Rotate Complete Org");
    const ownerId = org.createdByUserId;
    const ownerToken = await issueHumanToken(org.id, ownerId);
    const room = await store.createRoom(org.id, { name: "KMS Room", departmentId: null });
    const onEnv = makeEnv();
    const nowIso = new Date().toISOString();

    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM v10_commerce_connectors WHERE org_id = ?`)
        .bind(org.id)
        .run();
      await env.DB.prepare(`DELETE FROM v10_siem_stream_sinks WHERE org_id = ?`).bind(org.id).run();
      await env.DB.prepare(`DELETE FROM inbound_webhook_hooks WHERE org_id = ?`).bind(org.id).run();
      await env.DB.prepare(`DELETE FROM w5_tool_connectors WHERE org_id = ?`).bind(org.id).run();
    });

    const commerceId = `v10cc_${crypto.randomUUID().replaceAll("-", "")}`;
    const siemId = `siem_${crypto.randomUUID().replaceAll("-", "")}`;
    const inboundId = `inh_${crypto.randomUUID().replaceAll("-", "")}`;
    const corruptConnId = `w5t_${crypto.randomUUID().replaceAll("-", "")}`;

    const ccSigningV1 = await encryptOrgEnvelopeV2(onEnv, org.id, "cc_signing_plain_abc");
    const ccTokenV1 = await encryptOrgEnvelopeV2(onEnv, org.id, "cc_api_token_plain_xyz");
    const siemSigningV1 = await encryptOrgEnvelopeV2(onEnv, org.id, "siem_signing_plain_123");
    const siemAuthV1 = await encryptOrgEnvelopeV2(onEnv, org.id, "siem_auth_plain_456");
    const inboundLegacyV1 = await protectSigningSecret(onEnv, "inbound_hook_plain_789");

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO v10_commerce_connectors (
           id, org_id, room_id, provider, shop_domain, signing_secret_enc, api_token_enc,
           status, auto_triage_tasks, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 'shopify', 'shop.example.com', ?, ?, 'active', 1, ?, ?, ?)`,
      ).bind(commerceId, org.id, room.id, ccSigningV1, ccTokenV1, ownerId, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO v10_siem_stream_sinks (
           id, org_id, name, provider, r2_prefix, auth_header_name, auth_secret_enc,
           signing_secret_enc, min_severity_id, cursor_seq, consecutive_failures, status,
           created_by, created_at, updated_at
         ) VALUES (?, ?, 'R2 Sink', 'r2_worm', ?, 'Authorization', ?, ?, 1, 0, 0, 'active', ?, ?, ?)`,
      ).bind(
        siemId,
        org.id,
        `siem-ocsf/${org.id}`,
        siemAuthV1,
        siemSigningV1,
        ownerId,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO inbound_webhook_hooks (
           id, org_id, room_id, name, signing_secret, target_action, status, created_by, created_at
         ) VALUES (?, ?, ?, 'Inbound Hook', ?, 'room.message', 'active', ?, ?)`,
      ).bind(inboundId, org.id, room.id, inboundLegacyV1, ownerId, nowIso),
      env.DB.prepare(
        `INSERT INTO w5_tool_connectors (
           id, org_id, room_id, provider, mode, target_ref, secret_enc, secret_hint,
           config_json, status, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 'webhook', 'read_write', 'https://hooks.partner.example/bad',
                   'enc:v2:malformed:99:deadbeef:bad', '...bad', '{}', 'active', ?, ?, ?)`,
      ).bind(corruptConnId, org.id, room.id, ownerId, nowIso, nowIso),
    ]);

    const rotated = await apiJson<{
      ok: boolean;
      active_version: number;
      rewrapped: {
        tool_connectors: number;
        webhooks: number;
        mcp_routers: number;
        commerce_connectors?: number;
        siem_stream_sinks?: number;
        inbound_webhook_hooks?: number;
      };
      rewrap_errors: number;
    }>(onEnv, "POST", `/orgs/${org.id}/security/kms/rotate`, {
      token: ownerToken,
      body: { rewrap_connectors: true },
    });
    expect(rotated.status).toBe(200);
    expect(rotated.data.ok).toBe(true);
    expect(rotated.data.active_version).toBe(2);
    expect(rotated.data.rewrapped).toEqual({
      tool_connectors: 0,
      webhooks: 0,
      mcp_routers: 0,
      commerce_connectors: 1,
      siem_stream_sinks: 1,
      inbound_webhook_hooks: 1,
    });
    expect(rotated.data.rewrap_errors).toBe(1);

    const ccAfter = await env.DB.prepare(
      `SELECT signing_secret_enc, api_token_enc FROM v10_commerce_connectors WHERE id = ?`,
    )
      .bind(commerceId)
      .first<{ signing_secret_enc: string; api_token_enc: string }>();
    expect(ccAfter?.signing_secret_enc.startsWith(`enc:v2:${org.id}:2:`)).toBe(true);
    expect(ccAfter?.api_token_enc.startsWith(`enc:v2:${org.id}:2:`)).toBe(true);
    expect(await decryptOrgEnvelopeV2(onEnv, org.id, ccAfter!.signing_secret_enc)).toBe(
      "cc_signing_plain_abc",
    );
    expect(await decryptOrgEnvelopeV2(onEnv, org.id, ccAfter!.api_token_enc)).toBe(
      "cc_api_token_plain_xyz",
    );

    const siemAfter = await env.DB.prepare(
      `SELECT signing_secret_enc, auth_secret_enc FROM v10_siem_stream_sinks WHERE id = ?`,
    )
      .bind(siemId)
      .first<{ signing_secret_enc: string; auth_secret_enc: string }>();
    expect(siemAfter?.signing_secret_enc.startsWith(`enc:v2:${org.id}:2:`)).toBe(true);
    expect(siemAfter?.auth_secret_enc.startsWith(`enc:v2:${org.id}:2:`)).toBe(true);
    expect(await decryptOrgEnvelopeV2(onEnv, org.id, siemAfter!.signing_secret_enc)).toBe(
      "siem_signing_plain_123",
    );
    expect(await decryptOrgEnvelopeV2(onEnv, org.id, siemAfter!.auth_secret_enc)).toBe(
      "siem_auth_plain_456",
    );

    const inboundAfter = await env.DB.prepare(
      `SELECT signing_secret FROM inbound_webhook_hooks WHERE id = ?`,
    )
      .bind(inboundId)
      .first<{ signing_secret: string }>();
    expect(inboundAfter?.signing_secret.startsWith(`enc:v2:${org.id}:2:`)).toBe(true);
    expect(await decryptOrgEnvelopeV2(onEnv, org.id, inboundAfter!.signing_secret)).toBe(
      "inbound_hook_plain_789",
    );

    const auditRow = await env.DB.prepare(
      `SELECT metadata_json FROM org_immutable_audit_logs
       WHERE org_id = ? AND action = 'v9.kms.dek.rotated'
       ORDER BY seq DESC LIMIT 1`,
    )
      .bind(org.id)
      .first<{ metadata_json: string }>();
    const meta = JSON.parse(auditRow!.metadata_json) as Record<string, unknown>;
    expect(meta.rewrapped_tool_connectors).toBe(0);
    expect(meta.rewrapped_webhooks).toBe(0);
    expect(meta.rewrapped_mcp_routers).toBe(0);
    expect(meta.rewrapped_commerce_connectors).toBe(1);
    expect(meta.rewrapped_siem_stream_sinks).toBe(1);
    expect(meta.rewrapped_inbound_webhook_hooks).toBe(1);
    expect(meta.rewrap_errors).toBe(1);
  });

  it("allows /orgs/:orgId/tokens when V10_PROTOCOL_MESH_ENABLED is enabled alone", async () => {
    const { org } = await createStudio("Token Gate Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);

    const allOff = await apiJson<{ error: { code: string } }>(
      makeEnv({
        V7_GATEWAY_ENABLED: "0",
        W5_PUBLIC_API_SDK_ENABLED: "0",
        V10_PROTOCOL_MESH_ENABLED: "0",
      }),
      "GET",
      `/orgs/${org.id}/tokens`,
      { token: ownerToken },
    );
    expect(allOff.status).toBe(404);

    const meshOnly = await apiJson<{ tokens: unknown[] }>(
      makeEnv({
        V7_GATEWAY_ENABLED: "0",
        W5_PUBLIC_API_SDK_ENABLED: "0",
        V10_PROTOCOL_MESH_ENABLED: "1",
      }),
      "GET",
      `/orgs/${org.id}/tokens`,
      { token: ownerToken },
    );
    expect(meshOnly.status).toBe(200);
    expect(Array.isArray(meshOnly.data.tokens)).toBe(true);
  });
});
