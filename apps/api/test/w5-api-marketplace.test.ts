import {
  artifactObjectKey,
  buildArtifactEvent,
  buildTaskEvent,
  sha256Hex,
} from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { verifyKumiroWebhookSignature } from "../../../sdks/typescript/src/index";
import { registerControlPlaneRoutes } from "../src/control-plane";
import { handleQueue } from "../src/events/consumer";
import { DOMAIN_EVENTS_QUEUE } from "../src/events/names";
import { generateGatewayToken, registerGatewayTokenRoutes } from "../src/gateway-auth";
import apiWorker from "../src/index";
import { registerV1RestRoutes } from "../src/v1-rest-route";
import { registerW5MarketplaceRoutes } from "../src/w5-marketplace";
import {
  dispatchW5PublicApiWebhooks,
  registerW5PublicApiSdkRoutes,
  withW5WebhookTestFetchers,
  type W5PublicApiOptions,
} from "../src/w5-public-api-sdk";
import { verifyWebhookSignature } from "../src/webhooks-route";
import { artifactStub, createStudio, hire, organizationStub, roomStub } from "./helpers";

type AppEnv = { Bindings: Env; Variables: { requestId: string } };

const defaultSafeDnsFetcher: typeof fetch = async () =>
  new Response(JSON.stringify({ Answer: [{ type: 1, data: "93.184.216.34" }] }), {
    status: 200,
    headers: { "content-type": "application/dns-json" },
  });

function createTrackingCtx() {
  const pending: Promise<unknown>[] = [];
  const execCtx = {
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise);
    },
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  return {
    execCtx,
    flush: async () => {
      while (pending.length > 0) {
        const batch = pending.splice(0, pending.length);
        await Promise.allSettled(batch);
      }
    },
  };
}

function createW5TestApp(
  webhookFetcher?: typeof fetch,
  dnsFetcher: typeof fetch = defaultSafeDnsFetcher,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const header = c.req.header("x-request-id");
    const requestId =
      header && /^[A-Za-z0-9_-]{8,80}$/.test(header)
        ? header
        : `req_${crypto.randomUUID().replaceAll("-", "")}`;
    c.set("requestId", requestId);
    await next();
  });
  registerControlPlaneRoutes(app);
  registerGatewayTokenRoutes(app);
  registerV1RestRoutes(app);
  const w5Opts: W5PublicApiOptions = {
    ...(webhookFetcher ? { webhookFetcher } : {}),
    dnsFetcher,
  };
  registerW5PublicApiSdkRoutes(app, w5Opts);
  registerW5MarketplaceRoutes(app);
  return app;
}

function w5Env(overrides: Record<string, string | undefined> = {}): Env {
  const base: Record<string, unknown> = {
    ...env,
    V7_GATEWAY_ENABLED: "1",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    W5_PUBLIC_API_SDK_ENABLED: "1",
    W5_MARKETPLACE_ENABLED: "1",
    MARKETPLACE_REVSHARE_ENABLED: "0",
    WEBHOOK_ENCRYPTION_KEY: "placeholder-w5-encryption-key-32ch",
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
  if (!issued.token) throw new Error("Missing human session token");
  return issued.token;
}

async function apiJson<T = Record<string, unknown>>(
  app: Pick<Hono<AppEnv>, "fetch">,
  testEnv: Env,
  method: string,
  path: string,
  bearer?: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
  executionCtx?: ExecutionContext,
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (bearer) {
    headers.authorization = `Bearer ${bearer}`;
  }
  let bodyStr: string | undefined;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    bodyStr = JSON.stringify(body);
  }
  const req = new Request(`https://placeholder-api.test${path}`, {
    method,
    headers,
    body: bodyStr,
  });
  const localTracker = executionCtx ? null : createTrackingCtx();
  const res = await app.fetch(req, testEnv, executionCtx ?? localTracker!.execCtx);
  const data = (await res.json()) as T;
  if (localTracker) {
    await localTracker.flush();
  }
  return { status: res.status, data };
}

async function issueBotPat(
  app: Pick<Hono<AppEnv>, "fetch">,
  testEnv: Env,
  orgId: string,
  ownerId: string,
  ownerBearer: string,
  roleCode: "manager" | "employee",
  displayName: string,
  scopes?: string[],
): Promise<{ employeeId: string; pat: string; tokenId: string }> {
  const store = (await import("./helpers")).testStore();
  const emp = await hire(store, orgId, displayName);
  const stub = organizationStub(orgId);
  const owner = { orgId, actorType: "human" as const, actorId: ownerId };
  await stub.adoptEmployee({ ...owner, employeeId: emp.id });
  const role = await store.getRoleByCode(orgId, roleCode);
  if (!role) throw new Error(`Missing role ${roleCode}`);
  await stub.assignRole({ ...owner, employeeId: emp.id, roleId: role.id });

  const issued = await apiJson<{ id: string; token: string }>(
    app,
    testEnv,
    "POST",
    `/orgs/${orgId}/tokens`,
    ownerBearer,
    {
      employee_id: emp.id,
      name: `${displayName} PAT`,
      ...(scopes ? { scopes } : {}),
    },
  );
  expect(issued.status).toBe(201);
  return { employeeId: emp.id, pat: issued.data.token, tokenId: issued.data.id };
}

async function issueHumanOAuthAccessToken(
  orgId: string,
  userId: string,
  scopes: string[],
): Promise<string> {
  const generated = await generateGatewayToken("oauth_access");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 3600 * 1000).toISOString();
  await env.DB.prepare(
    `INSERT INTO gateway_tokens
       (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
        scopes_json, name, expires_at, created_at, created_by_user_id)
     VALUES (?, ?, 'human', ?, 'oauth_access', ?, ?, ?, 'W5 Test OAuth', ?, ?, ?)`,
  )
    .bind(
      `tok_${crypto.randomUUID().replaceAll("-", "")}`,
      orgId,
      userId,
      generated.prefix,
      generated.hash,
      JSON.stringify(scopes),
      expiresAt,
      now.toISOString(),
      userId,
    )
    .run();
  return generated.raw;
}

function validPackManifest(id: string) {
  return {
    id,
    version: "1.0.0",
    name: "QA Release Pack",
    category: "dev",
    summary: "Automated release checklist, security review gate, and verification tasks.",
    room_template: {
      slug: `${id}-room`,
      default_name: "Release Readiness",
      brief: "Coordinate final QA verification, security audit, and release sign-off.",
      default_view: "board",
    },
    suggested_roles: [
      {
        role_id: "release-qa",
        label: "Release QA",
        instructions: "Execute smoke checks and attach evidence before release.",
        recommended_clients: ["claude-code", "codex-cli"],
      },
    ],
    tools: ["test_runner", "changelog_diff"],
    approval_gates: [
      {
        step_id: "final_signoff",
        action_kind: "release_approve",
        requires_human_approval: true,
      },
    ],
    workflow_steps: [
      {
        id: "final_signoff",
        title: "Human Release Sign-Off",
        owner_role: "release-qa",
        output_kind: "signoff_memo",
        sample_output: "All regression checks green; release approved.",
      },
    ],
    docs_md: "# QA Release Pack\n\nFollow release checklist and obtain human approval.",
    starter_prompts: ["Run the release verification checklist for v1.0.0."],
  };
}

describe("Wave W5-3 Public API v1 & W5-4 Community Marketplace", () => {
  it("gates W5-3 and W5-4 routes behind default-OFF feature flags (404 FEATURE_DISABLED)", async () => {
    const app = createW5TestApp();
    const { store, org } = await createStudio("W5 Flag Gate Org");
    const room = await store.createRoom(org.id, { name: "Gate Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);

    const offEnv = w5Env({
      V7_GATEWAY_ENABLED: "0",
      W5_PUBLIC_API_SDK_ENABLED: "0",
      W5_MARKETPLACE_ENABLED: "0",
    });

    const w53Checks: Array<[string, string, unknown?]> = [
      ["GET", "/v1/openapi.json"],
      ["GET", "/v1/status"],
      ["GET", `/v1/rooms/${room.id}/tasks`],
      ["POST", `/v1/rooms/${room.id}/tasks`, { title: "T", objective: "O" }],
      ["GET", "/v1/webhooks"],
      ["POST", "/v1/webhooks", { name: "H", target_url: "https://hooks.kumiro.example/a" }],
      ["DELETE", `/v1/webhooks/whk_${"a".repeat(32)}`],
      ["POST", `/v1/webhooks/whk_${"a".repeat(32)}/test`, {}],
    ];
    for (const [method, path, body] of w53Checks) {
      const res = await apiJson<{ error: { code: string } }>(
        app,
        offEnv,
        method,
        path,
        ownerToken,
        body,
      );
      expect(res.status).toBe(404);
      expect(res.data.error.code).toBe("FEATURE_DISABLED");
    }

    const w54Checks: Array<[string, string, unknown?]> = [
      ["GET", `/orgs/${org.id}/marketplace/listings`],
      ["GET", `/orgs/${org.id}/marketplace/installs`],
      ["POST", `/orgs/${org.id}/marketplace/listings`, {}],
      ["POST", `/orgs/${org.id}/marketplace/listings/mktl_${"a".repeat(32)}/moderate`, {}],
      ["POST", `/orgs/${org.id}/marketplace/listings/mktl_${"a".repeat(32)}/reviews`, {}],
      ["POST", `/orgs/${org.id}/marketplace/listings/mktl_${"a".repeat(32)}/install`, {}],
    ];
    for (const [method, path, body] of w54Checks) {
      const res = await apiJson<{ error: { code: string } }>(
        app,
        offEnv,
        method,
        path,
        ownerToken,
        body,
      );
      expect(res.status).toBe(404);
      expect(res.data.error.code).toBe("FEATURE_DISABLED");
    }
  });

  it("serves OpenAPI 3.1.0, validates /v1/status, room tasks, and /v1/webhooks CRUD + DoH SSRF + HMAC dispatch", async () => {
    const dispatchedRequests: Array<{
      url: string;
      headers: Record<string, string>;
      body: string;
    }> = [];
    const mockWebhookFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const body = typeof init?.body === "string" ? init.body : "";
      dispatchedRequests.push({ url, headers, body });
      return Response.json({ received: true }, { status: 200 });
    };

    const app = createW5TestApp(mockWebhookFetch, defaultSafeDnsFetcher);
    const testEnv = w5Env();

    const { store: storeA, org: orgA } = await createStudio("W5 API Org A");
    const ownerTokenA = await issueHumanToken(orgA.id, orgA.createdByUserId);
    const roomA = await storeA.createRoom(orgA.id, { name: "API Room A", departmentId: null });

    const { pat: managerPatA, employeeId: empManagerA } = await issueBotPat(
      app,
      testEnv,
      orgA.id,
      orgA.createdByUserId,
      ownerTokenA,
      "manager",
      "Manager Gateway Bot",
    );
    await roomStub(orgA.id, roomA.id).join({
      orgId: orgA.id,
      roomId: roomA.id,
      actorType: "human",
      actorId: orgA.createdByUserId,
      employeeId: empManagerA,
    });

    const adminOAuthA = await issueHumanOAuthAccessToken(orgA.id, orgA.createdByUserId, [
      "organization.policy.manage",
      "runtime.bind",
      "room.read",
      "task.read",
      "task.create",
    ]);

    const { pat: readOnlyPatA } = await issueBotPat(
      app,
      testEnv,
      orgA.id,
      orgA.createdByUserId,
      ownerTokenA,
      "employee",
      "ReadOnly Bot",
      ["room.read"],
    );

    const { org: orgB } = await createStudio("W5 API Org B");
    const adminOAuthB = await issueHumanOAuthAccessToken(orgB.id, orgB.createdByUserId, [
      "organization.policy.manage",
      "runtime.bind",
    ]);

    // 1. OpenAPI 3.1.0 ([MED-05] anyOf, requestBody, X-Idempotency-Key + 200 duplicate, org_id on webhooks, V7+W5 merged paths)
    const openapi = await apiJson<{
      openapi: string;
      paths: Record<string, Record<string, Record<string, unknown>>>;
      components: {
        securitySchemes: { BearerAuth: { scheme: string; bearerFormat: string } };
        schemas: Record<string, Record<string, unknown>>;
      };
    }>(app, testEnv, "GET", "/v1/openapi.json");
    expect(openapi.status).toBe(200);
    expect(openapi.data.openapi).toBe("3.1.0");
    expect(openapi.data.components.securitySchemes.BearerAuth.scheme).toBe("bearer");
    expect(openapi.data.components.securitySchemes.BearerAuth.bearerFormat).toBe(
      "kmr_bot_* | kmr_at_*",
    );
    expect(Object.keys(openapi.data.paths)).toEqual(
      expect.arrayContaining([
        "/v1/status",
        "/v1/me",
        "/v1/rooms",
        "/v1/rooms/{roomId}/messages",
        "/v1/rooms/{roomId}/tasks",
        "/v1/webhooks",
        "/orgs/{orgId}/marketplace/installs",
        "/v1/tasks", // Merged V7 path when V7_GATEWAY_ENABLED="1" and W5_PUBLIC_API_SDK_ENABLED="1"
      ]),
    );
    expect(openapi.data.components.schemas).toHaveProperty("IndustryPackManifest");
    expect(openapi.data.components.schemas).toHaveProperty("MarketplaceListing");
    const listingProps = openapi.data.components.schemas.MarketplaceListing?.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(listingProps?.manifest).toHaveProperty("anyOf");
    expect(listingProps?.manifest).not.toHaveProperty("oneOf");
    expect(openapi.data.paths["/v1/rooms/{roomId}/messages"]?.post?.responses).toHaveProperty(
      "200",
    );
    expect(openapi.data.paths["/v1/rooms/{roomId}/tasks"]?.post?.responses).toHaveProperty("200");
    expect(
      openapi.data.paths["/orgs/{orgId}/marketplace/listings"]?.post?.requestBody,
    ).toBeDefined();
    expect(
      openapi.data.paths["/orgs/{orgId}/marketplace/listings/{listingId}/moderate"]?.post
        ?.requestBody,
    ).toBeDefined();
    expect(
      openapi.data.paths["/orgs/{orgId}/marketplace/listings/{listingId}/reviews"]?.post
        ?.requestBody,
    ).toBeDefined();
    expect(
      openapi.data.paths["/orgs/{orgId}/marketplace/listings/{listingId}/install"]?.post
        ?.requestBody,
    ).toBeDefined();

    // 2. /v1/status
    const unauthStatus = await apiJson(app, testEnv, "GET", "/v1/status");
    expect(unauthStatus.status).toBe(401);

    const okStatus = await apiJson<{
      ok: boolean;
      api_version: string;
      org_id: string;
      scopes: string[];
    }>(app, testEnv, "GET", "/v1/status", readOnlyPatA);
    expect(okStatus.status).toBe(200);
    expect(okStatus.data).toEqual({
      ok: true,
      api_version: "v1",
      org_id: orgA.id,
      scopes: ["room.read"],
    });

    // 3. /v1/rooms/:roomId/tasks (via Bot PAT) + room_board projection
    const createdTask = await apiJson<{ task_id: string; state: string }>(
      app,
      testEnv,
      "POST",
      `/v1/rooms/${roomA.id}/tasks`,
      managerPatA,
      { title: "Verify SDK", objective: "Create and list room task via v1 API" },
    );
    expect(createdTask.status).toBe(201);
    expect(createdTask.data.task_id).toMatch(/^task_/);

    const boardRow = await env.DB.prepare(
      `SELECT task_id FROM room_board WHERE org_id = ? AND room_id = ? AND task_id = ?`,
    )
      .bind(orgA.id, roomA.id, createdTask.data.task_id)
      .first<{ task_id: string }>();
    expect(boardRow?.task_id).toBe(createdTask.data.task_id);

    const listedTasks = await apiJson<{
      room_id: string;
      tasks: Array<{ id: string; title: string }>;
    }>(app, testEnv, "GET", `/v1/rooms/${roomA.id}/tasks`, managerPatA);
    expect(listedTasks.status).toBe(200);
    expect(listedTasks.data.tasks.some((t) => t.id === createdTask.data.task_id)).toBe(true);

    // 4. /v1/webhooks least-privilege + SSRF rejection
    const lowScopeHook = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      "/v1/webhooks",
      readOnlyPatA,
      { name: "Blocked", target_url: "https://hooks.kumiro.example/ok" },
    );
    expect(lowScopeHook.status).toBe(403);
    expect(lowScopeHook.data.error.code).toBe("insufficient_scope");

    for (const unsafeUrl of [
      "http://hooks.kumiro.example/insecure",
      "https://127.0.0.1/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://localhost/hook",
      "https://[::1]/hook",
      "https://10.0.0.5/hook",
    ]) {
      const rejected = await apiJson<{ error: { code: string } }>(
        app,
        testEnv,
        "POST",
        "/v1/webhooks",
        adminOAuthA,
        { name: "Unsafe", target_url: unsafeUrl },
      );
      expect(rejected.status).toBe(400);
    }

    // 5. Webhook create + list + signed /test dispatch + cross-org isolation + delete
    const createdHook = await apiJson<{
      webhook: { id: string; secret_hint: string; target_url: string };
      signing_secret: string;
    }>(app, testEnv, "POST", "/v1/webhooks", adminOAuthA, {
      name: "Staging Relay",
      target_url: "https://hooks.kumiro.example/events",
      events: ["room.message", "task.updated"],
    });
    expect(createdHook.status).toBe(201);
    const webhookId = createdHook.data.webhook.id;
    const signingSecret = createdHook.data.signing_secret;
    expect(signingSecret.startsWith("whsec_")).toBe(true);
    expect(createdHook.data.webhook.secret_hint).not.toBe(signingSecret);

    const listA = await apiJson<{ webhooks: Array<Record<string, unknown>> }>(
      app,
      testEnv,
      "GET",
      "/v1/webhooks",
      adminOAuthA,
    );
    expect(listA.status).toBe(200);
    expect(listA.data.webhooks).toHaveLength(1);
    expect(listA.data.webhooks[0]).not.toHaveProperty("secret_enc");
    expect(listA.data.webhooks[0]).not.toHaveProperty("signing_secret");

    const testDispatch = await apiJson<{
      ok: boolean;
      delivered: boolean;
      signature_header: string;
    }>(app, testEnv, "POST", `/v1/webhooks/${webhookId}/test`, adminOAuthA, {});
    expect(testDispatch.status).toBe(200);
    expect(testDispatch.data.ok).toBe(true);
    expect(testDispatch.data.delivered).toBe(true);
    expect(testDispatch.data.signature_header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(dispatchedRequests).toHaveLength(1);

    const dispatched = dispatchedRequests[0]!;
    expect(dispatched.url).toBe("https://hooks.kumiro.example/events");
    const sigHeader = dispatched.headers["x-kumiro-signature"];
    expect(await verifyWebhookSignature(signingSecret, sigHeader, dispatched.body)).toBe(true);
    expect(await verifyKumiroWebhookSignature(signingSecret, sigHeader, dispatched.body)).toBe(
      true,
    );

    // Cross-org isolation
    const listB = await apiJson<{ webhooks: unknown[] }>(
      app,
      testEnv,
      "GET",
      "/v1/webhooks",
      adminOAuthB,
    );
    expect(listB.status).toBe(200);
    expect(listB.data.webhooks).toHaveLength(0);

    const delB = await apiJson(app, testEnv, "DELETE", `/v1/webhooks/${webhookId}`, adminOAuthB);
    expect(delB.status).toBe(404);

    // Delete from Org A
    const delA = await apiJson<{ deleted: boolean }>(
      app,
      testEnv,
      "DELETE",
      `/v1/webhooks/${webhookId}`,
      adminOAuthA,
    );
    expect(delA.status).toBe(200);
    expect(delA.data.deleted).toBe(true);

    const afterDel = await apiJson<{ webhooks: unknown[] }>(
      app,
      testEnv,
      "GET",
      "/v1/webhooks",
      adminOAuthA,
    );
    expect(afterDel.data.webhooks).toHaveLength(0);
  });

  it("enforces marketplace pack validation, draft privacy, moderation audit, ratings, $0 install, and D2 revshare guardrail", async () => {
    const app = createW5TestApp();
    const freeOnlyEnv = w5Env({ MARKETPLACE_REVSHARE_ENABLED: "0" });

    const { store: storeA, org: orgA } = await createStudio("Publisher Org A");
    const ownerTokenA = await issueHumanToken(orgA.id, orgA.createdByUserId);
    const roomA = await storeA.createRoom(orgA.id, { name: "Org A Target", departmentId: null });

    const { store: storeB, org: orgB } = await createStudio("Consumer Org B");
    const ownerTokenB = await issueHumanToken(orgB.id, orgB.createdByUserId);
    const roomB = await storeB.createRoom(orgB.id, { name: "Org B Target", departmentId: null });

    // Add a regular human member to Org B to test non-admin moderation block & multi-reviewer averages
    const memberB = await storeB.createHumanUser({ displayName: "Org B Member" });
    await organizationStub(orgB.id).upsertHumanMember({
      orgId: orgB.id,
      actorType: "human",
      actorId: orgB.createdByUserId,
      targetUserId: memberB.id,
      role: "member",
    });
    const memberTokenB = await issueHumanToken(orgB.id, memberB.id);

    // 1. Invalid pack manifest rejected
    const invalidPack = await apiJson<{ error: { code: string } }>(
      app,
      freeOnlyEnv,
      "POST",
      `/orgs/${orgA.id}/marketplace/listings`,
      ownerTokenA,
      {
        slug: "broken-pack",
        kind: "pack",
        name: "Broken Pack",
        summary: "Missing required pack fields for schema validation.",
        version: "1.0.0",
        manifest: { id: "broken" },
      },
    );
    expect(invalidPack.status).toBe(400);
    expect(invalidPack.data.error.code).toBe("INVALID_PACK_MANIFEST");

    // 2. Paid listing rejected with 409 PAID_LISTINGS_DISABLED when MARKETPLACE_REVSHARE_ENABLED="0"
    const paidBlocked = await apiJson<{ error: { code: string } }>(
      app,
      freeOnlyEnv,
      "POST",
      `/orgs/${orgA.id}/marketplace/listings`,
      ownerTokenA,
      {
        slug: "paid-qa-pack",
        kind: "pack",
        name: "Paid QA Pack",
        summary: "Paid listing should be blocked when revshare flag is OFF.",
        version: "1.0.0",
        manifest: validPackManifest("paid-qa-pack"),
        price_cents: 1500,
      },
    );
    expect(paidBlocked.status).toBe(409);
    expect(paidBlocked.data.error.code).toBe("PAID_LISTINGS_DISABLED");

    // 3. Submit valid $0 pack listing -> starts pending
    const submittedPack = await apiJson<{
      ok: boolean;
      listing: { id: string; moderation_status: string; price_cents: number };
    }>(app, freeOnlyEnv, "POST", `/orgs/${orgA.id}/marketplace/listings`, ownerTokenA, {
      slug: "qa-release-pack",
      kind: "pack",
      name: "QA Release Pack",
      summary: "End-to-end release readiness pack with human signoff gate.",
      version: "1.0.0",
      manifest: validPackManifest("qa-release-pack"),
      price_cents: 0,
    });
    expect(submittedPack.status).toBe(201);
    const packListingId = submittedPack.data.listing.id;
    expect(submittedPack.data.listing.moderation_status).toBe("pending");
    expect(submittedPack.data.listing.price_cents).toBe(0);

    // 4. Draft isolation: Org B cannot see Org A's pending draft, nor moderate/review/install it
    const listOrgB = await apiJson<{ can_moderate: boolean; listings: Array<{ id: string }> }>(
      app,
      freeOnlyEnv,
      "GET",
      `/orgs/${orgB.id}/marketplace/listings`,
      ownerTokenB,
    );
    expect(listOrgB.status).toBe(200);
    expect(listOrgB.data.can_moderate).toBe(false);
    expect(listOrgB.data.listings).toHaveLength(0);

    const listOrgBPending = await apiJson<{ listings: Array<{ id: string }> }>(
      app,
      freeOnlyEnv,
      "GET",
      `/orgs/${orgB.id}/marketplace/listings?status=pending`,
      ownerTokenB,
    );
    expect(listOrgBPending.status).toBe(200);
    expect(listOrgBPending.data.listings).toHaveLength(0);

    const crossMod = await apiJson(
      app,
      freeOnlyEnv,
      "POST",
      `/orgs/${orgB.id}/marketplace/listings/${packListingId}/moderate`,
      ownerTokenB,
      { decision: "approved" },
    );
    expect(crossMod.status).toBe(404);

    // Org A CAN see its own pending draft
    const listOrgA = await apiJson<{ listings: Array<{ id: string; moderation_status: string }> }>(
      app,
      freeOnlyEnv,
      "GET",
      `/orgs/${orgA.id}/marketplace/listings?status=pending`,
      ownerTokenA,
    );
    expect(listOrgA.status).toBe(200);
    expect(listOrgA.data.listings.map((l) => l.id)).toEqual([packListingId]);

    // 5. Publisher Org A CANNOT self-approve for global distribution; platform moderator CAN approve + audit entry
    const selfApproveDenied = await apiJson<{ error: { code: string } }>(
      app,
      freeOnlyEnv,
      "POST",
      `/orgs/${orgA.id}/marketplace/listings/${packListingId}/moderate`,
      ownerTokenA,
      { decision: "approved", note: "Self approve attempt." },
    );
    expect(selfApproveDenied.status).toBe(403);
    expect(selfApproveDenied.data.error.code).toBe("MODERATOR_PRIVILEGE_REQUIRED");

    const moderatorEnv = w5Env({
      MARKETPLACE_REVSHARE_ENABLED: "0",
      MARKETPLACE_MODERATOR_USER_IDS: orgA.createdByUserId,
    });
    const approved = await apiJson<{
      ok: boolean;
      listing: { moderation_status: string; moderation_note: string | null };
    }>(
      app,
      moderatorEnv,
      "POST",
      `/orgs/${orgA.id}/marketplace/listings/${packListingId}/moderate`,
      ownerTokenA,
      { decision: "approved", note: "Verified manifest and safe prompts." },
    );
    expect(approved.status).toBe(200);
    expect(approved.data.listing.moderation_status).toBe("approved");

    const reModerate = await apiJson<{ error: { code: string } }>(
      app,
      moderatorEnv,
      "POST",
      `/orgs/${orgA.id}/marketplace/listings/${packListingId}/moderate`,
      ownerTokenA,
      { decision: "rejected" },
    );
    expect(reModerate.status).toBe(409);
    expect(reModerate.data.error.code).toBe("INVALID_TRANSITION");

    const auditRow = await env.DB.prepare(
      `SELECT action, target_id FROM org_immutable_audit_logs WHERE org_id = ? AND target_id = ? AND action = 'w5.marketplace.listing_approved'`,
    )
      .bind(orgA.id, packListingId)
      .first<{ action: string; target_id: string }>();
    expect(auditRow?.action).toBe("w5.marketplace.listing_approved");

    // Now Org B sees it with kind & search query filters
    const filteredB = await apiJson<{ listings: Array<{ id: string }> }>(
      app,
      freeOnlyEnv,
      "GET",
      `/orgs/${orgB.id}/marketplace/listings?kind=pack&q=release`,
      ownerTokenB,
    );
    expect(filteredB.status).toBe(200);
    expect(filteredB.data.listings.map((l) => l.id)).toEqual([packListingId]);

    // 6. Ratings 1..5 + recalculation across upsert & multiple reviewers
    const badRating = await apiJson(
      app,
      freeOnlyEnv,
      "POST",
      `/orgs/${orgB.id}/marketplace/listings/${packListingId}/reviews`,
      ownerTokenB,
      { rating: 6, comment: "Out of range" },
    );
    expect(badRating.status).toBe(400);

    const rev1 = await apiJson<{
      listing: { id: string; slug: string; name: string; rating_avg: number; rating_count: number };
    }>(
      app,
      freeOnlyEnv,
      "POST",
      `/orgs/${orgB.id}/marketplace/listings/${packListingId}/reviews`,
      ownerTokenB,
      { rating: 5, comment: "Great pack!" },
    );
    expect(rev1.status).toBe(200);
    expect(rev1.data.listing).toMatchObject({
      id: packListingId,
      slug: "qa-release-pack",
      name: "QA Release Pack",
      rating_avg: 5,
      rating_count: 1,
    });

    const rev2 = await apiJson<{
      listing: { id: string; slug: string; rating_avg: number; rating_count: number };
    }>(
      app,
      freeOnlyEnv,
      "POST",
      `/orgs/${orgB.id}/marketplace/listings/${packListingId}/reviews`,
      memberTokenB,
      { rating: 3, comment: "Useful defaults." },
    );
    expect(rev2.status).toBe(200);
    expect(rev2.data.listing).toMatchObject({
      id: packListingId,
      slug: "qa-release-pack",
      rating_avg: 4,
      rating_count: 2,
    });

    // Non-admin member cannot moderate another listing
    const memberModAttempt = await apiJson(
      app,
      freeOnlyEnv,
      "POST",
      `/orgs/${orgB.id}/marketplace/listings/${packListingId}/moderate`,
      memberTokenB,
      { decision: "rejected" },
    );
    expect(memberModAttempt.status).toBe(403);

    // 7. 1-click $0 install (rejects foreign room_id, succeeds on own room_id)
    const foreignRoomInstall = await apiJson(
      app,
      freeOnlyEnv,
      "POST",
      `/orgs/${orgB.id}/marketplace/listings/${packListingId}/install`,
      ownerTokenB,
      { room_id: roomA.id },
    );
    expect(foreignRoomInstall.status).toBe(404);

    const installFree = await apiJson<{
      ok: boolean;
      install: { id: string; charged_cents: number; room_id: string };
      listing: { install_count: number };
      pack_readiness: { pack_id: string; workflow_steps_count: number };
    }>(
      app,
      freeOnlyEnv,
      "POST",
      `/orgs/${orgB.id}/marketplace/listings/${packListingId}/install`,
      ownerTokenB,
      { room_id: roomB.id },
    );
    expect(installFree.status).toBe(201);
    expect(installFree.data.install.charged_cents).toBe(0);
    expect(installFree.data.install.room_id).toBe(roomB.id);
    expect(installFree.data.listing.install_count).toBe(1);
    expect(installFree.data.pack_readiness.pack_id).toBe("qa-release-pack");

    // 8. Paid listing & revshare ledger when MARKETPLACE_REVSHARE_ENABLED="1" vs disabled when "0"
    const revshareEnv = w5Env({
      MARKETPLACE_REVSHARE_ENABLED: "1",
      MARKETPLACE_DEFAULT_REVSHARE_BPS: "2500",
      MARKETPLACE_MODERATOR_TOKEN: "placeholder-mod-token-secret",
    });

    const submittedPaidAgent = await apiJson<{
      listing: { id: string; price_cents: number; revshare_bps: number };
    }>(app, revshareEnv, "POST", `/orgs/${orgA.id}/marketplace/listings`, ownerTokenA, {
      slug: "pro-security-agent",
      kind: "agent",
      name: "Pro Security Agent",
      summary: "Automated vulnerability reviewer for pull requests and rooms.",
      version: "1.2.0",
      manifest: {
        role: "security",
        instructions: "Inspect diffs for credential leaks and SSRF vulnerabilities.",
        tools: ["diff_scanner"],
      },
      price_cents: 4000,
    });
    expect(submittedPaidAgent.status).toBe(201);
    expect(submittedPaidAgent.data.listing.price_cents).toBe(4000);
    expect(submittedPaidAgent.data.listing.revshare_bps).toBe(2500);
    const paidAgentId = submittedPaidAgent.data.listing.id;

    // Platform moderator cross-org pending queue visibility ([MED-07.1])
    const crossPendingAsMod = await apiJson<{
      can_moderate: boolean;
      listings: Array<{ id: string; moderation_status: string }>;
    }>(
      app,
      revshareEnv,
      "GET",
      `/orgs/${orgB.id}/marketplace/listings?status=pending`,
      ownerTokenB,
      undefined,
      { "x-marketplace-moderator-token": "placeholder-mod-token-secret" },
    );
    expect(crossPendingAsMod.status).toBe(200);
    expect(crossPendingAsMod.data.can_moderate).toBe(true);
    expect(crossPendingAsMod.data.listings.some((l) => l.id === paidAgentId)).toBe(true);

    // Approve via platform moderator token from Org B endpoint
    const modByPlatformToken = await apiJson<{ listing: { moderation_status: string } }>(
      app,
      revshareEnv,
      "POST",
      `/orgs/${orgB.id}/marketplace/listings/${paidAgentId}/moderate`,
      undefined,
      { decision: "approved", note: "Approved by platform moderator." },
      { "x-marketplace-moderator-token": "placeholder-mod-token-secret" },
    );
    expect(modByPlatformToken.status).toBe(200);
    expect(modByPlatformToken.data.listing.moderation_status).toBe("approved");

    // Paid listing MUST be hidden from GET listings when MARKETPLACE_REVSHARE_ENABLED="0" ([LOW-03])
    const freeCatalogList = await apiJson<{ listings: Array<{ id: string }> }>(
      app,
      freeOnlyEnv,
      "GET",
      `/orgs/${orgB.id}/marketplace/listings`,
      ownerTokenB,
    );
    expect(freeCatalogList.status).toBe(200);
    expect(freeCatalogList.data.listings.some((l) => l.id === paidAgentId)).toBe(false);

    // Installing paid listing while MARKETPLACE_REVSHARE_ENABLED="0" MUST fail with 409 PAID_LISTINGS_DISABLED
    const installWhileRevshareOff = await apiJson<{ error: { code: string } }>(
      app,
      freeOnlyEnv,
      "POST",
      `/orgs/${orgB.id}/marketplace/listings/${paidAgentId}/install`,
      ownerTokenB,
      {},
    );
    expect(installWhileRevshareOff.status).toBe(409);
    expect(installWhileRevshareOff.data.error.code).toBe("PAID_LISTINGS_DISABLED");

    // Non-admin member cannot install org-wide or paid listings ([MED-07.2])
    const memberPaidDenied = await apiJson<{ error: { code: string } }>(
      app,
      revshareEnv,
      "POST",
      `/orgs/${orgB.id}/marketplace/listings/${paidAgentId}/install`,
      memberTokenB,
      {},
    );
    expect(memberPaidDenied.status).toBe(403);
    expect(memberPaidDenied.data.error.code).toBe("FORBIDDEN");

    // Installing paid listing while MARKETPLACE_REVSHARE_ENABLED="1" records revshare_ledger_json
    const installPaid = await apiJson<{
      install: {
        id: string;
        charged_cents: number;
        revshare_ledger: {
          gross_cents: number;
          revshare_bps: number;
          platform_fee_cents: number;
          publisher_net_cents: number;
        };
      };
      listing: { install_count: number };
    }>(
      app,
      revshareEnv,
      "POST",
      `/orgs/${orgB.id}/marketplace/listings/${paidAgentId}/install`,
      ownerTokenB,
      {},
    );
    expect(installPaid.status).toBe(201);
    expect(installPaid.data.install.charged_cents).toBe(4000);
    expect(installPaid.data.install.revshare_ledger).toMatchObject({
      gross_cents: 4000,
      revshare_bps: 2500,
      platform_fee_cents: 1000,
      publisher_net_cents: 3000,
    });
    expect(installPaid.data.listing.install_count).toBe(1);
  });

  it("[HIGH-01] supports PAT issuance and full W5 Public API v1 surface on the real index.ts Worker when V7_GATEWAY_ENABLED=0", async () => {
    const { store, org } = await createStudio("W5 Real Router V7-Off Org");
    const room = await store.createRoom(org.id, { name: "V7 Off Room", departmentId: null });
    const ownerSession = await issueHumanToken(org.id, org.createdByUserId);

    const v7OffEnv = w5Env({
      V7_GATEWAY_ENABLED: "0",
      W5_PUBLIC_API_SDK_ENABLED: "1",
    });

    // 1. Mint Bot PAT on real index.ts router while V7_GATEWAY_ENABLED="0"
    const minted = await issueBotPat(
      apiWorker,
      v7OffEnv,
      org.id,
      org.createdByUserId,
      ownerSession,
      "manager",
      "V7 Off SDK Bot",
      ["room.read", "room.message.send", "task.read", "task.create"],
    );
    expect(minted.pat).toMatch(/^kmr_bot_[0-9a-f]{64}$/);

    await roomStub(org.id, room.id).join({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: minted.employeeId,
    });

    const listedPats = await apiJson<{ tokens: Array<{ id: string }> }>(
      apiWorker,
      v7OffEnv,
      "GET",
      `/orgs/${org.id}/tokens`,
      ownerSession,
    );
    expect(listedPats.status).toBe(200);
    expect(listedPats.data.tokens.some((t) => t.id === minted.tokenId)).toBe(true);

    // 2. V7-only endpoints remain 404 FEATURE_DISABLED when V7_GATEWAY_ENABLED="0"
    const v7OnlyHook = await apiJson<{ error: { code: string } }>(
      apiWorker,
      v7OffEnv,
      "GET",
      `/orgs/${org.id}/webhooks`,
      ownerSession,
    );
    expect(v7OnlyHook.status).toBe(404);
    expect(v7OnlyHook.data.error.code).toBe("FEATURE_DISABLED");

    const v7OnlyTasks = await apiJson<{ error: { code: string } }>(
      apiWorker,
      v7OffEnv,
      "GET",
      "/v1/tasks",
      minted.pat,
    );
    expect(v7OnlyTasks.status).toBe(404);
    expect(v7OnlyTasks.data.error.code).toBe("FEATURE_DISABLED");

    // 3. W5 OpenAPI when V7="0" omits V7-only /v1/tasks, whereas V7="1" & W5="0" serves V7 spec
    const oapiW5Only = await apiJson<{ paths: Record<string, unknown> }>(
      apiWorker,
      v7OffEnv,
      "GET",
      "/v1/openapi.json",
    );
    expect(oapiW5Only.status).toBe(200);
    expect(oapiW5Only.data.paths).toHaveProperty("/v1/status");
    expect(oapiW5Only.data.paths).toHaveProperty("/v1/rooms/{roomId}/messages");
    expect(oapiW5Only.data.paths).not.toHaveProperty("/v1/tasks");

    // 4. /v1/status, /v1/me, /v1/rooms, /v1/rooms/:roomId/messages (POST + GET + after_seq), /v1/rooms/:roomId/tasks
    const statusRes = await apiJson<{ ok: boolean; org_id: string }>(
      apiWorker,
      v7OffEnv,
      "GET",
      "/v1/status",
      minted.pat,
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.data.org_id).toBe(org.id);

    const meRes = await apiJson<{ actor_id: string; org_id: string }>(
      apiWorker,
      v7OffEnv,
      "GET",
      "/v1/me",
      minted.pat,
    );
    expect(meRes.status).toBe(200);
    expect(meRes.data.actor_id).toBe(minted.employeeId);

    const roomsRes = await apiJson<{ rooms: Array<{ id: string }> }>(
      apiWorker,
      v7OffEnv,
      "GET",
      "/v1/rooms",
      minted.pat,
    );
    expect(roomsRes.status).toBe(200);
    expect(roomsRes.data.rooms.map((r) => r.id)).toEqual([room.id]);

    const msg1 = await apiJson<{ seq: number }>(
      apiWorker,
      v7OffEnv,
      "POST",
      `/v1/rooms/${room.id}/messages`,
      minted.pat,
      { text: "First W5 message" },
    );
    expect(msg1.status).toBe(201);

    const msg2 = await apiJson<{ seq: number }>(
      apiWorker,
      v7OffEnv,
      "POST",
      `/v1/rooms/${room.id}/messages`,
      minted.pat,
      { text: "Second W5 message" },
    );
    expect(msg2.status).toBe(201);
    expect(msg2.data.seq).toBeGreaterThan(msg1.data.seq);

    const sinceList = await apiJson<{ events: Array<{ seq: number; data: { body: string } }> }>(
      apiWorker,
      v7OffEnv,
      "GET",
      `/v1/rooms/${room.id}/messages?after_seq=${msg1.data.seq}&limit=10`,
      minted.pat,
    );
    expect(sinceList.status).toBe(200);
    expect(sinceList.data.events.map((e) => e.seq)).toEqual([msg2.data.seq]);

    const taskRes = await apiJson<{ task_id: string }>(
      apiWorker,
      v7OffEnv,
      "POST",
      `/v1/rooms/${room.id}/tasks`,
      minted.pat,
      { title: "W5 Task", objective: "Works with V7 off" },
    );
    expect(taskRes.status).toBe(201);

    // 5. Revoke PAT while V7="0"
    const revoked = await apiJson<{ revoked: boolean }>(
      apiWorker,
      v7OffEnv,
      "DELETE",
      `/orgs/${org.id}/tokens/${minted.tokenId}`,
      ownerSession,
    );
    expect(revoked.status).toBe(200);
    expect(revoked.data.revoked).toBe(true);

    // 6. Fail-closed encryption when WEBHOOK_ENCRYPTION_KEY is missing
    const adminOAuth = await issueHumanOAuthAccessToken(org.id, org.createdByUserId, [
      "organization.policy.manage",
    ]);
    const noKeyEnv = {
      ...v7OffEnv,
      WEBHOOK_ENCRYPTION_KEY: "",
    } as Env;
    const noKeyCreate = await apiJson<{ error: { code: string } }>(
      createW5TestApp(),
      noKeyEnv,
      "POST",
      "/v1/webhooks",
      adminOAuth,
      {
        name: "No Key Hook",
        target_url: "https://hooks.kumiro.example/nokey",
      },
    );
    expect(noKeyCreate.status).toBe(503);
    expect(noKeyCreate.data.error.code).toBe("WEBHOOK_ENCRYPTION_UNCONFIGURED");
  });

  it("[HIGH-02] & [LOW-01] fans out real room, task, and queue domain events to w5_public_api_webhooks and enforces DoH SSRF against DNS rebinding", async () => {
    const deliveries: Array<{
      url: string;
      eventHeader: string;
      sigHeader: string;
      body: string;
    }> = [];
    const mockWebhookFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("broken-endpoint")) {
        throw new Error("Simulated upstream connection reset");
      }
      const headers = new Headers(init?.headers);
      deliveries.push({
        url,
        eventHeader: headers.get("x-kumiro-event") ?? "",
        sigHeader: headers.get("x-kumiro-signature") ?? "",
        body: typeof init?.body === "string" ? init.body : "",
      });
      return Response.json({ ok: true }, { status: 200 });
    };

    const rebindingDnsFetch: typeof fetch = async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("rebind.kumiro.example")) {
        return new Response(JSON.stringify({ Answer: [{ type: 1, data: "127.0.0.1" }] }), {
          status: 200,
          headers: { "content-type": "application/dns-json" },
        });
      }
      return defaultSafeDnsFetcher(input);
    };

    const app = createW5TestApp(mockWebhookFetch, rebindingDnsFetch);
    const testEnv = w5Env({
      V7_GATEWAY_ENABLED: "0",
      W5_PUBLIC_API_SDK_ENABLED: "1",
    });

    const { store, org } = await createStudio("W5 Webhook Fanout Org");
    const ownerSession = await issueHumanToken(org.id, org.createdByUserId);
    const room = await store.createRoom(org.id, { name: "Fanout Room", departmentId: null });

    const bot = await issueBotPat(
      app,
      testEnv,
      org.id,
      org.createdByUserId,
      ownerSession,
      "manager",
      "Fanout Bot",
      ["room.read", "room.message.send", "task.read", "task.create"],
    );
    const adminOAuth = await issueHumanOAuthAccessToken(org.id, org.createdByUserId, [
      "organization.policy.manage",
      "runtime.bind",
    ]);
    await roomStub(org.id, room.id).join({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: bot.employeeId,
    });

    // [LOW-01] DoH SSRF blocks DNS rebinding even when webhookFetcher is injected
    const rebindCreate = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      "/v1/webhooks",
      adminOAuth,
      {
        name: "DNS Rebind Hook",
        target_url: "https://rebind.kumiro.example/hook",
      },
    );
    expect(rebindCreate.status).toBe(400);
    expect(rebindCreate.data.error.code).toBe("SSRF_BLOCKED_RESOLVED_PRIVATE_IP");

    // Register a healthy wildcard/multi-event hook + a failing hook to verify failure isolation
    const goodHook = await apiJson<{
      webhook: { id: string };
      signing_secret: string;
    }>(app, testEnv, "POST", "/v1/webhooks", adminOAuth, {
      name: "Live Fanout Hook",
      target_url: "https://hooks.kumiro.example/live",
      events: ["room.message", "task.updated", "artifact.*"],
    });
    expect(goodHook.status).toBe(201);

    const brokenHook = await apiJson<{ webhook: { id: string } }>(
      app,
      testEnv,
      "POST",
      "/v1/webhooks",
      adminOAuth,
      {
        name: "Broken Fanout Hook",
        target_url: "https://hooks.kumiro.example/broken-endpoint",
        events: ["*"],
      },
    );
    expect(brokenHook.status).toBe(201);

    await withW5WebhookTestFetchers(
      { webhookFetcher: mockWebhookFetch, dnsFetcher: rebindingDnsFetch },
      async () => {
        const tracker = createTrackingCtx();

        // 1. POST /v1/rooms/:roomId/messages fanout
        const v1Msg = await apiJson<{ seq: number }>(
          app,
          testEnv,
          "POST",
          `/v1/rooms/${room.id}/messages`,
          bot.pat,
          { text: "Hello via v1 REST" },
          {},
          tracker.execCtx,
        );
        expect(v1Msg.status).toBe(201);
        await tracker.flush();

        // 2. POST /orgs/:orgId/rooms/:roomId/messages (control-plane) fanout
        const cpMsg = await apiJson<{ duplicate: boolean }>(
          app,
          testEnv,
          "POST",
          `/orgs/${org.id}/rooms/${room.id}/messages`,
          ownerSession,
          { body: "Hello via control-plane" },
          { "x-idempotency-key": "cp_fanout_msg_0001" },
          tracker.execCtx,
        );
        expect(cpMsg.status).toBe(201);
        await tracker.flush();

        // 3. POST /v1/rooms/:roomId/tasks fanout
        const v1Task = await apiJson<{ task_id: string }>(
          app,
          testEnv,
          "POST",
          `/v1/rooms/${room.id}/tasks`,
          bot.pat,
          { title: "Fanout Task", objective: "Emit task.updated webhook" },
          {},
          tracker.execCtx,
        );
        expect(v1Task.status).toBe(201);
        await tracker.flush();

        // 4. Queue consumer (DOMAIN_EVENTS_QUEUE) fanout for task.completed and artifact.version.created
        const taskCompletedEvt = buildTaskEvent({
          command: "complete",
          orgId: org.id,
          actorType: "employee",
          actorId: bot.employeeId,
          idempotencyKey: "queue_task_complete_1",
          occurredAt: new Date().toISOString(),
          taskId: v1Task.data.task_id,
          fromState: "APPROVED",
          state: "COMPLETED",
          assigneeId: bot.employeeId,
          roomId: room.id,
          handoffCount: 1,
          humanReviewRequired: 0,
          pauseReason: null,
          version: 2,
        });
        const mdBody = "# Release Artifact\n";
        const putArt = await artifactStub(org.id).put({
          orgId: org.id,
          actorType: "employee",
          actorId: bot.employeeId,
          idempotencyKey: "put_fanout_artifact_1",
          roomId: room.id,
          artifactId: null,
          taskId: v1Task.data.task_id,
          mediaType: "text/markdown",
          filename: "release-notes.md",
          checksum: await sha256Hex(mdBody),
          bodyBase64: btoa(mdBody),
        });
        expect(putArt.decision).toBe("ALLOW");
        const artId = putArt.artifactId!;
        const artifactEvt = buildArtifactEvent({
          orgId: org.id,
          actorType: "employee",
          actorId: bot.employeeId,
          idempotencyKey: "queue_artifact_1",
          occurredAt: new Date().toISOString(),
          roomId: room.id,
          artifactId: artId,
          version: 1,
          sha256: putArt.sha256!,
          mediaType: "text/markdown",
          size: mdBody.length,
          r2Key: artifactObjectKey(org.id, room.id, artId, 1),
        });

        let ackCount = 0;
        await handleQueue(
          {
            queue: DOMAIN_EVENTS_QUEUE,
            messages: [taskCompletedEvt, artifactEvt].map((evt, idx) => ({
              id: `qmsg_${idx}`,
              timestamp: new Date(),
              body: evt,
              attempts: 1,
              ack: () => {
                ackCount += 1;
              },
              retry: () => {},
            })),
            ackAll: () => {},
            retryAll: () => {},
          } as unknown as MessageBatch<unknown>,
          testEnv,
        );
        expect(ackCount).toBe(2);
      },
    );

    expect(deliveries.map((d) => d.eventHeader)).toEqual([
      "room.message",
      "room.message",
      "task.updated",
      "task.completed",
      "artifact.version.created",
    ]);
    for (const d of deliveries) {
      expect(
        await verifyKumiroWebhookSignature(goodHook.data.signing_secret, d.sigHeader, d.body),
      ).toBe(true);
    }

    // Rebinding after webhook creation is ALSO blocked during dispatch
    await env.DB.prepare(`UPDATE w5_public_api_webhooks SET target_url = ? WHERE id = ?`)
      .bind("https://rebind.kumiro.example/live", goodHook.data.webhook.id)
      .run();
    const blockedCount = await dispatchW5PublicApiWebhooks(
      testEnv,
      org.id,
      "room.message",
      { text: "Should be blocked by DoH rebind check" },
      { webhookFetcher: mockWebhookFetch, dnsFetcher: rebindingDnsFetch },
    );
    expect(blockedCount).toBe(0);
  });

  it("[HIGH-06] enforces intra-org room isolation and agent_readonly guards on /v1/rooms/:roomId/tasks", async () => {
    const app = createW5TestApp();
    const testEnv = w5Env();

    const { store, org } = await createStudio("W5 Intra-Org Isolation Org");
    const ownerSession = await issueHumanToken(org.id, org.createdByUserId);
    const privateRoom = await store.createRoom(org.id, {
      name: "Private Strategy Room",
      departmentId: null,
    });

    // 1. Unjoined employee bot in the SAME org -> 403 FORBIDDEN on GET and POST
    const unjoinedBot = await issueBotPat(
      app,
      testEnv,
      org.id,
      org.createdByUserId,
      ownerSession,
      "manager",
      "Unjoined Bot",
      ["task.read", "task.create"],
    );
    const unjoinedGet = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "GET",
      `/v1/rooms/${privateRoom.id}/tasks`,
      unjoinedBot.pat,
    );
    expect(unjoinedGet.status).toBe(403);
    expect(unjoinedGet.data.error.code).toBe("FORBIDDEN");

    const unjoinedPost = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/v1/rooms/${privateRoom.id}/tasks`,
      unjoinedBot.pat,
      { title: "Sneak", objective: "Should fail" },
    );
    expect(unjoinedPost.status).toBe(403);
    expect(unjoinedPost.data.error.code).toBe("FORBIDDEN");

    // 2. Joined employee with room_roles = 'agent_readonly' -> GET 200, POST 403
    const readonlyBot = await issueBotPat(
      app,
      testEnv,
      org.id,
      org.createdByUserId,
      ownerSession,
      "manager",
      "Readonly Room Bot",
      ["task.read", "task.create"],
    );
    await roomStub(org.id, privateRoom.id).join({
      orgId: org.id,
      roomId: privateRoom.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: readonlyBot.employeeId,
    });
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'employee', ?, 'agent_readonly')`,
    )
      .bind(org.id, privateRoom.id, readonlyBot.employeeId)
      .run();

    const roGet = await apiJson<{ tasks: unknown[] }>(
      app,
      testEnv,
      "GET",
      `/v1/rooms/${privateRoom.id}/tasks`,
      readonlyBot.pat,
    );
    expect(roGet.status).toBe(200);

    const roPost = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/v1/rooms/${privateRoom.id}/tasks`,
      readonlyBot.pat,
      { title: "Blocked write", objective: "Readonly agent cannot create tasks" },
    );
    expect(roPost.status).toBe(403);
    expect(roPost.data.error.code).toBe("FORBIDDEN");

    // 3. Non-owner human member in SAME org without room_roles -> 403 FORBIDDEN; with room_roles -> 201/200
    const humanMember = await store.createHumanUser({ displayName: "Scoped Human" });
    await organizationStub(org.id).upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      targetUserId: humanMember.id,
      role: "member",
    });
    const humanOAuth = await issueHumanOAuthAccessToken(org.id, humanMember.id, [
      "task.read",
      "task.create",
    ]);

    const humanDeniedGet = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "GET",
      `/v1/rooms/${privateRoom.id}/tasks`,
      humanOAuth,
    );
    expect(humanDeniedGet.status).toBe(403);

    const humanDeniedPost = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/v1/rooms/${privateRoom.id}/tasks`,
      humanOAuth,
      { title: "No room role", objective: "Should be denied" },
    );
    expect(humanDeniedPost.status).toBe(403);

    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'human', ?, 'member')`,
    )
      .bind(org.id, privateRoom.id, humanMember.id)
      .run();

    const humanAllowedPost = await apiJson<{ task_id: string }>(
      app,
      testEnv,
      "POST",
      `/v1/rooms/${privateRoom.id}/tasks`,
      humanOAuth,
      { title: "Room Member Task", objective: "Allowed once granted room_roles" },
    );
    expect(humanAllowedPost.status).toBe(201);

    const humanAllowedGet = await apiJson<{ tasks: Array<{ id: string }> }>(
      app,
      testEnv,
      "GET",
      `/v1/rooms/${privateRoom.id}/tasks`,
      humanOAuth,
    );
    expect(humanAllowedGet.status).toBe(200);
    expect(humanAllowedGet.data.tasks.map((t) => t.id)).toContain(humanAllowedPost.data.task_id);
  });

  it("[MED-07] & [LOW-03] rejects control-char padding, blocks self-reviews, enforces room install RBAC, tracks installed state, and upserts W4 pack installations", async () => {
    const app = createW5TestApp();
    const testEnv = w5Env({
      MARKETPLACE_REVSHARE_ENABLED: "0",
      W4_PACKS_ENGINE_ENABLED: "1",
      MARKETPLACE_MODERATOR_TOKEN: "placeholder-mod-token-secret",
    });

    const { org: orgA } = await createStudio("Hardened Publisher Org");
    const ownerSessionA = await issueHumanToken(orgA.id, orgA.createdByUserId);

    const { store: storeB, org: orgB } = await createStudio("Hardened Consumer Org");
    const ownerSessionB = await issueHumanToken(orgB.id, orgB.createdByUserId);
    const roomB1 = await storeB.createRoom(orgB.id, {
      name: "Consumer Room 1",
      departmentId: null,
    });
    const roomB2 = await storeB.createRoom(orgB.id, {
      name: "Consumer Room 2",
      departmentId: null,
    });

    // Also add Org A's publisher user into Org B to prove cross-org self-review by publisher_user_id is blocked
    await organizationStub(orgB.id).upsertHumanMember({
      orgId: orgB.id,
      actorType: "human",
      actorId: orgB.createdByUserId,
      targetUserId: orgA.createdByUserId,
      role: "member",
    });
    const publisherInOrgBSession = await issueHumanToken(orgB.id, orgA.createdByUserId);

    const regularMemberB = await storeB.createHumanUser({ displayName: "Room Scoped Member" });
    await organizationStub(orgB.id).upsertHumanMember({
      orgId: orgB.id,
      actorType: "human",
      actorId: orgB.createdByUserId,
      targetUserId: regularMemberB.id,
      role: "member",
    });
    const regularMemberSessionB = await issueHumanToken(orgB.id, regularMemberB.id);

    // 1. Control-character padding rejected before .min() ([LOW-03])
    const paddedName = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${orgA.id}/marketplace/listings`,
      ownerSessionA,
      {
        slug: "padded-name-pack",
        kind: "pack",
        name: "A\u0000\u0007",
        summary: "Valid summary length for control char check.",
        version: "1.0.0",
        manifest: validPackManifest("padded-name-pack"),
      },
    );
    expect(paddedName.status).toBe(400);
    expect(paddedName.data.error.code).toBe("INVALID_INPUT");

    const paddedSummary = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${orgA.id}/marketplace/listings`,
      ownerSessionA,
      {
        slug: "padded-summary-pack",
        kind: "pack",
        name: "Valid Name",
        summary: `Short${"\u0001".repeat(20)}`,
        version: "1.0.0",
        manifest: validPackManifest("padded-summary-pack"),
      },
    );
    expect(paddedSummary.status).toBe(400);
    expect(paddedSummary.data.error.code).toBe("INVALID_INPUT");

    // 2. Submit and approve a valid pack listing
    const submitted = await apiJson<{ listing: { id: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${orgA.id}/marketplace/listings`,
      ownerSessionA,
      {
        slug: "hardened-w4-pack",
        kind: "pack",
        name: "Hardened W4 Pack",
        summary: "Pack listing verifying self-review block and W4 installation sync.",
        version: "1.0.0",
        manifest: validPackManifest("hardened-w4-pack"),
      },
    );
    expect(submitted.status).toBe(201);
    const listingId = submitted.data.listing.id;

    const modRes = await apiJson(
      app,
      testEnv,
      "POST",
      `/orgs/${orgA.id}/marketplace/listings/${listingId}/moderate`,
      undefined,
      { decision: "approved" },
      { "x-marketplace-moderator-token": "placeholder-mod-token-secret" },
    );
    expect(modRes.status).toBe(200);

    // 3. Block self-reviews (both same publisher_org_id and same publisher_user_id in another org)
    const selfOrgReview = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${orgA.id}/marketplace/listings/${listingId}/reviews`,
      ownerSessionA,
      { rating: 5, comment: "Self review from publisher org" },
    );
    expect(selfOrgReview.status).toBe(403);
    expect(selfOrgReview.data.error.code).toBe("SELF_REVIEW_FORBIDDEN");

    const selfUserCrossOrgReview = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${orgB.id}/marketplace/listings/${listingId}/reviews`,
      publisherInOrgBSession,
      { rating: 5, comment: "Self review from second org" },
    );
    expect(selfUserCrossOrgReview.status).toBe(403);
    expect(selfUserCrossOrgReview.data.error.code).toBe("SELF_REVIEW_FORBIDDEN");

    // 4. Room RBAC on install: regularMemberB lacks room_roles in roomB1 -> 403 FORBIDDEN
    const installWithoutRoomRole = await apiJson<{ error: { code: string } }>(
      app,
      testEnv,
      "POST",
      `/orgs/${orgB.id}/marketplace/listings/${listingId}/install`,
      regularMemberSessionB,
      { room_id: roomB1.id },
    );
    expect(installWithoutRoomRole.status).toBe(403);
    expect(installWithoutRoomRole.data.error.code).toBe("FORBIDDEN");

    // Grant regularMemberB room_roles='member' in roomB1 -> install succeeds & populates w4_pack_installations
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'human', ?, 'member')`,
    )
      .bind(orgB.id, roomB1.id, regularMemberB.id)
      .run();

    const installedInRoom1 = await apiJson<{
      ok: boolean;
      install: { id: string; listing_id: string; room_id: string };
      pack_readiness: { pack_id: string; w4_installation_id?: string };
    }>(
      app,
      testEnv,
      "POST",
      `/orgs/${orgB.id}/marketplace/listings/${listingId}/install`,
      regularMemberSessionB,
      { room_id: roomB1.id },
    );
    expect(installedInRoom1.status).toBe(201);
    expect(installedInRoom1.data.pack_readiness.w4_installation_id).toMatch(/^pins_/);

    const w4Row = await env.DB.prepare(
      `SELECT id, pack_id, status FROM w4_pack_installations WHERE org_id = ? AND room_id = ? AND pack_id = ?`,
    )
      .bind(orgB.id, roomB1.id, "hardened-w4-pack")
      .first<{ id: string; pack_id: string; status: string }>();
    expect(w4Row).toMatchObject({
      pack_id: "hardened-w4-pack",
      status: "active",
    });

    // 5. Persistent installed_listing_ids, installed: boolean per room, and GET .../marketplace/installs
    const room1Listings = await apiJson<{
      installed_listing_ids: string[];
      listings: Array<{ id: string; installed?: boolean }>;
    }>(
      app,
      testEnv,
      "GET",
      `/orgs/${orgB.id}/marketplace/listings?room_id=${roomB1.id}`,
      regularMemberSessionB,
    );
    expect(room1Listings.status).toBe(200);
    expect(room1Listings.data.installed_listing_ids).toEqual([listingId]);
    expect(room1Listings.data.listings.find((l) => l.id === listingId)?.installed).toBe(true);

    const room2Listings = await apiJson<{
      installed_listing_ids: string[];
      listings: Array<{ id: string; installed?: boolean }>;
    }>(
      app,
      testEnv,
      "GET",
      `/orgs/${orgB.id}/marketplace/listings?room_id=${roomB2.id}`,
      ownerSessionB,
    );
    expect(room2Listings.status).toBe(200);
    expect(room2Listings.data.installed_listing_ids).toEqual([]);
    expect(room2Listings.data.listings.find((l) => l.id === listingId)?.installed).toBe(false);

    const room1Installs = await apiJson<{
      installed_listing_ids: string[];
      installs: Array<{ listing_id: string; room_id: string }>;
    }>(
      app,
      testEnv,
      "GET",
      `/orgs/${orgB.id}/marketplace/installs?room_id=${roomB1.id}`,
      regularMemberSessionB,
    );
    expect(room1Installs.status).toBe(200);
    expect(room1Installs.data.installed_listing_ids).toEqual([listingId]);
    expect(room1Installs.data.installs).toHaveLength(1);
  });
});
