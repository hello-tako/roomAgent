import { sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { registerControlPlaneRoutes } from "../src/control-plane";
import { registerW1PrivacyRoutes } from "../src/w1-privacy";
import { w2RoomAccess } from "../src/w2-room-access";
import {
  authorizeW7Action,
  enforceW7RoomRbacIfEnabled,
  hashW7ContactEmail,
  hashW7FunnelOrgId,
  registerW7TeamEnterpriseGrowthRoutes,
  resolveW7HumanRole,
  resolveW7RoomScopeFilter,
  runDueW7ScheduledAuditExports,
  syncW7RoleBindingFromMembership,
  type ApiApp,
} from "../src/w7-team-enterprise-growth";
import { createStudio, organizationStub } from "./helpers";

type AppEnv = { Bindings: Env; Variables: { requestId: string } };

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const ACCESS_ISSUER = "https://kumiro-admin-test.cloudflareaccess.com";
const ADMIN_AUD = "b".repeat(64);
const CONSOLE_AUD = "a".repeat(64);
const ADMIN_EMAIL = "ops-admin@kumiro.example";

let adminSigningKey: CryptoKey;
let adminJwtToken: string;
let consoleJwtToken: string;

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function signAccessJwt(audience: string, actorEmail: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const encode = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));
  const message =
    encode({ alg: "RS256", kid: "placeholder-w7-kid" }) +
    "." +
    encode({
      iss: ACCESS_ISSUER,
      aud: [audience],
      sub: "placeholder-sub-" + actorEmail,
      email: actorEmail,
      exp: now + 300,
      iat: now,
      type: "app",
    });
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    adminSigningKey,
    new TextEncoder().encode(message),
  );
  return message + "." + b64url(new Uint8Array(sig));
}

function createW7TestApp(): ApiApp {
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
  registerW7TeamEnterpriseGrowthRoutes(app);
  return app;
}

function w7Env(overrides: Record<string, string | undefined> = {}): Env {
  const base: Record<string, unknown> = {
    ...env,
    V7_GATEWAY_ENABLED: "0",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    W7_TEAM_RBAC_V2_ENABLED: "1",
    W7_ENTERPRISE_ENABLED: "1",
    DATA_RESIDENCY_ENABLED: "1",
    W7_ADMIN_OPS_ENABLED: "1",
    W7_PRIVACY_ANALYTICS_ENABLED: "1",
    W7_REFERRALS_ENABLED: "1",
    ACCESS_TEAM_DOMAIN: ACCESS_ISSUER,
    ACCESS_AUD: CONSOLE_AUD,
    ADMIN_ACCESS_AUD: ADMIN_AUD,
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
    throw new Error(`Failed to issue human session: ${issued.reason}`);
  }
  return issued.token;
}

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  adminSigningKey = pair.privateKey;
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== `${ACCESS_ISSUER}/cdn-cgi/access/certs`) {
      throw new Error(`Unexpected outbound fetch in W7 test: ${url}`);
    }
    return Response.json({ keys: [{ ...publicJwk, kid: "placeholder-w7-kid", alg: "RS256" }] });
  });
  adminJwtToken = await signAccessJwt(ADMIN_AUD, ADMIN_EMAIL);
  consoleJwtToken = await signAccessJwt(CONSOLE_AUD, ADMIN_EMAIL);
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("Wave 7: W7-4..W7-8 Team RBAC V2, Enterprise, Admin Ops, Analytics, Referrals", () => {
  it("gates every W7-4..W7-8 route with 404 FEATURE_DISABLED when flags are OFF, including DATA_RESIDENCY_ENABLED isolation", async () => {
    const app = createW7TestApp();
    const { org } = await createStudio("W7 Flags Off Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);

    await env.DB.prepare(`INSERT OR IGNORE INTO platform_admins (email, created_at) VALUES (?, ?)`)
      .bind(ADMIN_EMAIL, new Date().toISOString())
      .run();

    const allOffEnv = w7Env({
      W7_TEAM_RBAC_V2_ENABLED: "0",
      W7_ENTERPRISE_ENABLED: "0",
      DATA_RESIDENCY_ENABLED: "0",
      W7_ADMIN_OPS_ENABLED: "0",
      W7_PRIVACY_ANALYTICS_ENABLED: "0",
      W7_REFERRALS_ENABLED: "0",
    });

    // Unauthenticated callers on /admin/w7/* MUST receive 403 Access denied before flag check (no flag probing)
    for (const unauthAdminReq of [
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}`),
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}/refund-notes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}/abuse-lock`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
      new Request(`https://placeholder-api.test/admin/w7/analytics/funnel`),
    ]) {
      const unauthRes = await app.fetch(unauthAdminReq, allOffEnv, ctx);
      expect(unauthRes.status).toBe(403);
      expect(await unauthRes.json()).toEqual({ error: "Access denied" });
    }

    const requests = [
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/team/v2/permissions-check?action=room.read`,
        {
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/team/v2/roles/${org.createdByUserId}`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ role: "member" }),
        },
      ),
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/groups`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "Ops" }),
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/groups/grp_1/members`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ user_id: org.createdByUserId }),
      }),
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/team/v2/groups/grp_1/members/${org.createdByUserId}`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ to_user_id: org.createdByUserId }),
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer/accept`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ transfer_token: "placeholder" }),
      }),
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer/xfer_1/cancel`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso/verify`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/scim/tokens`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(`https://placeholder-api.test/v1/scim/v2/Users`),
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/audit-exports`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/audit-exports/exp_1`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ status: "paused" }),
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/audit-exports/exp_1`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/residency`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/residency`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ region: "eu" }),
      }),
      new Request(`https://placeholder-api.test/v1/enterprise/contact-sales`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}`, {
        headers: { "cf-access-jwt-assertion": adminJwtToken },
      }),
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}/refund-notes`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": adminJwtToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}/abuse-lock`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": adminJwtToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      new Request(`https://placeholder-api.test/v1/analytics/funnel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
      new Request(`https://placeholder-api.test/admin/w7/analytics/funnel`, {
        headers: { "cf-access-jwt-assertion": adminJwtToken },
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/referrals`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/referrals/code`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/referrals/attribute`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    ];

    for (const req of requests) {
      const res = await app.fetch(req, allOffEnv, ctx);
      expect(res.status, `Expected 404 for ${req.method} ${req.url}`).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("FEATURE_DISABLED");
    }

    // Isolation: W7_ENTERPRISE_ENABLED="1" with DATA_RESIDENCY_ENABLED="0" still blocks residency with 404
    const residencyIsolatedEnv = w7Env({ DATA_RESIDENCY_ENABLED: "0" });
    const ssoRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      residencyIsolatedEnv,
      ctx,
    );
    expect(ssoRes.status).toBe(200);

    const resGet = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/residency`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      residencyIsolatedEnv,
      ctx,
    );
    expect(resGet.status).toBe(404);
    expect(((await resGet.json()) as { error: { code: string } }).error.code).toBe(
      "FEATURE_DISABLED",
    );
  });

  it("W7-4: enforces 5 roles (billing vs guest room_scope), groups, and 2-step atomic ownership transfer", async () => {
    const app = createW7TestApp();
    const { store, org } = await createStudio("W7 RBAC Org");
    const roomAllowed = await store.createRoom(org.id, {
      name: "Allowed Guest Room",
      departmentId: null,
    });
    const roomDenied = await store.createRoom(org.id, { name: "Secret Room", departmentId: null });

    const adminUser = await store.createHumanUser({ displayName: "Admin Ada" });
    const memberUser = await store.createHumanUser({ displayName: "Member Max" });
    const guestUser = await store.createHumanUser({ displayName: "Guest Gia" });
    const billingUser = await store.createHumanUser({ displayName: "Billing Ben" });

    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const activeEnv = w7Env();

    // Assign 4 roles via PUT /roles/:userId
    for (const [uid, role, scope] of [
      [adminUser.id, "admin", undefined],
      [memberUser.id, "member", undefined],
      [guestUser.id, "guest", [roomAllowed.id]],
      [billingUser.id, "billing", undefined],
    ] as const) {
      const res = await app.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/roles/${uid}`, {
          method: "PUT",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify(scope ? { role, room_scope: scope } : { role }),
        }),
        activeEnv,
        ctx,
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as { role: string; mirrored_membership_role: string };
      expect(data.role).toBe(role);
      if (role === "billing" || role === "guest") {
        expect(data.mirrored_membership_role).toBe("viewer");
      }
    }

    // Cannot demote primary owner directly
    const demoteOwnerRes = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/team/v2/roles/${org.createdByUserId}`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ role: "admin" }),
        },
      ),
      activeEnv,
      ctx,
    );
    expect(demoteOwnerRes.status).toBe(409);

    // Billing user: allowed billing.invoices.read, denied workspace/room admin (403)
    const billingToken = await issueHumanToken(org.id, billingUser.id);
    const billingAllow = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/team/v2/permissions-check?action=billing.invoices.read`,
        { headers: { authorization: `Bearer ${billingToken}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(billingAllow.status).toBe(200);
    expect(((await billingAllow.json()) as { allowed: boolean; role: string }).allowed).toBe(true);

    const billingDenyEnforce = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/team/v2/permissions-check?action=room.admin&enforce=1`,
        { headers: { authorization: `Bearer ${billingToken}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(billingDenyEnforce.status).toBe(403);

    const billingGroupRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/groups`, {
        method: "POST",
        headers: { authorization: `Bearer ${billingToken}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "Blocked Group" }),
      }),
      activeEnv,
      ctx,
    );
    expect(billingGroupRes.status).toBe(403);

    // Guest user: allowed in roomAllowed, denied in roomDenied
    const guestToken = await issueHumanToken(org.id, guestUser.id);
    const guestResolved = await resolveW7HumanRole(activeEnv, org.id, guestUser.id);
    expect(guestResolved.role).toBe("guest");
    expect(guestResolved.roomScope).toEqual([roomAllowed.id]);

    const guestAllow = await authorizeW7Action(activeEnv, org.id, guestUser.id, "room.read", {
      roomId: roomAllowed.id,
    });
    expect(guestAllow.allowed).toBe(true);

    const guestDenyRes = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/team/v2/permissions-check?action=room.read&room_id=${roomDenied.id}&enforce=1`,
        { headers: { authorization: `Bearer ${guestToken}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(guestDenyRes.status).toBe(403);

    // Groups CRUD
    const adminToken = await issueHumanToken(org.id, adminUser.id);
    const grpRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/groups`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "Core Engineering", description: "Builders" }),
      }),
      activeEnv,
      ctx,
    );
    expect(grpRes.status).toBe(201);
    const groupId = ((await grpRes.json()) as { group: { id: string } }).group.id;

    const addMemRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/groups/${groupId}/members`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ user_id: memberUser.id }),
      }),
      activeEnv,
      ctx,
    );
    expect(addMemRes.status).toBe(201);

    const teamSnapRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2`, {
        headers: { authorization: `Bearer ${adminToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(teamSnapRes.status).toBe(200);
    const teamSnap = (await teamSnapRes.json()) as {
      members: Array<{ user_id: string; role: string }>;
      groups: Array<{ id: string; member_user_ids: string[] }>;
    };
    expect(teamSnap.members.find((m) => m.user_id === billingUser.id)?.role).toBe("billing");
    expect(teamSnap.groups.find((g) => g.id === groupId)?.member_user_ids).toEqual([memberUser.id]);

    const delMemRes = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/team/v2/groups/${groupId}/members/${memberUser.id}`,
        { method: "DELETE", headers: { authorization: `Bearer ${adminToken}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(delMemRes.status).toBe(200);
    expect(((await delMemRes.json()) as { removed: boolean }).removed).toBe(true);

    // 2-step atomic ownership transfer
    // Admin cannot initiate transfer
    const badInitRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ to_user_id: adminUser.id }),
      }),
      activeEnv,
      ctx,
    );
    expect(badInitRes.status).toBe(403);

    // Primary owner initiates transfer to adminUser
    const initRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ to_user_id: adminUser.id }),
      }),
      activeEnv,
      ctx,
    );
    expect(initRes.status).toBe(201);
    expect(initRes.headers.get("cache-control")).toBe("no-store");
    const initData = (await initRes.json()) as { transfer_token: string; transfer_id: string };
    expect(initData.transfer_token).toMatch(/^kmr_xfer_/);

    // Wrong user cannot accept
    const memberToken = await issueHumanToken(org.id, memberUser.id);
    const wrongAccept = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer/accept`, {
        method: "POST",
        headers: { authorization: `Bearer ${memberToken}`, "content-type": "application/json" },
        body: JSON.stringify({ transfer_token: initData.transfer_token }),
      }),
      activeEnv,
      ctx,
    );
    expect(wrongAccept.status).toBe(403);

    // Target user accepts -> atomic swap in organizations, memberships, role bindings, transfers + audit
    const acceptRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer/accept`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ transfer_token: initData.transfer_token }),
      }),
      activeEnv,
      ctx,
    );
    expect(acceptRes.status).toBe(200);

    const orgAfter = await env.DB.prepare(
      `SELECT created_by_user_id FROM organizations WHERE id = ?`,
    )
      .bind(org.id)
      .first<{ created_by_user_id: string }>();
    expect(orgAfter?.created_by_user_id).toBe(adminUser.id);

    const newOwnerRole = await resolveW7HumanRole(activeEnv, org.id, adminUser.id);
    const oldOwnerRole = await resolveW7HumanRole(activeEnv, org.id, org.createdByUserId);
    expect(newOwnerRole.role).toBe("owner");
    expect(newOwnerRole.isPrimaryOwner).toBe(true);
    expect(oldOwnerRole.role).toBe("admin");
    expect(oldOwnerRole.isPrimaryOwner).toBe(false);

    // Token cannot be reused
    const reuseRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer/accept`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ transfer_token: initData.transfer_token }),
      }),
      activeEnv,
      ctx,
    );
    expect(reuseRes.status).toBe(409);

    const auditRow = await env.DB.prepare(
      `SELECT action FROM org_immutable_audit_logs WHERE org_id = ? AND action = 'w7.ownership_transfer.accept'`,
    )
      .bind(org.id)
      .first<{ action: string }>();
    expect(auditRow?.action).toBe("w7.ownership_transfer.accept");
  });

  it("W7-5: verifies SSO config/verify, SCIM v2 bearer CRUD, audit exports, residency hints, and hashed Contact Sales", async () => {
    const app = createW7TestApp();
    const { org } = await createStudio("W7 Enterprise Org");
    const { org: otherOrg } = await createStudio("W7 Other Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const otherOwnerToken = await issueHumanToken(otherOrg.id, otherOrg.createdByUserId);
    const activeEnv = w7Env();

    // 1. SSO config rejects unsafe issuer
    const badSso = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: "oidc",
          issuer: "http://169.254.169.254/latest",
          domain_allowlist: ["kumiro.example"],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(badSso.status).toBe(400);

    // Valid SSO config
    const putSso = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: "oidc",
          issuer: "https://idp.kumiro.example/oidc",
          domain_allowlist: ["kumiro.example"],
          metadata: { client_id: "placeholder-oidc-client" },
          enabled: true,
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(putSso.status).toBe(200);

    const getSso = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(getSso.status).toBe(200);
    expect(((await getSso.json()) as { sso: { enabled: boolean } }).sso.enabled).toBe(true);

    // Verify SSO: domain mismatch & issuer mismatch rejected, valid domain passes
    const badDomain = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso/verify`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          issuer: "https://idp.kumiro.example/oidc",
          email: "intruder@evil.example",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(badDomain.status).toBe(403);

    const badIssuer = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso/verify`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          issuer: "https://wrong.kumiro.example/oidc",
          email: "alice@kumiro.example",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(badIssuer.status).toBe(403);

    const goodSso = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso/verify`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          issuer: "https://idp.kumiro.example/oidc",
          email: "alice@kumiro.example",
          subject: "sub-alice-01",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(goodSso.status).toBe(200);
    expect(((await goodSso.json()) as { verified: boolean }).verified).toBe(true);

    // 2. SCIM v2 tokens + /v1/scim/v2/Users
    const createScimToken = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/scim/tokens`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "Okta Prod Sync" }),
      }),
      activeEnv,
      ctx,
    );
    expect(createScimToken.status).toBe(201);
    const scimTokenBody = (await createScimToken.json()) as {
      token: { id: string };
      scim_token: string;
    };
    expect(scimTokenBody.scim_token).toMatch(/^kmr_scim_/);

    // Token list never leaks raw token
    const listTokensRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/scim/tokens`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      activeEnv,
      ctx,
    );
    const listTokensJson = await listTokensRes.text();
    expect(listTokensJson).not.toContain(scimTokenBody.scim_token);

    // Invalid SCIM token rejected
    const badScimToken = "placeholder_" + "0".repeat(48);
    const badScimRes = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users`, {
        headers: { authorization: `Bearer ${badScimToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(badScimRes.status).toBe(401);

    // Create SCIM user
    const scimCreateUser = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${scimTokenBody.scim_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
          userName: "scim-user@kumiro.example",
          displayName: "SCIM Sam",
          active: true,
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(scimCreateUser.status).toBe(201);
    const scimUser = (await scimCreateUser.json()) as {
      schemas: string[];
      id: string;
      active: boolean;
    };
    expect(scimUser.schemas).toContain("urn:ietf:params:scim:schemas:core:2.0:User");
    expect(scimUser.active).toBe(true);
    const createJournal = await env.DB.prepare(
      `SELECT operation, phase, status FROM w7_scim_recovery_operations
       WHERE org_id = ? AND user_id = ? AND operation = 'create'`,
    )
      .bind(org.id, scimUser.id)
      .first<{ operation: string; phase: string; status: string }>();
    expect(createJournal).toEqual({ operation: "create", phase: "completed", status: "completed" });

    const scimCreateReplay = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${scimTokenBody.scim_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
          userName: "scim-user@kumiro.example",
          displayName: "SCIM Sam",
          active: true,
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(scimCreateReplay.status).toBe(201);
    expect(((await scimCreateReplay.json()) as { id: string }).id).toBe(scimUser.id);
    const membershipCount = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM organization_human_memberships WHERE org_id = ? AND user_id = ?`,
    )
      .bind(org.id, scimUser.id)
      .first<{ n: number }>();
    expect(Number(membershipCount?.n)).toBe(1);

    // List SCIM users scoped to org only (does not contain otherOrg owner)
    const scimList = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users`, {
        headers: { authorization: `Bearer ${scimTokenBody.scim_token}` },
      }),
      activeEnv,
      ctx,
    );
    expect(scimList.status).toBe(200);
    const scimListBody = (await scimList.json()) as {
      totalResults: number;
      Resources: Array<{ id: string }>;
    };
    expect(scimListBody.Resources.some((u) => u.id === scimUser.id)).toBe(true);
    expect(scimListBody.Resources.some((u) => u.id === otherOrg.createdByUserId)).toBe(false);

    // PATCH SCIM user to active: false
    const scimPatch = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users/${scimUser.id}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${scimTokenBody.scim_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
          Operations: [
            { op: "replace", path: "active", value: false },
            { op: "replace", path: "displayName", value: "SCIM Sam Disabled" },
          ],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(scimPatch.status).toBe(200);
    const patchedBody = (await scimPatch.json()) as { active: boolean; displayName: string };
    expect(patchedBody.active).toBe(false);
    expect(patchedBody.displayName).toBe("SCIM Sam Disabled");
    const updateJournal = await env.DB.prepare(
      `SELECT operation, phase, status FROM w7_scim_recovery_operations
       WHERE org_id = ? AND user_id = ? AND operation = 'update'`,
    )
      .bind(org.id, scimUser.id)
      .first<{ operation: string; phase: string; status: string }>();
    expect(updateJournal).toEqual({ operation: "update", phase: "completed", status: "completed" });

    // DELETE SCIM user returns SCIM User JSON with active: false
    const scimDel = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users/${scimUser.id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${scimTokenBody.scim_token}` },
      }),
      activeEnv,
      ctx,
    );
    expect(scimDel.status).toBe(200);
    expect(((await scimDel.json()) as { active: boolean }).active).toBe(false);
    const deleteJournal = await env.DB.prepare(
      `SELECT operation, phase, status FROM w7_scim_recovery_operations
       WHERE org_id = ? AND user_id = ? AND operation = 'delete'`,
    )
      .bind(org.id, scimUser.id)
      .first<{ operation: string; phase: string; status: string }>();
    expect(deleteJournal).toEqual({ operation: "delete", phase: "completed", status: "completed" });

    const recoveryOperationId = `scimop_${"c".repeat(64)}`;
    const recoveryUserId = `usr_${"c".repeat(32)}`;
    const recoveryTimestamp = new Date().toISOString();
    const recoveryIntent = {
      version: 1,
      kind: "create",
      userName: "recovery-sam@kumiro.example",
      displayName: "Recovery Sam",
      externalId: null,
      active: false,
      actorId: org.createdByUserId,
      tokenId: scimTokenBody.token.id,
      timestamp: recoveryTimestamp,
    };
    const stableRecoveryIntent = {
      active: false,
      actorId: org.createdByUserId,
      displayName: "Recovery Sam",
      externalId: null,
      kind: "create",
      tokenId: scimTokenBody.token.id,
      userName: "recovery-sam@kumiro.example",
      version: 1,
    };
    await env.DB.prepare(
      `INSERT INTO w7_scim_recovery_operations (
         operation_id, org_id, user_id, operation, phase, status, last_error,
         created_at, updated_at, intent_json, intent_hash, claim_token, claim_expires_at
       ) VALUES (?, ?, ?, 'create', 'profile_write_intent', 'recovery_required',
                 'ORG_AUTHORITY_UNAVAILABLE', ?, ?, ?, ?, NULL, NULL)`,
    )
      .bind(
        recoveryOperationId,
        org.id,
        recoveryUserId,
        recoveryTimestamp,
        recoveryTimestamp,
        JSON.stringify(recoveryIntent),
        await sha256Hex(JSON.stringify(stableRecoveryIntent)),
      )
      .run();

    const insertRecoveryOperation = async (input: {
      operationId: string;
      userId: string;
      operation: "create" | "update" | "delete";
      phase: string;
      intent: Record<string, unknown> | null;
    }) => {
      const now = new Date().toISOString();
      const stableIntent = input.intent
        ? Object.fromEntries(
            Object.entries(input.intent)
              .filter(([key]) => key !== "timestamp")
              .sort(([left], [right]) => left.localeCompare(right)),
          )
        : null;
      await env.DB.prepare(
        `INSERT INTO w7_scim_recovery_operations (
           operation_id, org_id, user_id, operation, phase, status, last_error,
           created_at, updated_at, intent_json, intent_hash, claim_token, claim_expires_at
         ) VALUES (?, ?, ?, ?, ?, 'recovery_required', 'FIXTURE_RECOVERY_REQUIRED', ?, ?, ?, ?, NULL, NULL)`,
      )
        .bind(
          input.operationId,
          org.id,
          input.userId,
          input.operation,
          input.phase,
          now,
          now,
          input.intent ? JSON.stringify(input.intent) : null,
          stableIntent ? await sha256Hex(JSON.stringify(stableIntent)) : null,
        )
        .run();
    };

    const recoveryList = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/scim/recovery`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(recoveryList.status).toBe(200);
    const recoveryListBody = (await recoveryList.json()) as {
      operations: Array<{ operation_id: string; intent_available: boolean }>;
    };
    expect(
      recoveryListBody.operations.find(
        (operation) => operation.operation_id === recoveryOperationId,
      )?.intent_available,
    ).toBe(true);

    const recoveryPath = `https://placeholder-api.test/orgs/${org.id}/enterprise/scim/recovery/${recoveryOperationId}/reconcile`;
    const recoveryDryRun = await app.fetch(
      new Request(recoveryPath, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ dry_run: true }),
      }),
      activeEnv,
      ctx,
    );
    expect(recoveryDryRun.status).toBe(200);
    expect(((await recoveryDryRun.json()) as { dry_run: boolean }).dry_run).toBe(true);
    const beforeRecovery = await env.DB.prepare(`SELECT id FROM human_users WHERE id = ? LIMIT 1`)
      .bind(recoveryUserId)
      .first();
    expect(beforeRecovery).toBeNull();

    const reconcileRequest = () =>
      new Request(recoveryPath, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ dry_run: false }),
      });
    const reconcileFor = (targetOperationId: string, token = ownerToken, targetOrgId = org.id) =>
      app.fetch(
        new Request(
          `https://placeholder-api.test/orgs/${targetOrgId}/enterprise/scim/recovery/${targetOperationId}/reconcile`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ dry_run: false }),
          },
        ),
        activeEnv,
        ctx,
      );
    const activeLeaseExpiry = new Date(Date.now() + 60_000).toISOString();
    const activeClaimToken = ["test", "claim", "active"].join("_");
    await env.DB.prepare(
      `UPDATE w7_scim_recovery_operations SET claim_token = ?, claim_expires_at = ?
       WHERE org_id = ? AND operation_id = ?`,
    )
      .bind(activeClaimToken, activeLeaseExpiry, org.id, recoveryOperationId)
      .run();
    expect((await app.fetch(reconcileRequest(), activeEnv, ctx)).status).toBe(409);
    const expiredLease = new Date(Date.now() - 1_000).toISOString();
    await env.DB.prepare(
      `UPDATE w7_scim_recovery_operations SET claim_expires_at = ?
       WHERE org_id = ? AND operation_id = ?`,
    )
      .bind(expiredLease, org.id, recoveryOperationId)
      .run();
    const concurrentRecovery = await Promise.all([
      app.fetch(reconcileRequest(), activeEnv, ctx),
      app.fetch(reconcileRequest(), activeEnv, ctx),
    ]);
    expect(concurrentRecovery.map((response) => response.status).sort()).toEqual([200, 409]);
    const recoveredJournal = await env.DB.prepare(
      `SELECT phase, status, intent_json, claim_token FROM w7_scim_recovery_operations
       WHERE org_id = ? AND operation_id = ? LIMIT 1`,
    )
      .bind(org.id, recoveryOperationId)
      .first<{
        phase: string;
        status: string;
        intent_json: string | null;
        claim_token: string | null;
      }>();
    expect(recoveredJournal).toEqual({
      phase: "reconciled",
      status: "completed",
      intent_json: null,
      claim_token: null,
    });
    const recoveredMembership = await env.DB.prepare(
      `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(org.id, recoveryUserId)
      .first<{ status: string }>();
    expect(recoveredMembership?.status).toBe("suspended");
    const recoveredProfiles = await organizationStub(org.id).listScimProfiles(org.id);
    expect(recoveredProfiles.some((profile) => profile.userId === recoveryUserId)).toBe(true);

    // Fill the default one-seat cap with the primary owner before replaying active operations.
    const seatTimestamp = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO organization_human_memberships (
         id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at
       ) VALUES (?, ?, ?, 'owner', 'active', ?, ?, ?)
       ON CONFLICT(org_id, user_id) DO UPDATE SET role = 'owner', status = 'active', updated_at = excluded.updated_at`,
    )
      .bind(
        `hmem_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        org.createdByUserId,
        org.createdByUserId,
        seatTimestamp,
        seatTimestamp,
      )
      .run();
    const occupiedSeats = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM organization_human_memberships WHERE org_id = ? AND status = 'active'`,
    )
      .bind(org.id)
      .first<{ n: number }>();
    expect(Number(occupiedSeats?.n)).toBe(1);

    const activeCreateOperationId = `scimop_${"d".repeat(64)}`;
    const activeCreateUserId = `usr_${"d".repeat(32)}`;
    const activeCreateIntent = {
      version: 1,
      kind: "create",
      userName: "seat-blocked@kumiro.example",
      displayName: "Seat Blocked",
      externalId: null,
      active: true,
      actorId: org.createdByUserId,
      tokenId: scimTokenBody.token.id,
      timestamp: new Date().toISOString(),
    };
    await insertRecoveryOperation({
      operationId: activeCreateOperationId,
      userId: activeCreateUserId,
      operation: "create",
      phase: "profile_write_intent",
      intent: activeCreateIntent,
    });
    expect((await reconcileFor(activeCreateOperationId)).status).toBe(502);
    const blockedCreateJournal = await env.DB.prepare(
      `SELECT status, last_error FROM w7_scim_recovery_operations WHERE operation_id = ? AND org_id = ?`,
    )
      .bind(activeCreateOperationId, org.id)
      .first<{ status: string; last_error: string | null }>();
    expect(blockedCreateJournal).toEqual({
      status: "recovery_required",
      last_error: "SCIM_SEAT_LIMIT_CHANGED",
    });
    expect(
      await env.DB.prepare(`SELECT id FROM human_users WHERE id = ? LIMIT 1`)
        .bind(activeCreateUserId)
        .first(),
    ).toBeNull();
    const afterBlockedCreateProfiles = await organizationStub(org.id).listScimProfiles(org.id);
    expect(
      afterBlockedCreateProfiles.some((profile) => profile.userId === activeCreateUserId),
    ).toBe(false);
    const blockedCreateDo = await organizationStub(org.id).describeActor({
      orgId: org.id,
      actorType: "human",
      actorId: activeCreateUserId,
    });
    expect(blockedCreateDo.roles).toEqual([]);

    const updateOperationId = `scimop_${"e".repeat(64)}`;
    const updateIntent = {
      version: 1,
      kind: "update",
      finalStatus: "active",
      finalDisplayName: "Recovery Sam Active",
      finalUserName: "recovery-sam@kumiro.example",
      finalExternalId: null,
      writeProfile: true,
      updateDisplayName: true,
      nextActive: true,
      restoreRole: "member",
      actorId: org.createdByUserId,
      tokenId: scimTokenBody.token.id,
      timestamp: new Date().toISOString(),
    };
    await insertRecoveryOperation({
      operationId: updateOperationId,
      userId: recoveryUserId,
      operation: "update",
      phase: "profile_write_intent",
      intent: updateIntent,
    });
    expect((await reconcileFor(updateOperationId)).status).toBe(502);
    const updateSeatState = await env.DB.prepare(
      `SELECT m.status AS membership_status, b.status AS binding_status
       FROM organization_human_memberships m
       LEFT JOIN w7_org_role_bindings b ON b.org_id = m.org_id AND b.user_id = m.user_id
       WHERE m.org_id = ? AND m.user_id = ? LIMIT 1`,
    )
      .bind(org.id, recoveryUserId)
      .first<{ membership_status: string; binding_status: string | null }>();
    expect(updateSeatState).toEqual({ membership_status: "suspended", binding_status: "revoked" });
    const blockedUpdateDo = await organizationStub(org.id).describeActor({
      orgId: org.id,
      actorType: "human",
      actorId: recoveryUserId,
    });
    expect(blockedUpdateDo.roles).toEqual([]);
    const blockedUpdateAuth = await organizationStub(org.id).authorize({
      orgId: org.id,
      actorType: "human",
      actorId: recoveryUserId,
      action: "room.read",
      resourceType: "organization",
      resourceId: org.id,
    });
    expect(blockedUpdateAuth.decision).toBe("DENY");

    const deleteOperationId = `scimop_${"f".repeat(64)}`;
    const deleteIntent = {
      version: 1,
      kind: "delete",
      actorId: org.createdByUserId,
      tokenId: scimTokenBody.token.id,
      timestamp: new Date().toISOString(),
    };
    await insertRecoveryOperation({
      operationId: deleteOperationId,
      userId: recoveryUserId,
      operation: "delete",
      phase: "profile_delete_intent",
      intent: deleteIntent,
    });
    expect((await reconcileFor(deleteOperationId)).status).toBe(200);
    const deletedRecoveryMembership = await env.DB.prepare(
      `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(org.id, recoveryUserId)
      .first<{ status: string }>();
    expect(deletedRecoveryMembership?.status).toBe("removed");
    const deletedRecoveryProfiles = await organizationStub(org.id).listScimProfiles(org.id);
    expect(deletedRecoveryProfiles.some((profile) => profile.userId === recoveryUserId)).toBe(
      false,
    );
    const deletedRecoveryDo = await organizationStub(org.id).describeActor({
      orgId: org.id,
      actorType: "human",
      actorId: recoveryUserId,
    });
    expect(deletedRecoveryDo.roles).toEqual([]);

    const legacyOperationId = `scimop_${"a".repeat(64)}`;
    await insertRecoveryOperation({
      operationId: legacyOperationId,
      userId: `usr_${"a".repeat(32)}`,
      operation: "create",
      phase: "profile_write_intent",
      intent: null,
    });
    expect((await reconcileFor(legacyOperationId)).status).toBe(409);
    const legacyState = await env.DB.prepare(
      `SELECT status, phase, intent_json FROM w7_scim_recovery_operations WHERE operation_id = ? AND org_id = ?`,
    )
      .bind(legacyOperationId, org.id)
      .first<{ status: string; phase: string; intent_json: string | null }>();
    expect(legacyState).toEqual({
      status: "recovery_required",
      phase: "profile_write_intent",
      intent_json: null,
    });

    const ownerChangedOperationId = `scimop_${"b".repeat(64)}`;
    const ownerChangedIntent = {
      version: 1,
      kind: "create",
      userName: "owner-changed@kumiro.example",
      displayName: "Owner Changed",
      externalId: null,
      active: false,
      actorId: otherOrg.createdByUserId,
      tokenId: scimTokenBody.token.id,
      timestamp: new Date().toISOString(),
    };
    await insertRecoveryOperation({
      operationId: ownerChangedOperationId,
      userId: `usr_${"b".repeat(32)}`,
      operation: "create",
      phase: "profile_write_intent",
      intent: ownerChangedIntent,
    });
    expect((await reconcileFor(ownerChangedOperationId)).status).toBe(502);
    const ownerChangedState = await env.DB.prepare(
      `SELECT status, last_error FROM w7_scim_recovery_operations WHERE operation_id = ? AND org_id = ?`,
    )
      .bind(ownerChangedOperationId, org.id)
      .first<{ status: string; last_error: string | null }>();
    expect(ownerChangedState).toEqual({
      status: "recovery_required",
      last_error: "SCIM_PRIMARY_OWNER_CHANGED",
    });
    expect((await reconcileFor(ownerChangedOperationId, otherOwnerToken, otherOrg.id)).status).toBe(
      404,
    );

    // Revoke SCIM token and confirm it stops working
    const revokeRes = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/enterprise/scim/tokens/${scimTokenBody.token.id}`,
        { method: "DELETE", headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(revokeRes.status).toBe(200);

    const revokedUse = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users`, {
        headers: { authorization: `Bearer ${scimTokenBody.scim_token}` },
      }),
      activeEnv,
      ctx,
    );
    expect(revokedUse.status).toBe(401);

    // 3. Scheduled Audit Exports
    const createExport = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/audit-exports`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          cadence: "daily",
          format: "jsonl",
          destination_ref: "r2://kumiro-audit-exports/daily",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(createExport.status).toBe(201);
    const exportId = ((await createExport.json()) as { schedule: { id: string } }).schedule.id;

    const runExport = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/enterprise/audit-exports/${exportId}/run`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(runExport.status).toBe(200);
    const runData = (await runExport.json()) as {
      row_count: number;
      last_exported_at: string;
      content: string;
    };
    expect(runData.row_count).toBeGreaterThanOrEqual(2);
    expect(runData.last_exported_at).toBeTruthy();
    expect(runData.content).toContain("w7.sso.configure");

    // 4. Data Residency
    const putResidency = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/residency`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ region: "eu" }),
      }),
      activeEnv,
      ctx,
    );
    expect(putResidency.status).toBe(200);
    const residencyData = (await putResidency.json()) as {
      region: string;
      do_location_hint: string;
      r2_prefix: string;
    };
    expect(residencyData.region).toBe("eu");
    expect(residencyData.do_location_hint).toBe("weur");
    expect(residencyData.r2_prefix).toBe(`org-${org.id}/eu/`);

    // 5. Contact Sales stores hashed email only
    const leadEmail = "buyer@acme.kumiro.example";
    const leadRes = await app.fetch(
      new Request(`https://placeholder-api.test/v1/enterprise/contact-sales`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          company_name: "Acme Robotics",
          email: leadEmail,
          requested_seats: 50,
          region_preference: "apac",
          notes: "Need SCIM and EU residency",
          org_id: org.id,
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(leadRes.status).toBe(201);
    const leadText = await leadRes.text();
    expect(leadText).not.toContain(leadEmail);
    const leadBody = JSON.parse(leadText) as { lead_id: string; contact_email_hash: string };
    const expectedLeadHmac = await hashW7ContactEmail(activeEnv, leadEmail);
    expect(leadBody.contact_email_hash).toBe(expectedLeadHmac);
    expect(leadBody.contact_email_hash).not.toBe(await sha256Hex(leadEmail));

    const storedLead = await env.DB.prepare(
      `SELECT contact_email_hash, company_name FROM w7_enterprise_leads WHERE id = ?`,
    )
      .bind(leadBody.lead_id)
      .first<{ contact_email_hash: string; company_name: string }>();
    expect(storedLead?.contact_email_hash).toBe(expectedLeadHmac);
  });

  it("W7-6: enforces verifyPlatformAdmin on /admin/w7/*, reads commercial summary, records manual refund note, and toggles abuse lock", async () => {
    const app = createW7TestApp();
    const { org } = await createStudio("W7 Admin Ops Org");
    const activeEnv = w7Env();

    await env.DB.prepare(`DELETE FROM platform_admins`).run();
    await env.DB.prepare(`INSERT INTO platform_admins (email, created_at) VALUES (?, ?)`)
      .bind(ADMIN_EMAIL, new Date().toISOString())
      .run();

    // Seed billing subscription, usage meter, and invoice
    const nowIso = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           status, plan_tier, seats, seat_quantity, billing_interval, created_at, updated_at
         ) VALUES (?, ?, ?, 'team_monthly', 'active', 'active', 'active', 'team', 5, 5, 'monthly', ?, ?)`,
      ).bind(`sub_placeholder_${org.id}`, org.createdByUserId, org.id, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO w7_usage_meters (org_id, period_ym, agent_messages, tasks_completed, runner_minutes, storage_bytes, packs_installed, integrations_active, updated_at)
         VALUES (?, '2026-12', 420, 35, 18.5, 102400, 2, 1, ?)`,
      ).bind(org.id, nowIso),
      env.DB.prepare(
        `INSERT INTO w7_billing_invoices (id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity, amount_cents, currency, status, reason, created_at, updated_at)
         VALUES (?, ?, ?, 'team', 'monthly', 5, 9900, 'USD', 'paid', 'subscription', ?, ?)`,
      ).bind(`inv_${org.id}`, org.id, `dodo_inv_${org.id}`, nowIso, nowIso),
    ]);

    // Unauthenticated & console-audience JWT rejected with 403 "Access denied"
    const unauthRes = await app.fetch(
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}`),
      activeEnv,
      ctx,
    );
    expect(unauthRes.status).toBe(403);
    expect(await unauthRes.json()).toEqual({ error: "Access denied" });

    const consoleAudRes = await app.fetch(
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}`, {
        headers: { "cf-access-jwt-assertion": consoleJwtToken },
      }),
      activeEnv,
      ctx,
    );
    expect(consoleAudRes.status).toBe(403);

    // Record manual refund note (record-only, never moves funds)
    const refundRes = await app.fetch(
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}/refund-notes`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": adminJwtToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          invoice_id: `inv_${org.id}`,
          dodo_reference: "dodo_manual_ref_001",
          amount_cents: 4950,
          reason: "Customer goodwill credit handled manually in Dodo",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(refundRes.status).toBe(201);
    const refundData = (await refundRes.json()) as {
      execution_mode: string;
      refund_note: { recorded_by: string; amount_cents: number };
    };
    expect(refundData.execution_mode).toBe("record_only_dodo_manual");
    expect(refundData.refund_note.recorded_by).toBe(ADMIN_EMAIL);
    expect(refundData.refund_note.amount_cents).toBe(4950);

    // Lock org for abuse -> updates w7_org_abuse_locks & platform_org_controls
    const lockRes = await app.fetch(
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}/abuse-lock`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": adminJwtToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ locked: true, reason: "Automated abuse spike" }),
      }),
      activeEnv,
      ctx,
    );
    expect(lockRes.status).toBe(200);
    expect(((await lockRes.json()) as { locked: boolean }).locked).toBe(true);

    const ctlLocked = await env.DB.prepare(
      `SELECT locked FROM platform_org_controls WHERE org_id = ?`,
    )
      .bind(org.id)
      .first<{ locked: number }>();
    expect(ctlLocked?.locked).toBe(1);

    // GET /admin/w7/orgs/:orgId returns full commercial snapshot
    const summaryRes = await app.fetch(
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}`, {
        headers: { "cf-access-jwt-assertion": adminJwtToken },
      }),
      activeEnv,
      ctx,
    );
    expect(summaryRes.status).toBe(200);
    const summary = (await summaryRes.json()) as {
      subscription: { plan_code: string };
      usage_meters: Array<{ agent_messages: number }>;
      invoices: Array<{ id: string }>;
      refund_notes: Array<{ dodo_reference: string }>;
      abuse_lock: { locked: number };
    };
    expect(summary.subscription.plan_code).toBe("team");
    expect(summary.usage_meters[0]?.agent_messages).toBe(420);
    expect(summary.invoices[0]?.id).toBe(`inv_${org.id}`);
    expect(summary.refund_notes[0]?.dodo_reference).toBe("dodo_manual_ref_001");
    expect(summary.abuse_lock.locked).toBe(1);

    // Unlock org
    const unlockRes = await app.fetch(
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}/abuse-lock`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": adminJwtToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ locked: false, reason: "Verified benign traffic" }),
      }),
      activeEnv,
      ctx,
    );
    expect(unlockRes.status).toBe(200);
    const ctlUnlocked = await env.DB.prepare(
      `SELECT locked FROM platform_org_controls WHERE org_id = ?`,
    )
      .bind(org.id)
      .first<{ locked: number }>();
    expect(ctlUnlocked?.locked).toBe(0);
  });

  it("W7-7 & W7-8: hashes funnel analytics (rejects PII), aggregates conversions, and enforces non-self recorded_only referrals", async () => {
    const app = createW7TestApp();
    const { org: org1 } = await createStudio("W7 Funnel Referrer Org");
    const { org: org2 } = await createStudio("W7 Funnel Referred Org");
    const activeEnv = w7Env();

    await env.DB.prepare(`INSERT OR IGNORE INTO platform_admins (email, created_at) VALUES (?, ?)`)
      .bind(ADMIN_EMAIL, new Date().toISOString())
      .run();

    // W7-7: Reject PII fields
    const piiRes = await app.fetch(
      new Request(`https://placeholder-api.test/v1/analytics/funnel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          org_id: org1.id,
          stage: "signup",
          ip: "198.51.100.1",
          email: "pii@kumiro.example",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(piiRes.status).toBe(400);
    expect(((await piiRes.json()) as { error: { code: string } }).error.code).toBe(
      "PII_FIELDS_FORBIDDEN",
    );

    // Record funnel events across 2 orgs
    const funnelOrg1Bearer = await issueHumanToken(org1.id, org1.createdByUserId);
    const funnelOrg2Bearer = await issueHumanToken(org2.id, org2.createdByUserId);
    const bearerByOrg: Record<string, string> = {
      [org1.id]: funnelOrg1Bearer,
      [org2.id]: funnelOrg2Bearer,
    };
    const events: Array<[string, string, string]> = [
      [org1.id, "signup", "en"],
      [org1.id, "activated", "en"],
      [org1.id, "room_created", "en"],
      [org1.id, "agent_connected", "en"],
      [org1.id, "trial_started", "en"],
      [org1.id, "paid_converted", "en"],
      [org2.id, "signup", "vi"],
      [org2.id, "activated", "vi"],
    ];

    for (const [orgId, stage, locale] of events) {
      const evRes = await app.fetch(
        new Request(`https://placeholder-api.test/v1/analytics/funnel`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${bearerByOrg[orgId]!}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            org_id: orgId,
            stage,
            locale,
            day_bucket: "2026-12-15",
          }),
        }),
        activeEnv,
        ctx,
      );
      expect(evRes.status).toBe(201);
      const evBody = (await evRes.json()) as { org_id_hash: string };
      expect(evBody.org_id_hash).toBe(await hashW7FunnelOrgId(activeEnv, orgId));
      expect(evBody.org_id_hash).not.toBe(await sha256Hex(orgId));
    }

    // Verify raw orgId is not stored in w7_product_funnel_events
    const rawCheck = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM w7_product_funnel_events WHERE org_id_hash = ?`,
    )
      .bind(org1.id)
      .first<{ n: number }>();
    expect(rawCheck?.n).toBe(0);

    // Non-admin rejected from admin analytics
    const nonAdminFunnel = await app.fetch(
      new Request(`https://placeholder-api.test/admin/w7/analytics/funnel`),
      activeEnv,
      ctx,
    );
    expect(nonAdminFunnel.status).toBe(403);

    // Admin reads funnel conversion summary
    const adminFunnel = await app.fetch(
      new Request(
        `https://placeholder-api.test/admin/w7/analytics/funnel?from_day=2026-12-15&to_day=2026-12-15`,
        { headers: { "cf-access-jwt-assertion": adminJwtToken } },
      ),
      activeEnv,
      ctx,
    );
    expect(adminFunnel.status).toBe(200);
    const funnelBody = (await adminFunnel.json()) as {
      total_events: number;
      stages: Array<{
        stage: string;
        unique_orgs: number;
        conversion_from_signup_pct: number;
      }>;
    };
    expect(funnelBody.total_events).toBeGreaterThanOrEqual(8);
    const paidStage = funnelBody.stages.find((s) => s.stage === "paid_converted");
    expect(paidStage?.unique_orgs).toBeGreaterThanOrEqual(1);
    expect(paidStage?.conversion_from_signup_pct).toBeGreaterThan(0);

    // W7-8: Referrals & Affiliates
    const org1Token = await issueHumanToken(org1.id, org1.createdByUserId);
    const org2Token = await issueHumanToken(org2.id, org2.createdByUserId);

    const codeRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org1.id}/referrals/code`, {
        method: "POST",
        headers: { authorization: `Bearer ${org1Token}`, "content-type": "application/json" },
        body: JSON.stringify({ kind: "affiliate", code: "KUMIRO-PARTNER-1" }),
      }),
      activeEnv,
      ctx,
    );
    expect(codeRes.status).toBe(201);
    const codeData = (await codeRes.json()) as {
      code: { code: string };
      payout_status: string;
    };
    expect(codeData.code.code).toBe("KUMIRO-PARTNER-1");
    expect(codeData.payout_status).toBe("recorded_only");

    // Self-referral forbidden (409 SELF_REFERRAL_FORBIDDEN)
    const selfRefRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org1.id}/referrals/attribute`, {
        method: "POST",
        headers: { authorization: `Bearer ${org1Token}`, "content-type": "application/json" },
        body: JSON.stringify({ code: "KUMIRO-PARTNER-1" }),
      }),
      activeEnv,
      ctx,
    );
    expect(selfRefRes.status).toBe(409);
    expect(((await selfRefRes.json()) as { error: { code: string } }).error.code).toBe(
      "SELF_REFERRAL_FORBIDDEN",
    );

    // Cross-org attribution succeeds with payout_status = 'recorded_only'
    const attrRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org2.id}/referrals/attribute`, {
        method: "POST",
        headers: { authorization: `Bearer ${org2Token}`, "content-type": "application/json" },
        body: JSON.stringify({
          code: "KUMIRO-PARTNER-1",
          stage: "activated",
          reward_note: "Partner cohort Q4",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(attrRes.status).toBe(201);
    const attrBody = (await attrRes.json()) as {
      attribution: { payout_status: string; referred_org_id: string };
    };
    expect(attrBody.attribution.payout_status).toBe("recorded_only");
    expect(attrBody.attribution.referred_org_id).toBe(org2.id);

    // Referrer sees attribution in GET /orgs/:orgId/referrals
    const listRefRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org1.id}/referrals`, {
        headers: { authorization: `Bearer ${org1Token}` },
      }),
      activeEnv,
      ctx,
    );
    expect(listRefRes.status).toBe(200);
    const listRefBody = (await listRefRes.json()) as {
      payout_mode: string;
      attributions: Array<{ referred_org_id: string; payout_status: string }>;
    };
    expect(listRefBody.payout_mode).toBe("recorded_only");
    expect(listRefBody.attributions.some((a) => a.referred_org_id === org2.id)).toBe(true);
  });

  it("W7 reviewer regression: DO ownership sync, SCIM op:remove + PAT/DO revocation, role fail-closed, real room RBAC & quota enforcement, same-user referral block, audit pause & idempotent refund notes", async () => {
    const { store, org } = await createStudio("W7 Hardening Team Org");
    const { org: secondOrgSameOwner } = await createStudio("W7 Second Same-Owner Org");
    const app = createW7TestApp();
    registerControlPlaneRoutes(app);
    app.get("/test/orgs/:orgId/rooms/:roomId/w2", async (c) => {
      const res = await w2RoomAccess(c, "room.read");
      if (res instanceof Response) return res;
      return c.json({ ok: true, role: res.role });
    });

    const activeEnv = w7Env({
      W7_ENTITLEMENTS_V2_ENABLED: "1",
      ACCESS_TEAM_DOMAIN: ACCESS_ISSUER,
      ADMIN_ACCESS_AUD: ADMIN_AUD,
    });
    await env.DB.prepare(`DELETE FROM platform_admins`).run();
    await env.DB.prepare(`INSERT INTO platform_admins (email, created_at) VALUES (?, ?)`)
      .bind(ADMIN_EMAIL, new Date().toISOString())
      .run();

    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const outsiderUser = await store.createHumanUser({ displayName: "Platform Outsider" });
    const adminUser = await store.createHumanUser({ displayName: "Org Admin" });
    const billingUser = await store.createHumanUser({ displayName: "Billing User" });
    const guestUser = await store.createHumanUser({ displayName: "Guest User" });
    const scimMember = await store.createHumanUser({ displayName: "SCIM Member" });
    const targetOwner = await store.createHumanUser({ displayName: "Future Owner" });

    for (const u of [adminUser, billingUser, guestUser, scimMember, targetOwner]) {
      await organizationStub(org.id).upsertHumanMember({
        orgId: org.id,
        actorType: "human",
        actorId: org.createdByUserId,
        targetUserId: u.id,
        role: u.id === adminUser.id ? "admin" : "member",
      });
    }

    const r1 = await store.createRoom(org.id, { name: "Allowed Room", departmentId: null });
    const r2 = await store.createRoom(org.id, { name: "Restricted Room", departmentId: null });
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
         VALUES (?, ?, 'human', ?, 'member')`,
      ).bind(org.id, r1.id, guestUser.id),
      env.DB.prepare(
        `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
         VALUES (?, ?, 'human', ?, 'member')`,
      ).bind(org.id, r2.id, guestUser.id),
      env.DB.prepare(
        `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
         VALUES (?, ?, 'human', ?, 'member')`,
      ).bind(org.id, r1.id, billingUser.id),
    ]);

    // Assign W7 roles: billing + guest(r1 only)
    const assignBilling = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/roles/${billingUser.id}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ role: "billing" }),
      }),
      activeEnv,
      ctx,
    );
    expect(assignBilling.status).toBe(200);

    const assignGuest = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/roles/${guestUser.id}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ role: "guest", room_scope: [r1.id] }),
      }),
      activeEnv,
      ctx,
    );
    expect(assignGuest.status).toBe(200);

    // 1. Admin PUT /team/v2/roles/:userId rejects non-member platform usr_* (404 MEMBER_NOT_IN_ORG)
    const adminToken = await issueHumanToken(org.id, adminUser.id);
    const addOutsider = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/roles/${outsiderUser.id}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ role: "member" }),
      }),
      activeEnv,
      ctx,
    );
    expect(addOutsider.status).toBe(404);

    // Admin/Owner cannot reactivate a suspended member via /roles/:userId (409 MEMBER_INACTIVE) & admin cannot touch admin
    const secondAdmin = await store.createHumanUser({ displayName: "Suspended Admin" });
    await organizationStub(org.id).upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      targetUserId: secondAdmin.id,
      role: "admin",
    });
    await env.DB.prepare(
      `UPDATE organization_human_memberships SET status = 'suspended' WHERE org_id = ? AND user_id = ?`,
    )
      .bind(org.id, secondAdmin.id)
      .run();
    const adminTouchSuspended = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/roles/${secondAdmin.id}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ role: "member" }),
      }),
      activeEnv,
      ctx,
    );
    expect(adminTouchSuspended.status).toBe(409);

    // 2. Real RBAC enforcement: billing & guest rejected on GET team/residency/referrals AND on room endpoints
    const billingToken = await issueHumanToken(org.id, billingUser.id);
    const guestToken = await issueHumanToken(org.id, guestUser.id);

    for (const path of [
      `/orgs/${org.id}/team/v2`,
      `/orgs/${org.id}/enterprise/residency`,
      `/orgs/${org.id}/referrals`,
    ]) {
      const bRes = await app.fetch(
        new Request(`https://placeholder-api.test${path}`, {
          headers: { authorization: `Bearer ${billingToken}` },
        }),
        activeEnv,
        ctx,
      );
      expect(bRes.status).toBe(403);
      const gRes = await app.fetch(
        new Request(`https://placeholder-api.test${path}`, {
          headers: { authorization: `Bearer ${guestToken}` },
        }),
        activeEnv,
        ctx,
      );
      expect(gRes.status).toBe(403);
    }

    const billingRoom = await app.fetch(
      new Request(`https://placeholder-api.test/test/orgs/${org.id}/rooms/${r1.id}/w2`, {
        headers: { authorization: `Bearer ${billingToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(billingRoom.status).toBe(403);

    const guestScoped = await app.fetch(
      new Request(`https://placeholder-api.test/test/orgs/${org.id}/rooms/${r1.id}/w2`, {
        headers: { authorization: `Bearer ${guestToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(guestScoped.status).toBe(200);

    const guestUnscoped = await app.fetch(
      new Request(`https://placeholder-api.test/test/orgs/${org.id}/rooms/${r2.id}/w2`, {
        headers: { authorization: `Bearer ${guestToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(guestUnscoped.status).toBe(403);

    // Control plane room read checks W7 RBAC
    const billingControlPlaneRoom = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${r1.id}`, {
        headers: { authorization: `Bearer ${billingToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(billingControlPlaneRoom.status).toBe(403);

    // 3. Real Entitlements V2 enforcement: Free org already has 2 rooms (r1, r2) -> 3rd succeeds, 4th rejected 402 UPGRADE_REQUIRED
    const thirdRoomRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
          "x-idempotency-key": "w7_quota_room_3",
        },
        body: JSON.stringify({ name: "Third Quota Room", department_id: null }),
      }),
      activeEnv,
      ctx,
    );
    expect(thirdRoomRes.status).toBe(201);

    const fourthRoomRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
          "x-idempotency-key": "w7_quota_room_4",
        },
        body: JSON.stringify({ name: "Over Quota Room", department_id: null }),
      }),
      activeEnv,
      ctx,
    );
    expect(fourthRoomRes.status).toBe(402);
    expect(((await fourthRoomRes.json()) as { code: string }).code).toBe("UPGRADE_REQUIRED");

    // 4. Ownership transfer updates OrganizationDO authority cleanly
    const xferInit = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ to_user_id: targetOwner.id }),
      }),
      activeEnv,
      ctx,
    );
    expect(xferInit.status).toBe(201);
    const { transfer_token } = (await xferInit.json()) as { transfer_token: string };
    const newOwnerToken = await issueHumanToken(org.id, targetOwner.id);
    const xferAccept = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer/accept`, {
        method: "POST",
        headers: { authorization: `Bearer ${newOwnerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ transfer_token }),
      }),
      activeEnv,
      ctx,
    );
    expect(xferAccept.status).toBe(200);

    const newOwnerDo = await organizationStub(org.id).describeActor({
      orgId: org.id,
      actorType: "human",
      actorId: targetOwner.id,
    });
    expect(newOwnerDo.roles).toContain("owner");
    const oldOwnerDo = await organizationStub(org.id).describeActor({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
    });
    expect(oldOwnerDo.roles).toContain("admin");
    expect(oldOwnerDo.roles).not.toContain("owner");

    // 5. SCIM PatchOp op:"remove" active revokes OrganizationDO membership & PAT
    const scimTokRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/scim/tokens`, {
        method: "POST",
        headers: { authorization: `Bearer ${newOwnerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "Hardening SCIM" }),
      }),
      activeEnv,
      ctx,
    );
    expect(scimTokRes.status).toBe(201);
    const { scim_token } = (await scimTokRes.json()) as { scim_token: string };

    const scimPatId = `gtok_${crypto.randomUUID().replaceAll("-", "")}`;
    const scimHash = await sha256Hex("placeholder-scim-pat-value");
    await env.DB.prepare(
      `INSERT INTO gateway_tokens (id, org_id, created_by_user_id, actor_type, actor_id, token_kind, name, token_hash, token_prefix, scopes_json, created_at)
       VALUES (?, ?, ?, 'human', ?, 'bot_pat', 'scim-pat', ?, 'kmr_pat_ph', '["room.read"]', ?)`,
    )
      .bind(scimPatId, org.id, scimMember.id, scimMember.id, scimHash, new Date().toISOString())
      .run();

    const scimRemoveActive = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users/${scimMember.id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${scim_token}`, "content-type": "application/json" },
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
          Operations: [{ op: "remove", path: "active" }],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(scimRemoveActive.status).toBe(200);
    expect(((await scimRemoveActive.json()) as { active: boolean }).active).toBe(false);

    const scimDoCheck = await organizationStub(org.id).describeActor({
      orgId: org.id,
      actorType: "human",
      actorId: scimMember.id,
    });
    expect(scimDoCheck.roles).toEqual([]);
    const scimAuthCheck = await organizationStub(org.id).authorize({
      orgId: org.id,
      actorType: "human",
      actorId: scimMember.id,
      action: "room.read",
      resourceType: "organization",
      resourceId: org.id,
    });
    expect(scimAuthCheck.decision).toBe("DENY");
    const patAfterScim = await env.DB.prepare(`SELECT revoked_at FROM gateway_tokens WHERE id = ?`)
      .bind(scimPatId)
      .first<{ revoked_at: string | null }>();
    expect(patAfterScim?.revoked_at).not.toBeNull();

    // 6. Paused audit export schedule rejects /run (409 SCHEDULE_PAUSED)
    const schedCreate = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/audit-exports`, {
        method: "POST",
        headers: { authorization: `Bearer ${newOwnerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          cadence: "weekly",
          format: "jsonl",
          destination_ref: "r2://kumiro-audit-exports/weekly",
          status: "paused",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(schedCreate.status).toBe(201);
    const { schedule } = (await schedCreate.json()) as { schedule: { id: string } };
    await env.DB.prepare(`UPDATE w7_scheduled_audit_exports SET status = 'paused' WHERE id = ?`)
      .bind(schedule.id)
      .run();
    const pausedRun = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/enterprise/audit-exports/${schedule.id}/run`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${newOwnerToken}` },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(pausedRun.status).toBe(409);

    // 7. Referrals: block same-user cross-org self-referral & reject unverified 'paid' stage
    await env.DB.prepare(
      `INSERT INTO w7_referral_codes (code, owner_org_id, owner_user_id, kind, status, created_at)
       VALUES ('SAMEOWNER-1', ?, ?, 'referral', 'active', ?)`,
    )
      .bind(secondOrgSameOwner.id, targetOwner.id, new Date().toISOString())
      .run();
    const sameUserRef = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/referrals/attribute`, {
        method: "POST",
        headers: { authorization: `Bearer ${newOwnerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ code: "SAMEOWNER-1" }),
      }),
      activeEnv,
      ctx,
    );
    expect(sameUserRef.status).toBe(409);

    // 8. Admin refund notes require valid org invoice & deduplicate x-idempotency-key
    await env.DB.prepare(
      `INSERT INTO w7_billing_invoices (id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity, amount_cents, currency, status, reason, created_at, updated_at)
       VALUES (?, ?, ?, 'pro', 'monthly', 1, 800, 'USD', 'paid', 'activate', ?, ?)`,
    )
      .bind(
        `inv_h_${org.id}`,
        org.id,
        `dinv_h_${org.id}`,
        new Date().toISOString(),
        new Date().toISOString(),
      )
      .run();

    const missingInvNote = await app.fetch(
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}/refund-notes`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": adminJwtToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          invoice_id: "inv_belongs_nowhere",
          dodo_reference: "dodo_ref_1",
          amount_cents: 800,
          reason: "Invalid invoice test",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(missingInvNote.status).toBe(404);

    const idemNote1 = await app.fetch(
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}/refund-notes`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": adminJwtToken,
          "content-type": "application/json",
          "x-idempotency-key": "idem-refund-note-1",
        },
        body: JSON.stringify({
          invoice_id: `inv_h_${org.id}`,
          dodo_reference: "dodo_ref_idem_1",
          amount_cents: 800,
          reason: "Idempotent manual note",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(idemNote1.status).toBe(201);
    const idemNote2 = await app.fetch(
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}/refund-notes`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": adminJwtToken,
          "content-type": "application/json",
          "x-idempotency-key": "idem-refund-note-1",
        },
        body: JSON.stringify({
          invoice_id: `inv_h_${org.id}`,
          dodo_reference: "dodo_ref_idem_1",
          amount_cents: 800,
          reason: "Idempotent manual note",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(idemNote2.status).toBe(200);
    expect(((await idemNote2.json()) as { duplicate: boolean }).duplicate).toBe(true);

    // Silence unused import lint while directly verifying helper returns allow when flag disabled
    expect(
      (
        await enforceW7RoomRbacIfEnabled(
          w7Env({ W7_TEAM_RBAC_V2_ENABLED: "0" }),
          org.id,
          billingUser.id,
          r1.id,
        )
      ).allow,
    ).toBe(true);
  });

  it("deep-audit regression: guest 6-scope parity, room_roles sync, resolveW7RoomScopeFilter, syncW7RoleBindingFromMembership, DO removeHumanMember cleanup, ownership cancel & OAuth link", async () => {
    const app = createW7TestApp();
    app.get("/test/orgs/:orgId/rooms/:roomId/w2/:scope", async (c) => {
      const res = await w2RoomAccess(c, c.req.param("scope"));
      if (res instanceof Response) return res;
      return c.json({ ok: true, role: res.role });
    });

    const { store, org } = await createStudio("W7 Deep Audit RBAC Org");
    const { store: otherStore, org: otherOrg } = await createStudio("W7 Foreign Room Org");
    const roomA = await store.createRoom(org.id, { name: "Room Alpha", departmentId: null });
    const roomB = await store.createRoom(org.id, { name: "Room Beta", departmentId: null });
    const foreignRoom = await otherStore.createRoom(otherOrg.id, {
      name: "Foreign Room",
      departmentId: null,
    });

    const guestUser = await store.createHumanUser({ displayName: "Scoped Guest" });
    const billingUser = await store.createHumanUser({ displayName: "Scoped Billing" });
    const removableMember = await store.createHumanUser({ displayName: "Removable Member" });
    const oauthTargetOwner = await store.createHumanUser({ displayName: "OAuth Future Owner" });

    for (const u of [guestUser, billingUser, removableMember, oauthTargetOwner]) {
      await organizationStub(org.id).upsertHumanMember({
        orgId: org.id,
        actorType: "human",
        actorId: org.createdByUserId,
        targetUserId: u.id,
        role: "member",
      });
    }

    // Seed pre-existing room_roles (guest was approver in roomB, billing was member in roomA)
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
         VALUES (?, ?, 'human', ?, 'approver')`,
      ).bind(org.id, roomB.id, guestUser.id),
      env.DB.prepare(
        `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
         VALUES (?, ?, 'human', ?, 'member')`,
      ).bind(org.id, roomA.id, billingUser.id),
      env.DB.prepare(
        `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
         VALUES (?, ?, 'human', ?, 'member')`,
      ).bind(org.id, roomA.id, removableMember.id),
    ]);

    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const activeEnv = w7Env();

    // Foreign room ID in room_scope rejected with 400
    const badForeignScope = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/roles/${guestUser.id}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ role: "guest", room_scope: [foreignRoom.id] }),
      }),
      activeEnv,
      ctx,
    );
    expect(badForeignScope.status).toBe(400);

    // Assign guest with room_scope: [roomA.id] -> upserts roomA as member, deletes roomB!
    const putGuest = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/roles/${guestUser.id}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ role: "guest", room_scope: [roomA.id] }),
      }),
      activeEnv,
      ctx,
    );
    expect(putGuest.status).toBe(200);

    const guestRoomRoles = await env.DB.prepare(
      `SELECT room_id, role FROM room_roles WHERE org_id = ? AND actor_type = 'human' AND actor_id = ?`,
    )
      .bind(org.id, guestUser.id)
      .all<{ room_id: string; role: string }>();
    expect(guestRoomRoles.results).toEqual([{ room_id: roomA.id, role: "member" }]);

    // Assign billing -> deletes all room_roles for billingUser!
    const putBilling = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/roles/${billingUser.id}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ role: "billing" }),
      }),
      activeEnv,
      ctx,
    );
    expect(putBilling.status).toBe(200);

    const billingRoomRoles = await env.DB.prepare(
      `SELECT room_id FROM room_roles WHERE org_id = ? AND actor_type = 'human' AND actor_id = ?`,
    )
      .bind(org.id, billingUser.id)
      .all<{ room_id: string }>();
    expect(billingRoomRoles.results).toEqual([]);

    // Exact 6 guest room-scoped actions/scopes aligned across authorizeW7Action & enforceW7RoomRbacIfEnabled
    const expectedGuestScopes = [
      "room.read",
      "room.message.send",
      "task.read",
      "task.create",
      "artifact.read",
      "artifact.comment",
    ] as const;
    for (const sc of expectedGuestScopes) {
      const decInScope = await authorizeW7Action(activeEnv, org.id, guestUser.id, sc, {
        roomId: roomA.id,
      });
      expect(decInScope.allowed, `authorizeW7Action should allow ${sc} in roomA`).toBe(true);

      const enfInScope = await enforceW7RoomRbacIfEnabled(
        activeEnv,
        org.id,
        guestUser.id,
        roomA.id,
        sc,
      );
      expect(enfInScope.allow, `enforceW7RoomRbacIfEnabled should allow ${sc} in roomA`).toBe(true);

      const decOutScope = await authorizeW7Action(activeEnv, org.id, guestUser.id, sc, {
        roomId: roomB.id,
      });
      expect(decOutScope.allowed).toBe(false);
    }

    for (const forbiddenScope of ["artifact.approve", "task.assign", "room.admin"]) {
      expect(
        (
          await authorizeW7Action(activeEnv, org.id, guestUser.id, forbiddenScope, {
            roomId: roomA.id,
          })
        ).allowed,
      ).toBe(false);
      expect(
        (
          await enforceW7RoomRbacIfEnabled(
            activeEnv,
            org.id,
            guestUser.id,
            roomA.id,
            forbiddenScope,
          )
        ).allow,
      ).toBe(false);
    }

    // Guest can immediately access roomA through w2RoomAccess without manual room_roles seeding
    const guestToken = await issueHumanToken(org.id, guestUser.id);
    const guestW2Access = await app.fetch(
      new Request(
        `https://placeholder-api.test/test/orgs/${org.id}/rooms/${roomA.id}/w2/task.read`,
        { headers: { authorization: `Bearer ${guestToken}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(guestW2Access.status).toBe(200);

    // resolveW7RoomScopeFilter contract checks
    expect(
      await resolveW7RoomScopeFilter(
        w7Env({ W7_TEAM_RBAC_V2_ENABLED: "0" }),
        org.id,
        billingUser.id,
      ),
    ).toEqual({ restricted: false });
    expect(await resolveW7RoomScopeFilter(activeEnv, org.id, org.createdByUserId)).toEqual({
      restricted: false,
    });
    expect(await resolveW7RoomScopeFilter(activeEnv, org.id, removableMember.id)).toEqual({
      restricted: false,
    });
    const billingScopeFilter = await resolveW7RoomScopeFilter(activeEnv, org.id, billingUser.id);
    expect(billingScopeFilter).toEqual({
      restricted: true,
      denyAll: true,
      allowedRoomIds: new Set(),
      role: "billing",
    });
    const guestScopeFilter = await resolveW7RoomScopeFilter(activeEnv, org.id, guestUser.id);
    expect(guestScopeFilter).toEqual({
      restricted: true,
      denyAll: false,
      allowedRoomIds: new Set([roomA.id]),
      role: "guest",
    });

    // syncW7RoleBindingFromMembership preserves billing/guest when membership is viewer, and updates on conflict
    const syncAt = new Date().toISOString();
    await syncW7RoleBindingFromMembership(
      env.DB,
      org.id,
      billingUser.id,
      "viewer",
      org.createdByUserId,
      syncAt,
    );
    expect((await resolveW7HumanRole(activeEnv, org.id, billingUser.id)).role).toBe("billing");

    await syncW7RoleBindingFromMembership(
      env.DB,
      org.id,
      billingUser.id,
      "admin",
      org.createdByUserId,
      syncAt,
    );
    await env.DB.prepare(
      `UPDATE organization_human_memberships SET role = 'admin' WHERE org_id = ? AND user_id = ?`,
    )
      .bind(org.id, billingUser.id)
      .run();
    expect((await resolveW7HumanRole(activeEnv, org.id, billingUser.id)).role).toBe("admin");

    // Put removableMember into a role binding, a group, and a pending ownership transfer, then remove via OrganizationDO
    await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/team/v2/roles/${removableMember.id}`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ role: "member" }),
        },
      ),
      activeEnv,
      ctx,
    );
    const grpCreate = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/groups`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "Cleanup Squad" }),
      }),
      activeEnv,
      ctx,
    );
    const cleanupGroupId = ((await grpCreate.json()) as { group: { id: string } }).group.id;
    await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/team/v2/groups/${cleanupGroupId}/members`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ user_id: removableMember.id }),
        },
      ),
      activeEnv,
      ctx,
    );
    const pendingXferRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ to_user_id: removableMember.id }),
      }),
      activeEnv,
      ctx,
    );
    expect(pendingXferRes.status).toBe(201);
    const { transfer_id: removedTargetXferId } = (await pendingXferRes.json()) as {
      transfer_id: string;
    };

    const doRemove = await organizationStub(org.id).removeHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      targetUserId: removableMember.id,
    });
    expect(doRemove.decision).toBe("ALLOW");

    const [bindingAfterRemove, groupAfterRemove, xferAfterRemove, roomRoleAfterRemove] =
      await Promise.all([
        env.DB.prepare(`SELECT status FROM w7_org_role_bindings WHERE org_id = ? AND user_id = ?`)
          .bind(org.id, removableMember.id)
          .first<{ status: string }>(),
        env.DB.prepare(
          `SELECT COUNT(*) AS n FROM w7_org_group_members WHERE org_id = ? AND user_id = ?`,
        )
          .bind(org.id, removableMember.id)
          .first<{ n: number }>(),
        env.DB.prepare(`SELECT status FROM w7_ownership_transfers WHERE id = ?`)
          .bind(removedTargetXferId)
          .first<{ status: string }>(),
        env.DB.prepare(
          `SELECT COUNT(*) AS n FROM room_roles WHERE org_id = ? AND actor_type = 'human' AND actor_id = ?`,
        )
          .bind(org.id, removableMember.id)
          .first<{ n: number }>(),
      ]);
    expect(bindingAfterRemove?.status).toBe("revoked");
    expect(groupAfterRemove?.n).toBe(0);
    expect(xferAfterRemove?.status).toBe("cancelled");
    expect(roomRoleAfterRemove?.n).toBe(0);

    // 2-step ownership transfer cancel endpoint
    const cancelTargetToken = await issueHumanToken(org.id, oauthTargetOwner.id);
    const initCancelable = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ to_user_id: oauthTargetOwner.id }),
      }),
      activeEnv,
      ctx,
    );
    expect(initCancelable.status).toBe(201);
    const cancelableData = (await initCancelable.json()) as {
      transfer_id: string;
      transfer_token: string;
    };

    // Target member (non-owner) cannot cancel
    const forbiddenCancel = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer/${cancelableData.transfer_id}/cancel`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${cancelTargetToken}` },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(forbiddenCancel.status).toBe(403);

    // Owner cancels pending transfer
    const okCancel = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer/${cancelableData.transfer_id}/cancel`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(okCancel.status).toBe(200);
    expect(((await okCancel.json()) as { status: string }).status).toBe("cancelled");

    // Re-cancelling or accepting cancelled transfer returns 409
    const dupCancel = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer/${cancelableData.transfer_id}/cancel`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(dupCancel.status).toBe(409);

    const acceptCancelled = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer/accept`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${cancelTargetToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ transfer_token: cancelableData.transfer_token }),
      }),
      activeEnv,
      ctx,
    );
    expect(acceptCancelled.status).toBe(409);

    // Suspended target cannot accept ownership transfer (401 SESSION_INVALID at session layer), and wrong user gets 403
    const initSuspendedTest = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ to_user_id: oauthTargetOwner.id }),
      }),
      activeEnv,
      ctx,
    );
    const suspendedXfer = (await initSuspendedTest.json()) as { transfer_token: string };
    const preSuspendTargetToken = await issueHumanToken(org.id, oauthTargetOwner.id);
    await env.DB.prepare(
      `UPDATE organization_human_memberships SET status = 'suspended' WHERE org_id = ? AND user_id = ?`,
    )
      .bind(org.id, oauthTargetOwner.id)
      .run();
    const acceptWhileSuspended = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer/accept`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${preSuspendTargetToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ transfer_token: suspendedXfer.transfer_token }),
      }),
      activeEnv,
      ctx,
    );
    expect(acceptWhileSuspended.status).toBe(401);

    const acceptByWrongUser = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer/accept`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ transfer_token: suspendedXfer.transfer_token }),
      }),
      activeEnv,
      ctx,
    );
    expect(acceptByWrongUser.status).toBe(403);

    // Restore oauthTargetOwner to active, attach OAuth identity, complete ownership transfer -> verify OAuth link auto-created!
    await env.DB.prepare(
      `UPDATE organization_human_memberships SET status = 'active' WHERE org_id = ? AND user_id = ?`,
    )
      .bind(org.id, oauthTargetOwner.id)
      .run();
    const oauthIdentityId = `oauth_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(
      `INSERT INTO oauth_identities (id, provider, provider_subject, user_id, email, profile_name, created_at, last_login_at)
       VALUES (?, 'google', ?, ?, 'future-owner@kumiro.example', 'OAuth Future Owner', ?, ?)`,
    )
      .bind(oauthIdentityId, `sub_${oauthIdentityId}`, oauthTargetOwner.id, syncAt, syncAt)
      .run();

    const activeTargetToken = await issueHumanToken(org.id, oauthTargetOwner.id);
    const acceptOAuthOwner = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer/accept`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${activeTargetToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ transfer_token: suspendedXfer.transfer_token }),
      }),
      activeEnv,
      ctx,
    );
    expect(acceptOAuthOwner.status).toBe(200);

    const oauthSessionAfterTransfer = await organizationStub(org.id).issueOAuthHumanSession({
      orgId: org.id,
      userId: oauthTargetOwner.id,
      oauthIdentityId,
      ttlSeconds: 3600,
    });
    expect(oauthSessionAfterTransfer.decision).toBe("ALLOW");
    expect(oauthSessionAfterTransfer.token).toMatch(/^hum_/);
  });

  it("deep-audit regression: SCIM v2 profile persistence, uniqueness 409, RFC 7644 filter + pagination, secondary owner reactivation & removed-user 404", async () => {
    const app = createW7TestApp();
    const { store, org } = await createStudio("W7 SCIM Deep Audit Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const activeEnv = w7Env();
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO billing_subscriptions (
         dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
         status, plan_tier, seats, seat_quantity, billing_interval, created_at, updated_at
       ) VALUES (?, ?, ?, 'team_monthly', 'active', 'active', 'active', 'team', 5, 5, 'monthly', ?, ?)`,
    )
      .bind(`sub_scim_${org.id}`, org.createdByUserId, org.id, nowIso, nowIso)
      .run();

    // Create SCIM bearer token
    const createScimRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/scim/tokens`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "SCIM Deep Audit Sync" }),
      }),
      activeEnv,
      ctx,
    );
    expect(createScimRes.status).toBe(201);
    const { scim_token: scimBearer } = (await createScimRes.json()) as { scim_token: string };

    // Provision SCIM user 1 with userName + externalId
    const u1Res = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users`, {
        method: "POST",
        headers: { authorization: `Bearer ${scimBearer}`, "content-type": "application/json" },
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
          userName: "Alice.Okta@kumiro.example",
          externalId: "okta-ext-alice-001",
          displayName: "Alice Okta",
          active: true,
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(u1Res.status).toBe(201);
    const u1 = (await u1Res.json()) as { id: string; userName: string; externalId: string };
    expect(u1.userName).toBe("Alice.Okta@kumiro.example");
    expect(u1.externalId).toBe("okta-ext-alice-001");

    // GET /Users/:id hydrates persisted userName and externalId (NOT displayName / userId)
    const getU1 = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users/${u1.id}`, {
        headers: { authorization: `Bearer ${scimBearer}` },
      }),
      activeEnv,
      ctx,
    );
    expect(getU1.status).toBe(200);
    const getU1Body = (await getU1.json()) as { userName: string; externalId: string };
    expect(getU1Body.userName).toBe("Alice.Okta@kumiro.example");
    expect(getU1Body.externalId).toBe("okta-ext-alice-001");

    // Duplicate userName (case-insensitive) on POST returns 409 with scimType: "uniqueness"
    const dupPost = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users`, {
        method: "POST",
        headers: { authorization: `Bearer ${scimBearer}`, "content-type": "application/json" },
        body: JSON.stringify({
          userName: "alice.okta@KUMIRO.EXAMPLE",
          displayName: "Duplicate Alice",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(dupPost.status).toBe(409);
    expect(((await dupPost.json()) as { scimType: string }).scimType).toBe("uniqueness");

    // Provision SCIM user 2 & user 3
    const u2Res = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users`, {
        method: "POST",
        headers: { authorization: `Bearer ${scimBearer}`, "content-type": "application/json" },
        body: JSON.stringify({
          userName: "bob.okta@kumiro.example",
          externalId: "okta-ext-bob-002",
          displayName: "Bob Okta",
          active: true,
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(u2Res.status).toBe(201);
    const u2 = (await u2Res.json()) as { id: string };

    const u3Res = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users`, {
        method: "POST",
        headers: { authorization: `Bearer ${scimBearer}`, "content-type": "application/json" },
        body: JSON.stringify({
          userName: "carol.okta@kumiro.example",
          externalId: "okta-ext-carol-003",
          displayName: "Carol Okta",
          active: false,
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(u3Res.status).toBe(201);

    // Duplicate userName on PATCH / PUT returns 409 uniqueness
    const dupPatch = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users/${u2.id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${scimBearer}`, "content-type": "application/json" },
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
          Operations: [{ op: "replace", path: "userName", value: "ALICE.OKTA@kumiro.example" }],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(dupPatch.status).toBe(409);
    expect(((await dupPatch.json()) as { scimType: string }).scimType).toBe("uniqueness");

    // RFC 7644 filter: userName eq (case-insensitive) & externalId eq (exact) & unmatched -> 0 & invalidFilter -> 400
    const filterByUserName = await app.fetch(
      new Request(
        `https://placeholder-api.test/v1/scim/v2/Users?filter=${encodeURIComponent('userName eq "alice.okta@kumiro.example"')}`,
        { headers: { authorization: `Bearer ${scimBearer}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(filterByUserName.status).toBe(200);
    const filterNameBody = (await filterByUserName.json()) as {
      totalResults: number;
      Resources: Array<{ id: string; externalId: string }>;
    };
    expect(filterNameBody.totalResults).toBe(1);
    expect(filterNameBody.Resources[0]?.id).toBe(u1.id);
    expect(filterNameBody.Resources[0]?.externalId).toBe("okta-ext-alice-001");

    const filterByExt = await app.fetch(
      new Request(
        `https://placeholder-api.test/v1/scim/v2/Users?filter=${encodeURIComponent('externalId eq "okta-ext-bob-002"')}`,
        { headers: { authorization: `Bearer ${scimBearer}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(filterByExt.status).toBe(200);
    const filterExtBody = (await filterByExt.json()) as {
      totalResults: number;
      Resources: Array<{ id: string }>;
    };
    expect(filterExtBody.totalResults).toBe(1);
    expect(filterExtBody.Resources[0]?.id).toBe(u2.id);

    const filterNoMatch = await app.fetch(
      new Request(
        `https://placeholder-api.test/v1/scim/v2/Users?filter=${encodeURIComponent('userName eq "nobody@kumiro.example"')}`,
        { headers: { authorization: `Bearer ${scimBearer}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(filterNoMatch.status).toBe(200);
    expect(await filterNoMatch.json()).toMatchObject({
      totalResults: 0,
      itemsPerPage: 0,
      Resources: [],
    });

    const badFilter = await app.fetch(
      new Request(
        `https://placeholder-api.test/v1/scim/v2/Users?filter=${encodeURIComponent('displayName co "Alice"')}`,
        { headers: { authorization: `Bearer ${scimBearer}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(badFilter.status).toBe(400);
    expect(((await badFilter.json()) as { scimType: string }).scimType).toBe("invalidFilter");

    // Pagination: startIndex=2 & count=1
    const pagedRes = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users?startIndex=2&count=1`, {
        headers: { authorization: `Bearer ${scimBearer}` },
      }),
      activeEnv,
      ctx,
    );
    expect(pagedRes.status).toBe(200);
    const pagedBody = (await pagedRes.json()) as {
      totalResults: number;
      startIndex: number;
      itemsPerPage: number;
      Resources: Array<{ id: string }>;
    };
    expect(pagedBody.totalResults).toBeGreaterThanOrEqual(3);
    expect(pagedBody.startIndex).toBe(2);
    expect(pagedBody.itemsPerPage).toBe(1);
    expect(pagedBody.Resources).toHaveLength(1);

    // Secondary owner suspended & reactivated via SCIM preserves 'owner' role!
    const secondaryOwner = await store.createHumanUser({ displayName: "Secondary Owner" });
    const assignSecOwner = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/team/v2/roles/${secondaryOwner.id}`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ role: "owner" }),
        },
      ),
      activeEnv,
      ctx,
    );
    expect(assignSecOwner.status).toBe(200);

    const suspendSecOwner = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users/${secondaryOwner.id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${scimBearer}`, "content-type": "application/json" },
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
          Operations: [{ op: "replace", path: "active", value: false }],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(suspendSecOwner.status).toBe(200);

    const reactivateSecOwner = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users/${secondaryOwner.id}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${scimBearer}`, "content-type": "application/json" },
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
          userName: "sec-owner@kumiro.example",
          externalId: "okta-sec-owner",
          displayName: "Secondary Owner",
          active: true,
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(reactivateSecOwner.status).toBe(200);

    const secOwnerDoAfter = await organizationStub(org.id).describeActor({
      orgId: org.id,
      actorType: "human",
      actorId: secondaryOwner.id,
    });
    expect(secOwnerDoAfter.roles).toContain("owner");
    expect((await resolveW7HumanRole(activeEnv, org.id, secondaryOwner.id)).role).toBe("owner");

    // DELETE SCIM user -> removed user returns 404 on GET, PATCH, PUT, DELETE, and excluded from GET /Users
    const delU2 = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users/${u2.id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${scimBearer}` },
      }),
      activeEnv,
      ctx,
    );
    expect(delU2.status).toBe(200);

    for (const [method, body] of [
      ["GET", undefined],
      ["PATCH", JSON.stringify({ active: true })],
      ["PUT", JSON.stringify({ userName: "bob.okta@kumiro.example", active: true })],
      ["DELETE", undefined],
    ] as const) {
      const removedAttempt = await app.fetch(
        new Request(`https://placeholder-api.test/v1/scim/v2/Users/${u2.id}`, {
          method,
          headers: {
            authorization: `Bearer ${scimBearer}`,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          body,
        }),
        activeEnv,
        ctx,
      );
      expect(removedAttempt.status, `Expected 404 for ${method} on removed SCIM user`).toBe(404);
    }

    const listAfterDel = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users`, {
        headers: { authorization: `Bearer ${scimBearer}` },
      }),
      activeEnv,
      ctx,
    );
    const listAfterDelBody = (await listAfterDel.json()) as {
      Resources: Array<{ id: string }>;
    };
    expect(listAfterDelBody.Resources.some((r) => r.id === u2.id)).toBe(false);

    // Deleted user's userName can now be re-provisioned cleanly
    const recreateBob = await app.fetch(
      new Request(`https://placeholder-api.test/v1/scim/v2/Users`, {
        method: "POST",
        headers: { authorization: `Bearer ${scimBearer}`, "content-type": "application/json" },
        body: JSON.stringify({
          userName: "bob.okta@kumiro.example",
          externalId: "okta-ext-bob-reborn",
          displayName: "Bob Reborn",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(recreateBob.status).toBe(201);
  });

  it("deep-audit regression: Enterprise SSO metadata SSRF, fail-closed encryption, secret redaction, admin-only /sso/verify & cryptographic JWT verification", async () => {
    const app = createW7TestApp();
    const { store, org } = await createStudio("W7 SSO Deep Audit Org");
    const memberUser = await store.createHumanUser({ displayName: "Regular Member" });
    await organizationStub(org.id).upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      targetUserId: memberUser.id,
      role: "member",
    });

    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const memberToken = await issueHumanToken(org.id, memberUser.id);
    const noEncEnv = w7Env({ WEBHOOK_ENCRYPTION_KEY: undefined });
    const encEnv = w7Env({
      WEBHOOK_ENCRYPTION_KEY: "placeholder_w7_sso_encryption_key_0123456789",
    });

    // 1. Enabled SSO requires non-empty domain_allowlist
    const emptyDomainsRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: "oidc",
          issuer: "https://idp.kumiro.example/oidc",
          domain_allowlist: [],
          enabled: true,
        }),
      }),
      encEnv,
      ctx,
    );
    expect(emptyDomainsRes.status).toBe(400);

    // 2. Reject SSRF URLs in metadata (jwks_uri, sso_url, arbitrary https:// private IP)
    for (const badMeta of [
      { jwks_uri: "https://127.0.0.1/.well-known/jwks.json" },
      { sso_url: "http://idp.kumiro.example/insecure" },
      { custom_endpoint: "https://169.254.169.254/latest/meta-data" },
    ]) {
      const ssrfMetaRes = await app.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso`, {
          method: "PUT",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            protocol: "oidc",
            issuer: "https://idp.kumiro.example/oidc",
            domain_allowlist: ["kumiro.example"],
            metadata: badMeta,
            enabled: true,
          }),
        }),
        encEnv,
        ctx,
      );
      expect(ssrfMetaRes.status).toBe(400);
    }

    // 3. Fail-closed 503 WEBHOOK_ENCRYPTION_KEY_MISSING when storing secret metadata without WEBHOOK_ENCRYPTION_KEY
    const missingKeyRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: "oidc",
          issuer: "https://idp.kumiro.example/oidc",
          domain_allowlist: ["kumiro.example"],
          metadata: {
            client_id: "placeholder_oidc_client",
            client_secret: "placeholder_super_sensitive_oidc_secret",
          },
          enabled: true,
        }),
      }),
      noEncEnv,
      ctx,
    );
    expect(missingKeyRes.status).toBe(503);
    expect(((await missingKeyRes.json()) as { error: { code: string } }).error.code).toBe(
      "WEBHOOK_ENCRYPTION_KEY_MISSING",
    );

    const rowAfterFailClosed = await env.DB.prepare(
      `SELECT metadata_json FROM w7_sso_configs WHERE org_id = ?`,
    )
      .bind(org.id)
      .first<{ metadata_json: string }>();
    expect(rowAfterFailClosed).toBeNull();

    // 4. With WEBHOOK_ENCRYPTION_KEY set: encrypts secret in D1 (enc:v1:...) and redacts over HTTP
    const hsSecretLiteral = "placeholder_hs256_oidc_signing_secret_material";
    const putEncryptedRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: "oidc",
          issuer: "https://idp.kumiro.example/oidc",
          domain_allowlist: ["kumiro.example"],
          metadata: {
            client_id: "placeholder_oidc_client",
            client_secret: hsSecretLiteral,
            jwks_uri: "https://idp.kumiro.example/.well-known/jwks.json",
          },
          enabled: true,
        }),
      }),
      encEnv,
      ctx,
    );
    expect(putEncryptedRes.status).toBe(200);
    const putSsoJson = (await putEncryptedRes.json()) as {
      sso: { has_secrets: boolean; metadata: Record<string, unknown> };
    };
    expect(putSsoJson.sso.has_secrets).toBe(true);
    expect(putSsoJson.sso.metadata.client_secret).toBe("[REDACTED]");

    const storedSsoRow = await env.DB.prepare(
      `SELECT metadata_json FROM w7_sso_configs WHERE org_id = ?`,
    )
      .bind(org.id)
      .first<{ metadata_json: string }>();
    expect(storedSsoRow?.metadata_json).not.toContain(hsSecretLiteral);
    expect(storedSsoRow?.metadata_json).toContain("enc:v1:");

    const getRedactedRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      encEnv,
      ctx,
    );
    expect(getRedactedRes.status).toBe(200);
    const getRedactedText = await getRedactedRes.text();
    expect(getRedactedText).not.toContain(hsSecretLiteral);
    expect(getRedactedText).not.toContain("enc:v1:");
    const getRedactedJson = JSON.parse(getRedactedText) as {
      sso: { has_secrets: boolean; metadata: { client_secret: string } };
    };
    expect(getRedactedJson.sso.has_secrets).toBe(true);
    expect(getRedactedJson.sso.metadata.client_secret).toBe("[REDACTED]");

    // 5. Member role rejected from POST /enterprise/sso/verify with 403
    const memberVerifyRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso/verify`, {
        method: "POST",
        headers: { authorization: `Bearer ${memberToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          issuer: "https://idp.kumiro.example/oidc",
          email: "member@kumiro.example",
        }),
      }),
      encEnv,
      ctx,
    );
    expect(memberVerifyRes.status).toBe(403);

    // 6. Admin dry-run without id_token records w7.sso.config_test (role.change), NOT auth.login
    const dryRunRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso/verify`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          issuer: "https://idp.kumiro.example/oidc",
          email: "dryrun@kumiro.example",
        }),
      }),
      encEnv,
      ctx,
    );
    expect(dryRunRes.status).toBe(200);
    const dryRunBody = (await dryRunRes.json()) as {
      dry_run: boolean;
      verified_cryptographically: boolean;
    };
    expect(dryRunBody.dry_run).toBe(true);
    expect(dryRunBody.verified_cryptographically).toBe(false);

    const dryRunAudit = await env.DB.prepare(
      `SELECT category, action FROM org_immutable_audit_logs WHERE org_id = ? AND action = 'w7.sso.config_test' LIMIT 1`,
    )
      .bind(org.id)
      .first<{ category: string; action: string }>();
    expect(dryRunAudit).toEqual({ category: "role.change", action: "w7.sso.config_test" });

    // 7. Cryptographic HS256 id_token verification (valid, tampered signature, expired)
    const signHs256Assertion = async (claims: Record<string, unknown>, secretText: string) => {
      const enc = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));
      const msg = `${enc({ alg: "HS256", typ: "JWT" })}.${enc(claims)}`;
      const k = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(secretText),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg));
      return `${msg}.${b64url(new Uint8Array(sig))}`;
    };

    const nowSec = Math.floor(Date.now() / 1000);
    const validHsAssertion = await signHs256Assertion(
      {
        iss: "https://idp.kumiro.example/oidc",
        sub: "oidc-user-42",
        email: "verified@kumiro.example",
        exp: nowSec + 300,
      },
      hsSecretLiteral,
    );
    const validVerifyRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso/verify`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ id_token: validHsAssertion }),
      }),
      encEnv,
      ctx,
    );
    expect(validVerifyRes.status).toBe(200);
    const validVerifyJson = (await validVerifyRes.json()) as {
      verified: boolean;
      dry_run: boolean;
      verified_cryptographically: boolean;
      subject: string;
    };
    expect(validVerifyJson).toMatchObject({
      verified: true,
      dry_run: false,
      verified_cryptographically: true,
      subject: "oidc-user-42",
    });

    const badSigAssertion = await signHs256Assertion(
      {
        iss: "https://idp.kumiro.example/oidc",
        sub: "oidc-user-42",
        email: "verified@kumiro.example",
        exp: nowSec + 300,
      },
      "placeholder_wrong_hs256_secret_material",
    );
    const badSigRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso/verify`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ id_token: badSigAssertion }),
      }),
      encEnv,
      ctx,
    );
    expect(badSigRes.status).toBe(403);
    expect(((await badSigRes.json()) as { error: { code: string } }).error.code).toBe(
      "SSO_SIGNATURE_INVALID",
    );

    const expiredAssertion = await signHs256Assertion(
      {
        iss: "https://idp.kumiro.example/oidc",
        sub: "oidc-user-42",
        email: "verified@kumiro.example",
        exp: nowSec - 10,
      },
      hsSecretLiteral,
    );
    const expiredRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/sso/verify`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ id_token: expiredAssertion }),
      }),
      encEnv,
      ctx,
    );
    expect(expiredRes.status).toBe(403);
    expect(((await expiredRes.json()) as { error: { code: string } }).error.code).toBe(
      "SSO_TOKEN_EXPIRED",
    );
  });

  it("deep-audit regression: Admin Ops refund bounds + live D1 usage merge, incremental R2/webhook audit exports + PATCH/DELETE + cron runner, strict funnel day_bucket + oracle elimination, and referral stage monotonicity", async () => {
    const app = createW7TestApp();
    const { store, org } = await createStudio("W7 Commercial & Growth Audit Org");
    const { store: refStore, org: referrerOrg } = await createStudio("W7 Referrer Audit Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const referrerToken = await issueHumanToken(referrerOrg.id, referrerOrg.createdByUserId);
    const activeEnv = w7Env({
      WEBHOOK_ENCRYPTION_KEY: "placeholder_w7_hmac_and_enc_key_0123456789",
    });

    await env.DB.prepare(`INSERT OR IGNORE INTO platform_admins (email, created_at) VALUES (?, ?)`)
      .bind(ADMIN_EMAIL, new Date().toISOString())
      .run();

    // 1. Admin Ops: refund bounds & canonical invoice_id + live D1 usage aggregates when w7_usage_meters is empty
    const room1 = await store.createRoom(org.id, { name: "Metered Room", departmentId: null });
    const nowIso = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO tasks (id, org_id, room_id, title, objective, state, creator_type, creator_id, handoff_count, human_review_required, version, created_at, updated_at)
         VALUES (?, ?, ?, 'Done Task', 'Completed', 'COMPLETED', 'human', ?, 0, 0, 1, ?, ?)`,
      ).bind(
        `task_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        room1.id,
        org.createdByUserId,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO w3_rich_artifacts (id, org_id, room_id, kind, title, content_json, byte_size, review_status, current_version, created_by_type, created_by_id, created_at, updated_at)
         VALUES (?, ?, ?, 'doc', 'Spec Doc', '{"blocks":[]}', 4096, 'draft', 1, 'human', ?, ?, ?)`,
      ).bind(
        `rart_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        room1.id,
        org.createdByUserId,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO w7_billing_invoices (id, org_id, dodo_invoice_id, plan_code, billing_interval, seat_quantity, amount_cents, refunded_cents, currency, status, reason, created_at, updated_at)
         VALUES (?, ?, ?, 'team', 'monthly', 3, 5000, 1000, 'USD', 'paid', 'subscription', ?, ?)`,
      ).bind(`inv_canon_${org.id}`, org.id, `dodo_alias_${org.id}`, nowIso, nowIso),
    ]);

    const adminSummary = await app.fetch(
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}`, {
        headers: { "cf-access-jwt-assertion": adminJwtToken },
      }),
      activeEnv,
      ctx,
    );
    expect(adminSummary.status).toBe(200);
    const summaryJson = (await adminSummary.json()) as {
      usage_meters: Array<{ tasks_completed: number; storage_bytes: number }>;
      live_usage: { tasks_completed: number; storage_bytes: number };
    };
    expect(summaryJson.live_usage.tasks_completed).toBe(1);
    expect(summaryJson.live_usage.storage_bytes).toBe(4096);
    expect(summaryJson.usage_meters[0]?.tasks_completed).toBe(1);
    expect(summaryJson.usage_meters[0]?.storage_bytes).toBe(4096);

    // Refund note bounds: 0 rejected, > remaining (5000 - 1000 = 4000) rejected, non-USD rejected
    for (const [badBody, expectedCode] of [
      [
        {
          invoice_id: `inv_canon_${org.id}`,
          dodo_reference: "ref_zero",
          amount_cents: 0,
          reason: "Zero refund invalid",
        },
        "INVALID_REFUND_AMOUNT",
      ],
      [
        {
          invoice_id: `inv_canon_${org.id}`,
          dodo_reference: "ref_over",
          amount_cents: 4001,
          reason: "Exceeds remaining balance",
        },
        "INVALID_REFUND_AMOUNT",
      ],
      [
        {
          invoice_id: `inv_canon_${org.id}`,
          dodo_reference: "ref_eur",
          amount_cents: 1000,
          currency: "EUR",
          reason: "Non-USD invalid",
        },
        "INVALID_INPUT",
      ],
    ] as const) {
      const badRefund = await app.fetch(
        new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}/refund-notes`, {
          method: "POST",
          headers: {
            "cf-access-jwt-assertion": adminJwtToken,
            "content-type": "application/json",
          },
          body: JSON.stringify(badBody),
        }),
        activeEnv,
        ctx,
      );
      expect(badRefund.status).toBe(400);
      expect(((await badRefund.json()) as { error: { code: string } }).error.code).toBe(
        expectedCode,
      );
    }

    // Passing dodo_invoice_id stores canonical invoiceMatch.id (`inv_canon_${org.id}`)
    const okCanonRefund = await app.fetch(
      new Request(`https://placeholder-api.test/admin/w7/orgs/${org.id}/refund-notes`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": adminJwtToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          invoice_id: `dodo_alias_${org.id}`,
          dodo_reference: "ref_canonical_ok",
          amount_cents: 4000,
          reason: "Full remaining balance via dodo alias",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(okCanonRefund.status).toBe(201);
    const canonNote = (await okCanonRefund.json()) as {
      refund_note: { invoice_id: string; amount_cents: number };
    };
    expect(canonNote.refund_note.invoice_id).toBe(`inv_canon_${org.id}`);

    // 2. Scheduled Audit Exports: destination validation, residency R2 write, incremental cursor, PATCH/DELETE, cron runner
    await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/residency`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ region: "eu" }),
      }),
      activeEnv,
      ctx,
    );

    for (const badDest of [
      "r2://kumiro/../escape",
      "http://siem.kumiro.example/plain",
      "https://10.0.0.12/internal-hook",
      "file:///etc/passwd",
    ]) {
      const badExp = await app.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/audit-exports`, {
          method: "POST",
          headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            cadence: "daily",
            format: "jsonl",
            destination_ref: badDest,
          }),
        }),
        activeEnv,
        ctx,
      );
      expect(badExp.status).toBe(400);
      expect(((await badExp.json()) as { error: { code: string } }).error.code).toBe(
        "INVALID_DESTINATION",
      );
    }

    const createExp = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/audit-exports`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          cadence: "daily",
          format: "jsonl",
          destination_ref: "r2://siem-bucket/daily",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(createExp.status).toBe(201);
    const expId = ((await createExp.json()) as { schedule: { id: string } }).schedule.id;

    // First due scheduled run via runDueW7ScheduledAuditExports
    expect(
      await runDueW7ScheduledAuditExports(w7Env({ W7_ENTERPRISE_ENABLED: "0" }), Date.now()),
    ).toBe(0);

    const t0 = Date.now();
    const ranFirst = await runDueW7ScheduledAuditExports(activeEnv, t0);
    expect(ranFirst).toBeGreaterThanOrEqual(1);

    // Not due yet 1 hour later
    const ranTooSoon = await runDueW7ScheduledAuditExports(activeEnv, t0 + 3600_000);
    expect(ranTooSoon).toBe(0);

    // Write 1 new audit event (residency update to apac) and run manually -> incremental cursor exports ONLY new events into R2 under apac prefix!
    await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/residency`, {
        method: "PUT",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ region: "apac" }),
      }),
      activeEnv,
      ctx,
    );

    const incRun = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/enterprise/audit-exports/${expId}/run`,
        { method: "POST", headers: { authorization: `Bearer ${ownerToken}` } },
      ),
      activeEnv,
      ctx,
    );
    expect(incRun.status).toBe(200);
    const incRunJson = (await incRun.json()) as {
      row_count: number;
      r2_key: string;
      content: string;
    };
    expect(incRunJson.r2_key).toMatch(new RegExp(`^org-${org.id}/apac/audit-exports/`));
    // Contains the new residency update + previous export's audit record, NOT the earlier manual_refund_note
    expect(incRunJson.content).toContain("w7.residency.update");
    expect(incRunJson.content).not.toContain("w7.admin.manual_refund_note");
    const r2Obj = await env.ARTIFACTS.get(incRunJson.r2_key);
    expect(r2Obj).not.toBeNull();
    expect(await r2Obj?.text()).toBe(incRunJson.content);

    // PATCH & DELETE audit export schedule
    const badPatchExp = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/audit-exports/${expId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ destination_ref: "r2://bad/../path" }),
      }),
      activeEnv,
      ctx,
    );
    expect(badPatchExp.status).toBe(400);

    const okPatchExp = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/audit-exports/${expId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ status: "paused", cadence: "monthly" }),
      }),
      activeEnv,
      ctx,
    );
    expect(okPatchExp.status).toBe(200);
    expect(
      ((await okPatchExp.json()) as { schedule: { status: string; cadence: string } }).schedule,
    ).toMatchObject({ status: "paused", cadence: "monthly" });

    const delExp = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/audit-exports/${expId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(delExp.status).toBe(200);

    const delExpAgain = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/enterprise/audit-exports/${expId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(delExpAgain.status).toBe(404);

    // 3. Privacy Analytics: strict calendar day_bucket, 4-key schema, and unknown-org oracle elimination
    for (const invalidDay of ["2026-99-99", "2026-02-30", "2026-02-29"]) {
      const badDayRes = await app.fetch(
        new Request(`https://placeholder-api.test/v1/analytics/funnel`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            org_id: org.id,
            stage: "signup",
            locale: "en",
            day_bucket: invalidDay,
          }),
        }),
        activeEnv,
        ctx,
      );
      expect(badDayRes.status).toBe(400);
    }

    const badAdminDayRes = await app.fetch(
      new Request(`https://placeholder-api.test/admin/w7/analytics/funnel?from_day=2026-02-30`, {
        headers: { "cf-access-jwt-assertion": adminJwtToken },
      }),
      activeEnv,
      ctx,
    );
    expect(badAdminDayRes.status).toBe(400);

    const extraKeyRes = await app.fetch(
      new Request(`https://placeholder-api.test/v1/analytics/funnel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          org_id: org.id,
          stage: "signup",
          locale: "en",
          day_bucket: "2026-12-16",
          custom_prop: "not_allowed",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(extraKeyRes.status).toBe(400);

    // Unauthenticated unknown org_id is rejected 401 AUTH_REQUIRED without polluting D1 funnel metrics
    const unknownOrgId = `org_${"f".repeat(32)}`;
    const unknownHash = await hashW7FunnelOrgId(activeEnv, unknownOrgId);
    const unauthUnknownOrg = await app.fetch(
      new Request(`https://placeholder-api.test/v1/analytics/funnel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          org_id: unknownOrgId,
          stage: "signup",
          locale: "en",
          day_bucket: "2026-12-16",
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(unauthUnknownOrg.status).toBe(401);
    const storedFakeCount = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM w7_product_funnel_events WHERE org_id_hash = ?`,
    )
      .bind(unknownHash)
      .first<{ n: number }>();
    expect(storedFakeCount?.n).toBe(0);

    // 4. Referrals: block code owned by an active member of referred org, and monotonic stage progression
    const sharedMember = await refStore.createHumanUser({ displayName: "Shared Org Member" });
    await organizationStub(referrerOrg.id).upsertHumanMember({
      orgId: referrerOrg.id,
      actorType: "human",
      actorId: referrerOrg.createdByUserId,
      targetUserId: sharedMember.id,
      role: "member",
    });
    await organizationStub(org.id).upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      targetUserId: sharedMember.id,
      role: "member",
    });
    const sharedMemberRefToken = await issueHumanToken(referrerOrg.id, sharedMember.id);
    const memberCodeRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${referrerOrg.id}/referrals/code`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${sharedMemberRefToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ code: "SHARED-MEM-CODE" }),
      }),
      activeEnv,
      ctx,
    );
    expect(memberCodeRes.status).toBe(201);

    // Attributing SHARED-MEM-CODE to org (where sharedMember is also a member) is blocked!
    const memberSelfRef = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/referrals/attribute`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ code: "SHARED-MEM-CODE" }),
      }),
      activeEnv,
      ctx,
    );
    expect(memberSelfRef.status).toBe(409);
    expect(((await memberSelfRef.json()) as { error: { code: string } }).error.code).toBe(
      "SELF_REFERRAL_FORBIDDEN",
    );

    // Create clean code by referrerOrg owner + second code for conflict test
    await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${referrerOrg.id}/referrals/code`, {
        method: "POST",
        headers: { authorization: `Bearer ${referrerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ code: "CLEAN-GROWTH-1" }),
      }),
      activeEnv,
      ctx,
    );
    await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${referrerOrg.id}/referrals/code`, {
        method: "POST",
        headers: { authorization: `Bearer ${referrerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ code: "CLEAN-GROWTH-2" }),
      }),
      activeEnv,
      ctx,
    );

    // Stage 1: signed_up (201)
    const attr1 = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/referrals/attribute`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ code: "CLEAN-GROWTH-1", stage: "signed_up" }),
      }),
      activeEnv,
      ctx,
    );
    expect(attr1.status).toBe(201);

    // Different code -> 409 ALREADY_ATTRIBUTED
    const attrConflict = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/referrals/attribute`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ code: "CLEAN-GROWTH-2", stage: "activated" }),
      }),
      activeEnv,
      ctx,
    );
    expect(attrConflict.status).toBe(409);
    expect(((await attrConflict.json()) as { error: { code: string } }).error.code).toBe(
      "ALREADY_ATTRIBUTED",
    );

    // Same code -> advances monotonically to activated (200, stage_advanced: true)
    const attr2 = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/referrals/attribute`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ code: "CLEAN-GROWTH-1", stage: "activated" }),
      }),
      activeEnv,
      ctx,
    );
    expect(attr2.status).toBe(200);
    expect(await attr2.json()).toMatchObject({
      ok: true,
      stage_advanced: true,
      attribution: { stage: "activated" },
    });

    // Activate paid subscription for org (already has paid invoice inv_canon_${org.id}), then advance to paid
    await env.DB.prepare(
      `INSERT INTO billing_subscriptions (
         dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
         status, plan_tier, seats, seat_quantity, billing_interval, created_at, updated_at
       ) VALUES (?, ?, ?, 'team_monthly', 'active', 'active', 'active', 'team', 3, 3, 'monthly', ?, ?)`,
    )
      .bind(`sub_placeholder_ref_${org.id}`, org.createdByUserId, org.id, nowIso, nowIso)
      .run();

    const attr3 = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/referrals/attribute`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ code: "CLEAN-GROWTH-1", stage: "paid" }),
      }),
      activeEnv,
      ctx,
    );
    expect(attr3.status).toBe(200);
    expect(await attr3.json()).toMatchObject({
      ok: true,
      stage_advanced: true,
      attribution: { stage: "paid" },
    });

    // Re-posting lower stage signed_up never downgrades paid (200, stage_advanced: false, stage: 'paid')
    const attrNoDowngrade = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/referrals/attribute`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ code: "CLEAN-GROWTH-1", stage: "signed_up" }),
      }),
      activeEnv,
      ctx,
    );
    expect(attrNoDowngrade.status).toBe(200);
    expect(await attrNoDowngrade.json()).toMatchObject({
      ok: true,
      stage_advanced: false,
      attribution: { stage: "paid" },
    });
  });

  it("R14-12 POST /v1/analytics/funnel rejects unauthenticated requests without token or valid HMAC signature", async () => {
    const { org: orgA } = await createStudio("R14-12 Funnel Auth Org A");
    const { org: orgB } = await createStudio("R14-12 Funnel Auth Org B");
    const ownerAToken = await issueHumanToken(orgA.id, orgA.createdByUserId);
    const app = createW7TestApp();
    const activeEnv = w7Env({
      W1_RATE_LIMIT_ENABLED: "0",
      WEBHOOK_ENCRYPTION_KEY: "placeholder-r14-12-analytics-hmac-key-0123456789",
    });

    const unauthed = await app.fetch(
      new Request("https://placeholder-api.test/v1/analytics/funnel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ org_id: orgA.id, stage: "signup", locale: "en" }),
      }),
      activeEnv,
      ctx,
    );
    expect(unauthed.status).toBe(401);

    const crossOrg = await app.fetch(
      new Request("https://placeholder-api.test/v1/analytics/funnel", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerAToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ org_id: orgB.id, stage: "signup", locale: "en" }),
      }),
      activeEnv,
      ctx,
    );
    expect([401, 403, 404]).toContain(crossOrg.status);

    const authedOk = await app.fetch(
      new Request("https://placeholder-api.test/v1/analytics/funnel", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerAToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ org_id: orgA.id, stage: "signup", locale: "en" }),
      }),
      activeEnv,
      ctx,
    );
    expect([201, 202]).toContain(authedOk.status);
  });

  it("R14-16 ownership transfer updates organizations.created_by_user_id (including D1-hydrated members) and blocks former owner from privacy export and deletion", async () => {
    const { org } = await createStudio("R14-16 Ownership Privacy Org");
    const oldOwnerId = org.createdByUserId;
    const oldOwnerToken = await issueHumanToken(org.id, oldOwnerId);

    const app = createW7TestApp();
    registerW1PrivacyRoutes(app);
    const activeEnv = w7Env({
      W1_PRIVACY_LIFECYCLE_ENABLED: "1",
      W7_TEAM_RBAC_V2_ENABLED: "1",
      W7_ENTERPRISE_ENABLED: "1",
    });

    // Member added in D1 organization_human_memberships after OrganizationDO already hydrated for oldOwnerToken.
    const nowIso = new Date().toISOString();
    const newOwnerId = `usr_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO human_users (id, display_name, created_at) VALUES (?, 'R14-16 New Owner', ?)`,
      ).bind(newOwnerId, nowIso),
      env.DB.prepare(
        `INSERT INTO organization_human_memberships (id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, 'admin', 'active', ?, ?, ?)`,
      ).bind(
        `hmem_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        newOwnerId,
        oldOwnerId,
        nowIso,
        nowIso,
      ),
    ]);
    const newOwnerToken = await issueHumanToken(org.id, newOwnerId);

    const xferInit = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${oldOwnerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ to_user_id: newOwnerId }),
      }),
      activeEnv,
      ctx,
    );
    expect(xferInit.status).toBe(201);
    const { transfer_token: xferBearer } = (await xferInit.json()) as { transfer_token: string };

    const xferAccept = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/team/v2/ownership-transfer/accept`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${newOwnerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ transfer_token: xferBearer }),
      }),
      activeEnv,
      ctx,
    );
    expect(xferAccept.status).toBe(200);

    const orgRow = await env.DB.prepare(`SELECT created_by_user_id FROM organizations WHERE id = ?`)
      .bind(org.id)
      .first<{ created_by_user_id: string }>();
    expect(orgRow?.created_by_user_id).toBe(newOwnerId);

    // Former owner MUST NOT be able to export or request deletion of org data.
    const oldOwnerExport = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/exports`, {
        method: "POST",
        headers: { authorization: `Bearer ${oldOwnerToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(oldOwnerExport.status).toBe(403);

    const oldOwnerDelete = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/deletion-request`, {
        method: "POST",
        headers: { authorization: `Bearer ${oldOwnerToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(oldOwnerDelete.status).toBe(403);

    // New owner CAN export and request deletion.
    const newOwnerExport = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/exports`, {
        method: "POST",
        headers: { authorization: `Bearer ${newOwnerToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(newOwnerExport.status).toBe(201);
  });
});
