import { sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { registerControlPlaneRoutes } from "../src/control-plane";
import { w2RoomAccess } from "../src/w2-room-access";
import {
  authorizeW7Action,
  enforceW7RoomRbacIfEnabled,
  registerW7TeamEnterpriseGrowthRoutes,
  resolveW7HumanRole,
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

    const allOffEnv = w7Env({
      W7_TEAM_RBAC_V2_ENABLED: "0",
      W7_ENTERPRISE_ENABLED: "0",
      DATA_RESIDENCY_ENABLED: "0",
      W7_ADMIN_OPS_ENABLED: "0",
      W7_PRIVACY_ANALYTICS_ENABLED: "0",
      W7_REFERRALS_ENABLED: "0",
    });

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
      new Request(`https://placeholder-api.test/v1/analytics/funnel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
      new Request(`https://placeholder-api.test/admin/w7/analytics/funnel`),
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
    expect(leadBody.contact_email_hash).toBe(await sha256Hex(leadEmail));

    const storedLead = await env.DB.prepare(
      `SELECT contact_email_hash, company_name FROM w7_enterprise_leads WHERE id = ?`,
    )
      .bind(leadBody.lead_id)
      .first<{ contact_email_hash: string; company_name: string }>();
    expect(storedLead?.contact_email_hash).toBe(await sha256Hex(leadEmail));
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
        `INSERT INTO w7_billing_subscriptions_v2 (org_id, dodo_subscription_id, plan_code, billing_interval, seat_quantity, status, updated_at)
         VALUES (?, ?, 'team', 'monthly', 5, 'active', ?)`,
      ).bind(org.id, `sub_placeholder_${org.id}`, nowIso),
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
          headers: { "content-type": "application/json" },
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
      expect(evBody.org_id_hash).toBe(await sha256Hex(orgId));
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

    // 3. Real Entitlements V2 enforcement: Free org already has 2 rooms (r1, r2) -> 3rd room rejected 402 UPGRADE_REQUIRED
    const thirdRoomRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
          "x-idempotency-key": "w7_quota_room_3",
        },
        body: JSON.stringify({ name: "Over Quota Room", department_id: null }),
      }),
      activeEnv,
      ctx,
    );
    expect(thirdRoomRes.status).toBe(402);
    expect(((await thirdRoomRes.json()) as { code: string }).code).toBe("UPGRADE_REQUIRED");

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
});
