import { brandUrls, sha256Hex } from "@ai-company/domain";
import { SELF } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { assetSurface } from "../../../packages/domain/src/asset-surface";
import { registerBillingRoutes } from "../src/billing-route";
import { resolveEntitlement, usagePeriod } from "../src/entitlements";
import { GitHubClient } from "../src/github-client";
import { registerGitHubMergeRoutes } from "../src/github-merge-route";
import { registerMcpRoutes } from "../src/mcp-route";
import {
  artifactStub,
  createStudio,
  hire,
  openBrowserSession,
  organizationStub,
  roomStub,
  taskStub,
} from "./helpers";

const RAW_KEY = new Uint8Array(32).map((_, i) => (i * 11 + 5) % 256);
const WHSEC = "whsec_" + btoa(String.fromCharCode(...RAW_KEY));
const PRODUCTS = {
  DODO_PRODUCT_PRO_MONTHLY: "pdt_w1ProMonthly001",
  DODO_PRODUCT_PRO_YEARLY: "pdt_w1ProYearly0001",
  DODO_PRODUCT_TEAM_MONTHLY: "pdt_w1TeamMonthly01",
  DODO_PRODUCT_TEAM_YEARLY: "pdt_w1TeamYearly001",
};

async function signWebhook(id: string, ts: string, body: string): Promise<string> {
  const k = await crypto.subtle.importKey(
    "raw",
    RAW_KEY,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${id}.${ts}.${body}`)),
  );
  return "v1," + btoa(String.fromCharCode(...mac));
}

function billingEnv(): Env {
  return {
    ...env,
    DB: env.DB,
    ORGANIZATION: env.ORGANIZATION,
    ROOM: env.ROOM,
    AGENT: env.AGENT,
    TASK: env.TASK,
    ARTIFACT: env.ARTIFACT,
    BILLING_ENABLED: "1",
    DODO_PAYMENTS_WEBHOOK_KEY: WHSEC,
    DODO_PAYMENTS_API_KEY: ["dodo", "test", "w1fixture"].join("_"),
    WEB_ORIGIN: "https://console.example.test",
    ...PRODUCTS,
  } as Env;
}

describe("Wave 1 security & protocol hardening", () => {
  it("SEC-01: enforces auth before artifact lookup and blocks merge when active security_blocks exist", async () => {
    const { store, org } = await createStudio("W1 SEC01");
    const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
    let gitHubCalled = false;
    registerGitHubMergeRoutes(
      app,
      (githubEnv) =>
        new GitHubClient(githubEnv, async () => {
          gitHubCalled = true;
          throw new Error("GitHub should not be called when unauthorized or blocked");
        }),
    );

    const missingArtId = "art_0123456789abcdef0123456789abcdef";
    const unauth = await app.request(
      `/orgs/${org.id}/artifacts/${missingArtId}/approve-merge`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-idempotency-key": "sec01_unauth_key1",
        },
        body: JSON.stringify({ head_sha: "a".repeat(40) }),
      },
      env,
    );
    expect(unauth.status).toBe(401);
    expect((await unauth.json<{ error: { code: string } }>()).error.code).toBe("SESSION_INVALID");

    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const worker = await hire(store, org.id, "W1 Worker");
    const empRole = await store.getRoleByCode(org.id, "employee");
    expect(empRole).toBeTruthy();
    await organizationStub(org.id).assignRole({
      ...owner,
      employeeId: worker.id,
      roleId: empRole!.id,
    });
    const room = await store.createRoom(org.id, { name: "W1 Room", departmentId: null });
    await store.addRoomMember(org.id, room.id, worker.id);

    const task = await taskStub(org.id).execute({
      ...owner,
      idempotencyKey: "sec01_task_create",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "Blocked PR task",
      objective: "Verify 4-tier security block enforcement.",
      roomId: room.id,
      dependsOn: [],
    });
    expect(task.decision).toBe("ALLOW");

    const artRes = await artifactStub(org.id).put({
      orgId: org.id,
      actorType: "employee",
      actorId: worker.id,
      idempotencyKey: "sec01_art_put",
      roomId: room.id,
      artifactId: null,
      taskId: task.taskId!,
      mediaType: "text/plain",
      filename: "pr.txt",
      checksum: await sha256Hex("pr-ref"),
      bodyBase64: btoa("pr-ref"),
    });
    expect(artRes.decision).toBe("ALLOW");

    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO github_installations (org_id, installation_id, account_login, created_at, revoked_at)
       VALUES (?, '9001001', 'hello-tako', ?, NULL)`,
    )
      .bind(org.id, now)
      .run();
    await env.DB.prepare(
      `INSERT INTO org_repos (org_id, repo_full_name, installation_id, default_branch, linked_by, created_at)
       VALUES (?, 'hello-tako/roomagent', '9001001', 'main', ?, ?)`,
    )
      .bind(org.id, org.createdByUserId, now)
      .run();
    await env.DB.prepare(
      `INSERT INTO artifact_github_state
         (artifact_id, org_id, repo_full_name, pr_number, head_sha, ci_state, review_state, mergeable,
          lease_check, violation_paths_json, updated_at)
       VALUES (?, ?, 'hello-tako/roomagent', 77, ?, 'success', 'approved', 1, 'ok', '{"paths":[],"total":0}', ?)`,
    )
      .bind(artRes.artifactId, org.id, "a".repeat(40), now)
      .run();

    const block = await organizationStub(org.id).createSecurityBlock({
      ...owner,
      resourceType: "task",
      resourceId: task.taskId!,
      severity: "high",
      reason: "Wave 1 hold",
    });
    expect(block.decision).toBe("ALLOW");

    const humanSession = await organizationStub(org.id).issueHumanSession({
      ...owner,
      ttlSeconds: 600,
    });
    const blockedRes = await app.request(
      `/orgs/${org.id}/artifacts/${artRes.artifactId}/approve-merge`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${humanSession.token}`,
          "content-type": "application/json",
          "x-idempotency-key": "sec01_blocked_key",
        },
        body: JSON.stringify({ head_sha: "a".repeat(40) }),
      },
      env,
    );
    expect(blockedRes.status).toBe(403);
    expect((await blockedRes.json<{ error: { code: string } }>()).error.code).toBe(
      "SECURITY_BLOCK",
    );
    expect(gitHubCalled).toBe(false);
  });

  it("SEC-02: proactively emits session.revoked and closes live room WebSocket on employee suspension", async () => {
    const { store, org } = await createStudio("W1 SEC02");
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const worker = await hire(store, org.id, "Suspended Worker");
    const empRole = await store.getRoleByCode(org.id, "employee");
    await organizationStub(org.id).assignRole({
      ...owner,
      employeeId: worker.id,
      roleId: empRole!.id,
    });
    const room = await store.createRoom(org.id, { name: "Revoke Room", departmentId: null });
    await roomStub(org.id, room.id).join({ ...owner, roomId: room.id, employeeId: worker.id });

    const empSession = await openBrowserSession(org, worker.id, ["room.read"]);
    const humanSession = await organizationStub(org.id).issueHumanSession({
      ...owner,
      ttlSeconds: 600,
    });

    const wsRes = await exports.default.fetch(
      `https://example.test/orgs/${org.id}/rooms/${room.id}/socket`,
      {
        headers: { upgrade: "WebSocket" },
      },
    );
    expect(wsRes.status).toBe(101);
    const socket = wsRes.webSocket!;
    socket.accept();

    const messages: Array<{ type: string; data?: Record<string, unknown> }> = [];
    const closed = new Promise<number>((resolve) => {
      socket.addEventListener("close", (ev) => resolve((ev as CloseEvent).code));
    });
    socket.addEventListener("message", (ev) => {
      messages.push(
        JSON.parse(String(ev.data)) as { type: string; data?: Record<string, unknown> },
      );
    });

    socket.send(
      JSON.stringify({
        v: 1,
        type: "session.hello",
        last_seen_seq: 0,
        data: { token: empSession.token, employee_id: worker.id },
      }),
    );
    await vi.waitFor(() => expect(messages.some((m) => m.type === "session.ready")).toBe(true));

    const suspendRes = await SELF.fetch(
      `https://example.test/orgs/${org.id}/employees/${worker.id}/suspension`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${humanSession.token}`,
          "x-idempotency-key": "sec02_suspend_key",
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      },
    );
    expect(suspendRes.status).toBe(200);

    await vi.waitFor(() => expect(messages.some((m) => m.type === "session.revoked")).toBe(true));
    expect(await closed).toBe(4001);
  });

  it("SEC-03: burns artifact download capability tokens after single use", async () => {
    const { store, org } = await createStudio("W1 SEC03");
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const worker = await hire(store, org.id, "Artifact Author");
    const empRole = await store.getRoleByCode(org.id, "employee");
    await organizationStub(org.id).assignRole({
      ...owner,
      employeeId: worker.id,
      roleId: empRole!.id,
    });
    const room = await store.createRoom(org.id, { name: "Download Room", departmentId: null });
    await store.addRoomMember(org.id, room.id, worker.id);

    const putRes = await artifactStub(org.id).put({
      orgId: org.id,
      actorType: "employee",
      actorId: worker.id,
      idempotencyKey: "sec03_put_1",
      roomId: room.id,
      artifactId: null,
      taskId: null,
      mediaType: "text/plain",
      filename: "hello.txt",
      checksum: await sha256Hex("hello single-use download"),
      bodyBase64: btoa("hello single-use download"),
    });
    expect(putRes.decision).toBe("ALLOW");

    const issued = await artifactStub(org.id).issueDownload({
      orgId: org.id,
      actorType: "employee",
      actorId: worker.id,
      artifactId: putRes.artifactId!,
      version: null,
      metadataOnly: false,
    });
    expect(issued.decision).toBe("ALLOW");
    expect(issued.downloadToken).toBeTruthy();

    const url = `https://example.test/orgs/${org.id}/artifacts/downloads/${issued.downloadToken}`;
    const first = await SELF.fetch(url);
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("hello single-use download");

    const replay = await SELF.fetch(url);
    expect(replay.status).toBe(409);
    expect((await replay.json<{ error: { code: string } }>()).error.code).toBe(
      "UPLOAD_CAPABILITY_INVALID",
    );
  });

  it("SEC-05: restricts analytics CSP to landing surface and sets permissions-policy header", async () => {
    const stubAssets = {
      async fetch() {
        return new Response("<html></html>", { headers: { "content-type": "text/html" } });
      },
    };
    const urls = brandUrls("prod-kumiro");
    const landingRes = await assetSurface("landing", "prod-kumiro").fetch(
      new Request(urls.SITE_URL + "/"),
      { ASSETS: stubAssets },
    );
    const consoleRes = await assetSurface("console", "prod-kumiro").fetch(
      new Request(urls.CONSOLE_URL + "/"),
      { ASSETS: stubAssets },
    );
    const adminRes = await assetSurface("admin", "prod-kumiro").fetch(
      new Request(urls.ADMIN_URL + "/"),
      { ASSETS: stubAssets },
    );
    expect(landingRes.headers.get("content-security-policy")).toContain("cloudflareinsights.com");
    expect(consoleRes.headers.get("content-security-policy")).toBeTruthy();
    expect(consoleRes.headers.get("content-security-policy")).not.toContain(
      "cloudflareinsights.com",
    );
    expect(adminRes.headers.get("content-security-policy")).toBeTruthy();
    expect(adminRes.headers.get("content-security-policy")).not.toContain("cloudflareinsights.com");

    const health = await SELF.fetch("https://example.test/healthz");
    expect(health.headers.get("permissions-policy")).toBe(
      "camera=(), microphone=(), geolocation=()",
    );
  });

  it("SEC-06: enforces webhook atomic dedupe/retry, same-timestamp precedence, grace checkout block, and 48h expiry", async () => {
    const bEnv = billingEnv();
    const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
    registerBillingRoutes(app);

    const { org } = await createStudio("W1 SEC06");
    const tsNow = String(Math.floor(Date.now() / 1000));
    const deliver = async (eventId: string, payload: Record<string, unknown>) => {
      const body = JSON.stringify(payload);
      return app.request(
        "/billing/webhook",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "webhook-id": eventId,
            "webhook-timestamp": tsNow,
            "webhook-signature": await signWebhook(eventId, tsNow, body),
          },
          body,
        },
        bEnv,
      );
    };

    const at = "2026-12-12T10:00:00Z";
    const gracePayload = {
      business_id: "bus_w1",
      type: "subscription.on_hold",
      timestamp: at,
      data: {
        payload_type: "Subscription",
        subscription_id: "sub_w1sec0601",
        product_id: PRODUCTS.DODO_PRODUCT_PRO_MONTHLY,
        quantity: 1,
        status: "on_hold",
        next_billing_date: "2027-02-01T00:00:00Z",
        customer: { customer_id: "cus_w1_sec06" },
        metadata: { org_id: org.id, user_id: org.createdByUserId, plan_code: "pro_monthly" },
      },
    };
    const r1 = await deliver("evt_w1_grace_1", gracePayload);
    expect(r1.status).toBe(200);
    const dup = await deliver("evt_w1_grace_1", gracePayload);
    expect(await dup.json()).toMatchObject({ duplicate: true });

    // Failed webhook event can be retried
    await env.DB.prepare(
      `INSERT INTO billing_webhook_events (dodo_event_id, event_type, payload_sha256, received_at, status, error_code)
       VALUES ('evt_w1_retry_1', 'subscription.active', 'deadbeef', ?, 'failed', 'DB_ERR')`,
    )
      .bind(at)
      .run();
    const retryRes = await deliver("evt_w1_retry_1", {
      ...gracePayload,
      type: "subscription.cancelled",
      timestamp: at,
      data: { ...gracePayload.data, status: "cancelled" },
    });
    expect(retryRes.status).toBe(200);
    expect(await retryRes.json()).not.toMatchObject({ duplicate: true });

    // Same-timestamp precedence: active cannot overwrite revoked at exact same timestamp
    const activeSameTs = await deliver("evt_w1_same_ts_active", {
      ...gracePayload,
      type: "subscription.active",
      timestamp: at,
      data: { ...gracePayload.data, status: "active" },
    });
    expect(activeSameTs.status).toBe(200);
    const sub = await env.DB.prepare(
      `SELECT entitlement_status FROM billing_subscriptions WHERE dodo_subscription_id = 'sub_w1sec0601'`,
    ).first<{ entitlement_status: string }>();
    expect(sub?.entitlement_status).toBe("revoked");

    // Checkout blocked while org is in grace
    const ownerSession = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 600,
    });
    const futureGrace = new Date(Date.now() + 3 * 86_400_000).toISOString();
    await env.DB.prepare(
      `UPDATE billing_subscriptions SET entitlement_status = 'grace', provider_status = 'on_hold', grace_until = ?
       WHERE dodo_subscription_id = 'sub_w1sec0601'`,
    )
      .bind(futureGrace)
      .run();
    const graceCheckout = await app.request(
      "/billing/checkout",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerSession.token}`,
          "content-type": "application/json",
          "idempotency-key": "sec06_grace_checkout_key",
        },
        body: JSON.stringify({ org_id: org.id, plan_code: "team_monthly", seats: 2 }),
      },
      bEnv,
    );
    expect(graceCheckout.status).toBe(409);

    // 48h stale period_end fail-closed check
    const staleEnd = new Date(Date.now() - 49 * 3_600_000).toISOString();
    await env.DB.prepare(
      `UPDATE billing_subscriptions SET entitlement_status = 'active', provider_status = 'active',
       grace_until = NULL, current_period_end = ?
       WHERE dodo_subscription_id = 'sub_w1sec0601'`,
    )
      .bind(staleEnd)
      .run();
    const ent = await resolveEntitlement(bEnv, org.id);
    expect(ent.plan_code).toBe("free");
    expect(ent.tier).toBe("free");
  });

  it("SEC-08: blocks self-assign, owner assignment, and privilege escalation by employees", async () => {
    const { store, org } = await createStudio("W1 SEC08");
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const assigner = await hire(store, org.id, "Role Assigner");
    const target = await hire(store, org.id, "Target Employee");
    const empRole = await store.getRoleByCode(org.id, "employee");
    const ownerRole = await store.getRoleByCode(org.id, "owner");

    const assignerRole = await store.createRole(org.id, {
      code: "role_assigner",
      name: "Assigner",
    });
    await store.assignPermission(org.id, assignerRole.id, "agent.role.assign");
    await store.assignPermission(org.id, assignerRole.id, "room.read");
    await organizationStub(org.id).adoptRole({ ...owner, roleId: assignerRole.id });

    const highRole = await store.createRole(org.id, { code: "approver_extra", name: "Approver" });
    await store.assignPermission(org.id, highRole.id, "artifact.approve");
    await organizationStub(org.id).adoptRole({ ...owner, roleId: highRole.id });

    const lowRole = await store.createRole(org.id, { code: "reader_only", name: "Reader" });
    await store.assignPermission(org.id, lowRole.id, "room.read");
    await organizationStub(org.id).adoptRole({ ...owner, roleId: lowRole.id });

    expect(
      (
        await organizationStub(org.id).assignRole({
          ...owner,
          employeeId: assigner.id,
          roleId: assignerRole.id,
        })
      ).decision,
    ).toBe("ALLOW");

    const asEmployee = { orgId: org.id, actorType: "employee" as const, actorId: assigner.id };
    expect(
      await organizationStub(org.id).assignRole({
        ...asEmployee,
        employeeId: assigner.id,
        roleId: empRole!.id,
      }),
    ).toMatchObject({ decision: "DENY", reason: "NO_PERMISSION" });

    expect(
      await organizationStub(org.id).assignRole({
        ...asEmployee,
        employeeId: target.id,
        roleId: ownerRole!.id,
      }),
    ).toMatchObject({ decision: "DENY", reason: "NO_PERMISSION" });

    expect(
      await organizationStub(org.id).assignRole({
        ...asEmployee,
        employeeId: target.id,
        roleId: highRole.id,
      }),
    ).toMatchObject({ decision: "DENY", reason: "NO_PERMISSION" });

    expect(
      await organizationStub(org.id).assignRole({
        ...asEmployee,
        employeeId: target.id,
        roleId: lowRole.id,
      }),
    ).toMatchObject({ decision: "ALLOW" });
  });

  it("SEC-09: scopes artifact_github_state per org and enforces tenant_guard trigger", async () => {
    const studioA = await createStudio("W1 SEC09 A");
    const studioB = await createStudio("W1 SEC09 B");

    const mkArtifact = async (s: Awaited<ReturnType<typeof createStudio>>, key: string) => {
      const worker = await hire(s.store, s.org.id, "Author");
      const empRole = await s.store.getRoleByCode(s.org.id, "employee");
      await organizationStub(s.org.id).assignRole({
        orgId: s.org.id,
        actorType: "human",
        actorId: s.org.createdByUserId,
        employeeId: worker.id,
        roleId: empRole!.id,
      });
      const room = await s.store.createRoom(s.org.id, { name: "Repo Room", departmentId: null });
      await s.store.addRoomMember(s.org.id, room.id, worker.id);
      const put = await artifactStub(s.org.id).put({
        orgId: s.org.id,
        actorType: "employee",
        actorId: worker.id,
        idempotencyKey: key,
        roomId: room.id,
        artifactId: null,
        taskId: null,
        mediaType: "text/plain",
        filename: "pr.txt",
        checksum: await sha256Hex("pr"),
        bodyBase64: btoa("pr"),
      });
      expect(put.decision).toBe("ALLOW");
      return put.artifactId!;
    };

    const artA = await mkArtifact(studioA, "sec09_put_a");
    const artB = await mkArtifact(studioB, "sec09_put_b");
    const now = new Date().toISOString();

    await env.DB.prepare(
      `INSERT INTO artifact_github_state (artifact_id, org_id, repo_full_name, pr_number, head_sha, updated_at)
       VALUES (?, ?, 'shared/repo', 42, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', ?)`,
    )
      .bind(artA, studioA.org.id, now)
      .run();

    await env.DB.prepare(
      `INSERT INTO artifact_github_state (artifact_id, org_id, repo_full_name, pr_number, head_sha, updated_at)
       VALUES (?, ?, 'shared/repo', 42, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', ?)`,
    )
      .bind(artB, studioB.org.id, now)
      .run();

    await expect(
      env.DB.prepare(
        `INSERT INTO artifact_github_state (artifact_id, org_id, repo_full_name, pr_number, head_sha, updated_at)
         VALUES (?, ?, 'shared/repo', 99, 'cccccccccccccccccccccccccccccccccccccccc', ?)`,
      )
        .bind(artA, studioB.org.id, now)
        .run(),
    ).rejects.toThrow(/TENANT_MISMATCH/);
  });

  it("SEC-12: exempts idle room_whoami and empty room_wait from monthly tool metering", async () => {
    const bEnv = billingEnv();
    const mcpApp = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
    registerMcpRoutes(mcpApp);

    const { store, org } = await createStudio("W1 SEC12");
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const worker = await hire(store, org.id, "Metered Worker");
    const empRole = await store.getRoleByCode(org.id, "employee");
    await organizationStub(org.id).assignRole({
      ...owner,
      employeeId: worker.id,
      roleId: empRole!.id,
    });
    const room = await store.createRoom(org.id, { name: "Meter Room", departmentId: null });
    await roomStub(org.id, room.id).join({ ...owner, roomId: room.id, employeeId: worker.id });

    const session = await openBrowserSession(org, worker.id, ["room.read", "room.message.send"]);
    const postMcp = async (name: string, args: Record<string, unknown>) =>
      mcpApp.request(
        "/mcp",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${session.token}`,
            "x-employee-id": worker.id,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: crypto.randomUUID(),
            method: "tools/call",
            params: { name, arguments: args },
          }),
        },
        bEnv,
      );

    expect((await postMcp("room_whoami", {})).status).toBe(200);
    expect(
      (await postMcp("room_wait", { room_id: room.id, after_seq: 99, timeout_ms: 500 })).status,
    ).toBe(200);

    const period = usagePeriod("day").key;
    const afterIdle = await env.DB.prepare(
      `SELECT used FROM billing_usage WHERE org_id = ? AND metric = 'tool_calls' AND period_key = ?`,
    )
      .bind(org.id, period)
      .first<{ used: number }>();
    expect(afterIdle?.used ?? 0).toBe(0);

    expect(
      (await postMcp("room_history", { room_id: room.id, after_seq: 0, limit: 10 })).status,
    ).toBe(200);
    const afterActive = await env.DB.prepare(
      `SELECT used FROM billing_usage WHERE org_id = ? AND metric = 'tool_calls' AND period_key = ?`,
    )
      .bind(org.id, period)
      .first<{ used: number }>();
    expect(afterActive?.used).toBe(1);
  });
});
