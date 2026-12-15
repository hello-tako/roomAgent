import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { verifyKumiroWebhookSignature } from "../../../sdks/typescript/src/index";
import { generateGatewayToken, registerGatewayTokenRoutes } from "../src/gateway-auth";
import { registerV1RestRoutes } from "../src/v1-rest-route";
import { registerW5MarketplaceRoutes } from "../src/w5-marketplace";
import { registerW5PublicApiSdkRoutes } from "../src/w5-public-api-sdk";
import { verifyWebhookSignature } from "../src/webhooks-route";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

type AppEnv = { Bindings: Env; Variables: { requestId: string } };

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function createW5TestApp(webhookFetcher?: typeof fetch): Hono<AppEnv> {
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
  registerGatewayTokenRoutes(app);
  registerW5PublicApiSdkRoutes(app, webhookFetcher ? { webhookFetcher } : undefined);
  registerV1RestRoutes(app);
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
  app: Hono<AppEnv>,
  testEnv: Env,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (token) {
    headers.authorization = `Bearer ${token}`;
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
  const res = await app.fetch(req, testEnv, ctx);
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

async function issueBotPat(
  app: Hono<AppEnv>,
  testEnv: Env,
  orgId: string,
  ownerId: string,
  ownerToken: string,
  roleCode: "manager" | "employee",
  displayName: string,
  scopes?: string[],
): Promise<{ employeeId: string; pat: string }> {
  const store = (await import("./helpers")).testStore();
  const emp = await hire(store, orgId, displayName);
  const stub = organizationStub(orgId);
  const owner = { orgId, actorType: "human" as const, actorId: ownerId };
  await stub.adoptEmployee({ ...owner, employeeId: emp.id });
  const role = await store.getRoleByCode(orgId, roleCode);
  if (!role) throw new Error(`Missing role ${roleCode}`);
  await stub.assignRole({ ...owner, employeeId: emp.id, roleId: role.id });

  const issued = await apiJson<{ token: string }>(
    app,
    testEnv,
    "POST",
    `/orgs/${orgId}/tokens`,
    ownerToken,
    {
      employee_id: emp.id,
      name: `${displayName} PAT`,
      ...(scopes ? { scopes } : {}),
    },
  );
  expect(issued.status).toBe(201);
  return { employeeId: emp.id, pat: issued.data.token };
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

  it("serves OpenAPI 3.1.0, validates /v1/status, room tasks, and /v1/webhooks CRUD + SSRF + HMAC dispatch", async () => {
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

    const app = createW5TestApp(mockWebhookFetch);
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

    // 1. OpenAPI 3.1.0
    const openapi = await apiJson<{
      openapi: string;
      paths: Record<string, unknown>;
      components: {
        securitySchemes: { BearerAuth: { scheme: string; bearerFormat: string } };
        schemas: Record<string, unknown>;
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
      ]),
    );
    expect(openapi.data.components.schemas).toHaveProperty("IndustryPackManifest");
    expect(openapi.data.components.schemas).toHaveProperty("MarketplaceListing");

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

    // 3. /v1/rooms/:roomId/tasks (via Bot PAT)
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
    const listOrgB = await apiJson<{ listings: Array<{ id: string }> }>(
      app,
      freeOnlyEnv,
      "GET",
      `/orgs/${orgB.id}/marketplace/listings`,
      ownerTokenB,
    );
    expect(listOrgB.status).toBe(200);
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

    // Approve via platform moderator token from Org B endpoint (platform moderator can cross-moderate)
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

  it("enforces fail-closed webhook encryption and allows W5 Public API v1 when V7_GATEWAY_ENABLED=0", async () => {
    const app = createW5TestApp();
    const { org } = await createStudio("W5 Public V1 Security Org");
    const adminOAuth = await issueHumanOAuthAccessToken(org.id, org.createdByUserId, [
      "organization.policy.manage",
      "runtime.bind",
      "room.read",
    ]);

    // Works even when V7_GATEWAY_ENABLED="0" as long as W5_PUBLIC_API_SDK_ENABLED="1"
    const v7OffEnv = w5Env({
      V7_GATEWAY_ENABLED: "0",
      W5_PUBLIC_API_SDK_ENABLED: "1",
    });
    const statusRes = await apiJson<{ ok: boolean; org_id: string }>(
      app,
      v7OffEnv,
      "GET",
      "/v1/status",
      adminOAuth,
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.data.ok).toBe(true);
    expect(statusRes.data.org_id).toBe(org.id);

    // Fail-closed encryption when WEBHOOK_ENCRYPTION_KEY is missing
    const noKeyEnv = {
      ...v7OffEnv,
      WEBHOOK_ENCRYPTION_KEY: "",
    } as Env;
    const noKeyCreate = await apiJson<{ error: { code: string } }>(
      app,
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
});
