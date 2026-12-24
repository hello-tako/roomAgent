import { buildTaskEvent, sha256Hex } from "@ai-company/domain";
import { env, exports } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import {
  generateSecureOtpCode,
  registerEmailOtpRoutes,
  setTestOtpDeliveryHook,
} from "../src/email-otp-route";
import { dispatchA2APushNotifications } from "../src/a2a-route";
import { handleQueue } from "../src/events/consumer";
import {
  assertSafeWebhookUrl,
  dispatchOrgWebhooks,
  signWebhookPayload,
} from "../src/webhooks-route";
import { artifactStub, createStudio, hire, organizationStub, roomStub, taskStub } from "./helpers";

const otpApp = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
otpApp.use("*", async (c, next) => {
  c.set("requestId", "req_wave6test00000000000000000001");
  await next();
});
registerEmailOtpRoutes(otpApp);

const otpEnv = {
  ...env,
  DB: env.DB,
  ORGANIZATION: env.ORGANIZATION,
  ENV: "test",
  EMAIL_OTP_ENABLED: "1",
  EMAIL_OTP_HMAC_SECRET: "placeholder-wave6-hmac-secret-0123456789abcdef",
};

let testIp = 1;
const ipHeader = () => ({ "cf-connecting-ip": `198.51.100.${(testIp++ % 240) + 1}` });

afterEach(() => {
  setTestOtpDeliveryHook(null);
});

describe("Wave 6: Multi-Human RBAC & Hardened Email OTP", () => {
  it("enforces owner/admin/member/viewer role boundaries, workspace switching, and immediate session revocation on removal", async () => {
    const studio = await createStudio("Wave 6 Org");
    const otherStudio = await createStudio("Wave 6 Personal Org");
    const adminUser = await studio.store.createHumanUser({ displayName: "Admin Alice" });
    const memberUser = await studio.store.createHumanUser({ displayName: "Member Bob" });
    const viewerUser = await studio.store.createHumanUser({ displayName: "Viewer Carol" });

    const ownerSession = await organizationStub(studio.org.id).issueHumanSession({
      orgId: studio.org.id,
      actorType: "human",
      actorId: studio.org.createdByUserId,
      ttlSeconds: 3600,
    });
    if (ownerSession.decision !== "ALLOW" || !ownerSession.token) {
      throw new Error(`Owner session failed: ${ownerSession.reason}`);
    }

    // 1. Owner adds admin, member, and viewer
    for (const [userId, role] of [
      [adminUser.id, "admin"],
      [memberUser.id, "member"],
      [viewerUser.id, "viewer"],
    ] as const) {
      const res = await exports.default.fetch(
        `https://api.kumiro.test/v1/orgs/${studio.org.id}/members`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerSession.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ user_id: userId, role }),
        },
      );
      expect(res.status).toBe(201);
    }

    // 2. List members returns owner + 3 invited humans
    const listRes = await exports.default.fetch(
      `https://api.kumiro.test/v1/orgs/${studio.org.id}/members`,
      { headers: { authorization: `Bearer ${ownerSession.token}` } },
    );
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      members: Array<{ user_id: string; role: string; status: string }>;
    };
    expect(listed.members).toHaveLength(4);
    expect(listed.members.find((m) => m.user_id === adminUser.id)?.role).toBe("admin");
    expect(listed.members.find((m) => m.user_id === memberUser.id)?.role).toBe("member");
    expect(listed.members.find((m) => m.user_id === viewerUser.id)?.role).toBe("viewer");

    // 3. Exact RBAC permission checks in OrganizationDO
    const orgStub = organizationStub(studio.org.id);
    // Viewer: read allowed, writes denied
    expect(
      (
        await orgStub.authorize({
          orgId: studio.org.id,
          actorType: "human",
          actorId: viewerUser.id,
          action: "room.read",
          resourceType: "organization",
          resourceId: studio.org.id,
        })
      ).decision,
    ).toBe("ALLOW");
    expect(
      (
        await orgStub.authorize({
          orgId: studio.org.id,
          actorType: "human",
          actorId: viewerUser.id,
          action: "room.message.send",
          resourceType: "organization",
          resourceId: studio.org.id,
        })
      ).decision,
    ).toBe("DENY");

    // Member: message & task.create allowed, runtime.bind & override.security denied
    expect(
      (
        await orgStub.authorize({
          orgId: studio.org.id,
          actorType: "human",
          actorId: memberUser.id,
          action: "task.create",
          resourceType: "organization",
          resourceId: studio.org.id,
        })
      ).decision,
    ).toBe("ALLOW");
    expect(
      (
        await orgStub.authorize({
          orgId: studio.org.id,
          actorType: "human",
          actorId: memberUser.id,
          action: "runtime.bind",
          resourceType: "organization",
          resourceId: studio.org.id,
        })
      ).decision,
    ).toBe("DENY");

    // Admin: agent.invite & runtime.bind allowed, override.security denied
    expect(
      (
        await orgStub.authorize({
          orgId: studio.org.id,
          actorType: "human",
          actorId: adminUser.id,
          action: "agent.invite",
          resourceType: "organization",
          resourceId: studio.org.id,
        })
      ).decision,
    ).toBe("ALLOW");
    expect(
      (
        await orgStub.authorize({
          orgId: studio.org.id,
          actorType: "human",
          actorId: adminUser.id,
          action: "override.security",
          resourceType: "organization",
          resourceId: studio.org.id,
        })
      ).decision,
    ).toBe("DENY");

    // Admin cannot escalate someone to owner or admin
    const adminSession = await orgStub.issueHumanSession({
      orgId: studio.org.id,
      actorType: "human",
      actorId: adminUser.id,
      ttlSeconds: 3600,
    });
    expect(adminSession.decision).toBe("ALLOW");
    const escalateRes = await exports.default.fetch(
      `https://api.kumiro.test/v1/orgs/${studio.org.id}/members`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminSession.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ user_id: memberUser.id, role: "owner" }),
      },
    );
    expect(escalateRes.status).toBe(403);

    // 4. Invited member can switch-workspace into the org they joined
    const memberPersonalOrg = await studio.store.createOrganization({
      name: "Bob Personal",
      createdByUserId: memberUser.id,
    });
    const bobPersonalSess = await organizationStub(memberPersonalOrg.id).issueHumanSession({
      orgId: memberPersonalOrg.id,
      actorType: "human",
      actorId: memberUser.id,
      ttlSeconds: 3600,
    });
    expect(bobPersonalSess.decision).toBe("ALLOW");
    const switchRes = await exports.default.fetch("https://api.kumiro.test/auth/switch-workspace", {
      method: "POST",
      headers: {
        authorization: `Bearer ${bobPersonalSess.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from_org_id: memberPersonalOrg.id,
        workspace_id: studio.org.id,
      }),
    });
    expect(switchRes.status).toBe(200);
    const switched = (await switchRes.json()) as { token: string; workspace_id: string };
    expect(switched.workspace_id).toBe(studio.org.id);
    expect(switched.token).toMatch(/^hum_[0-9a-f]{64}$/);

    // Cannot switch into an unrelated workspace
    const deniedSwitch = await exports.default.fetch(
      "https://api.kumiro.test/auth/switch-workspace",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${switched.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from_org_id: studio.org.id,
          workspace_id: otherStudio.org.id,
        }),
      },
    );
    expect(deniedSwitch.status).toBe(403);

    // 5. Removing member immediately revokes their live human session
    const delRes = await exports.default.fetch(
      `https://api.kumiro.test/v1/orgs/${studio.org.id}/members/${memberUser.id}`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      },
    );
    expect(delRes.status).toBe(200);
    const afterRevoke = await orgStub.verifyHumanSession({
      orgId: studio.org.id,
      token: switched.token,
    });
    expect(afterRevoke.decision).toBe("DENY");
  });

  it("enforces hardened Email OTP: no hardcoded secret, CSPRNG, attempt lockout, atomic single-use consume, and anti-account-takeover", async () => {
    // 0. CSPRNG format check
    const sampleCode = generateSecureOtpCode();
    expect(sampleCode).toMatch(/^[0-9]{6}$/);

    // 1. Disabled by default when EMAIL_OTP_ENABLED !== "1"
    const disabledRes = await otpApp.request(
      "/auth/email-otp/request",
      {
        method: "POST",
        headers: { ...ipHeader(), "content-type": "application/json" },
        body: JSON.stringify({ email: "disabled@example.invalid" }),
      },
      { ...otpEnv, EMAIL_OTP_ENABLED: "0" },
    );
    expect(disabledRes.status).toBe(404);

    // 2. Rejects missing or short secret (NO hardcoded fallback secret)
    const noSecretRes = await otpApp.request(
      "/auth/email-otp/request",
      {
        method: "POST",
        headers: { ...ipHeader(), "content-type": "application/json" },
        body: JSON.stringify({ email: "nosecret@example.invalid" }),
      },
      { ...otpEnv, EMAIL_OTP_HMAC_SECRET: "" },
    );
    expect(noSecretRes.status).toBe(503);

    // 2b. Rejects missing mail delivery configuration (never pretends "dispatched")
    setTestOtpDeliveryHook(null);
    const noDeliveryEmail = "nodelivery@example.invalid";
    const noDeliveryRes = await otpApp.request(
      "/auth/email-otp/request",
      {
        method: "POST",
        headers: { ...ipHeader(), "content-type": "application/json" },
        body: JSON.stringify({ email: noDeliveryEmail }),
      },
      { ...otpEnv, EMAIL_OTP_WEBHOOK_URL: "" },
    );
    expect(noDeliveryRes.status).toBe(503);
    expect(((await noDeliveryRes.json()) as { error?: { code?: string } }).error?.code).toBe(
      "OTP_DELIVERY_NOT_CONFIGURED",
    );
    const noDeliveryRows = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM email_otp_challenges WHERE email = ?`,
    )
      .bind(noDeliveryEmail)
      .first<{ cnt: number }>();
    expect(noDeliveryRows?.cnt).toBe(0);

    // 3. Request OTP -> capture delivered code via test hook (HTTP response never leaks raw code)
    let capturedCode = "";
    setTestOtpDeliveryHook((payload) => {
      capturedCode = payload.code;
    });
    const reqRes = await otpApp.request(
      "/auth/email-otp/request",
      {
        method: "POST",
        headers: { ...ipHeader(), "content-type": "application/json" },
        body: JSON.stringify({ email: "otp-user@example.invalid" }),
      },
      otpEnv,
    );
    expect(reqRes.status).toBe(201);
    const reqBody = (await reqRes.json()) as {
      challenge_id: string;
      expires_at: string;
      code?: string;
    };
    expect(reqBody.challenge_id).toMatch(/^otp_[0-9a-f]{32}$/);
    expect(reqBody.code).toBeUndefined();
    expect(capturedCode).toMatch(/^[0-9]{6}$/);

    // 4. Wrong code increments attempts and locks out at attempt #5
    const wrongCode = capturedCode === "000000" ? "999999" : "000000";
    for (let i = 0; i < 4; i++) {
      const bad = await otpApp.request(
        "/auth/email-otp/verify",
        {
          method: "POST",
          headers: { ...ipHeader(), "content-type": "application/json" },
          body: JSON.stringify({
            challenge_id: reqBody.challenge_id,
            email: "otp-user@example.invalid",
            code: wrongCode,
          }),
        },
        otpEnv,
      );
      expect(bad.status).toBe(401);
    }
    const fifthBad = await otpApp.request(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { ...ipHeader(), "content-type": "application/json" },
        body: JSON.stringify({
          challenge_id: reqBody.challenge_id,
          email: "otp-user@example.invalid",
          code: wrongCode,
        }),
      },
      otpEnv,
    );
    expect(fifthBad.status).toBe(429);

    // 5. Fresh OTP: atomic single-use consume succeeds once, replay fails
    const reqRes2 = await otpApp.request(
      "/auth/email-otp/request",
      {
        method: "POST",
        headers: { ...ipHeader(), "content-type": "application/json" },
        body: JSON.stringify({ email: "otp-user@example.invalid" }),
      },
      otpEnv,
    );
    expect(reqRes2.status).toBe(201);
    const reqBody2 = (await reqRes2.json()) as { challenge_id: string };
    const code2 = capturedCode;

    const okRes = await otpApp.request(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { ...ipHeader(), "content-type": "application/json" },
        body: JSON.stringify({
          challenge_id: reqBody2.challenge_id,
          email: "otp-user@example.invalid",
          code: code2,
        }),
      },
      otpEnv,
    );
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { user_id: string; email: string };
    expect(okJson.user_id).toMatch(/^usr_/);
    expect(okJson.email).toBe("otp-user@example.invalid");

    // Replay must fail
    const replayRes = await otpApp.request(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { ...ipHeader(), "content-type": "application/json" },
        body: JSON.stringify({
          challenge_id: reqBody2.challenge_id,
          email: "otp-user@example.invalid",
          code: code2,
        }),
      },
      otpEnv,
    );
    expect(replayRes.status).toBe(401);

    // 6. Anti-account-takeover: email already belonging to an OAuth user returns 409 ACCOUNT_LINK_REQUIRED
    const existingStudio = await createStudio("OAuth Owned Studio");
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO oauth_identities
         (id, provider, provider_subject, user_id, email, profile_name, created_at, last_login_at)
       VALUES (?, 'github', 'gh-subj-w6', ?, 'oauth-protected@example.invalid', 'Protected', ?, ?)`,
    )
      .bind(`oauth_${"f".repeat(32)}`, existingStudio.org.createdByUserId, now, now)
      .run();

    const takeoverReq = await otpApp.request(
      "/auth/email-otp/request",
      {
        method: "POST",
        headers: { ...ipHeader(), "content-type": "application/json" },
        body: JSON.stringify({ email: "oauth-protected@example.invalid" }),
      },
      otpEnv,
    );
    expect(takeoverReq.status).toBe(201);
    const takeoverBody = (await takeoverReq.json()) as { challenge_id: string };
    const takeoverVerify = await otpApp.request(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { ...ipHeader(), "content-type": "application/json" },
        body: JSON.stringify({
          challenge_id: takeoverBody.challenge_id,
          email: "oauth-protected@example.invalid",
          code: capturedCode,
        }),
      },
      otpEnv,
    );
    expect(takeoverVerify.status).toBe(409);
  });

  it("verifies V7 flag, 20-parallel OTP cap, scope intersection, token revocation, OAuth GET consent, webhook URL checks, and invite-accept", async () => {
    const dummyCtx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    const pkceChallenge = async (verifier: string): Promise<string> => {
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
      const bytes = new Uint8Array(hash);
      let binary = "";
      for (const b of bytes) binary += String.fromCharCode(b);
      return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    };

    const { store, org } = await createStudio("Audit Hardening Org");
    const orgStub = organizationStub(org.id);
    const ownerSess = await orgStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    if (ownerSess.decision !== "ALLOW" || !ownerSess.token) throw new Error("owner sess failed");
    const emp = await hire(store, org.id, "Audit Bot");
    await orgStub.adoptEmployee({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: emp.id,
    });
    const managerRole = await store.getRoleByCode(org.id, "manager");
    if (!managerRole) throw new Error("Missing manager role");
    await orgStub.assignRole({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: emp.id,
      roleId: managerRole.id,
    });
    const room = await store.createRoom(org.id, { name: "Audit Room", departmentId: null });
    await roomStub(org.id, room.id).join({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: emp.id,
    });

    // H2: V7_GATEWAY_ENABLED=0 blocks V7 routes while V6 /health & /mcp initialize remain green
    const offEnv = { ...env, V7_GATEWAY_ENABLED: "0" } as Env;
    for (const p of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-authorization-server",
      "/v1/openapi.json",
      "/v1/bot-templates",
      "/v1/playbooks",
      "/acp/v1/capabilities",
      `/orgs/${org.id}/tokens`,
      `/orgs/${org.id}/webhooks`,
      `/orgs/${org.id}/inbound-hooks`,
    ]) {
      const rOff = await worker.fetch(
        new Request(`https://api.kumiro.test${p}`, {
          headers: { authorization: `Bearer ${ownerSess.token}` },
        }),
        offEnv,
        dummyCtx,
      );
      expect(rOff.status).toBe(404);
      const bOff = (await rOff.json()) as { error?: { code?: string } };
      expect(bOff.error?.code).toBe("FEATURE_DISABLED");
    }
    // M1 T022: human member management remains reachable even when V7_GATEWAY_ENABLED=0 (still auth-gated).
    expect(
      (
        await worker.fetch(
          new Request(`https://api.kumiro.test/v1/orgs/${org.id}/members`, {
            headers: { authorization: `Bearer ${ownerSess.token}` },
          }),
          offEnv,
          dummyCtx,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await worker.fetch(
          new Request(`https://api.kumiro.test/v1/orgs/${org.id}/members`),
          offEnv,
          dummyCtx,
        )
      ).status,
    ).toBe(401);
    expect(
      (await worker.fetch(new Request("https://api.kumiro.test/health"), offEnv, dummyCtx)).status,
    ).toBe(200);
    const mcpInitOff = await worker.fetch(
      new Request("https://api.kumiro.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "v6-check", version: "1.0.0" },
          },
        }),
      }),
      offEnv,
      dummyCtx,
    );
    expect(mcpInitOff.status).toBe(200);

    // H3: 20 parallel OTP verify requests evaluate at most 5 attempts + rolling 10/hour per-email limit
    let capturedCode = "";
    setTestOtpDeliveryHook((payload) => {
      capturedCode = payload.code;
    });
    const parallelEmail = "parallel-otp@example.invalid";
    const pReq = await otpApp.request(
      "/auth/email-otp/request",
      {
        method: "POST",
        headers: { ...ipHeader(), "content-type": "application/json" },
        body: JSON.stringify({ email: parallelEmail }),
      },
      otpEnv,
    );
    expect(pReq.status).toBe(201);
    const { challenge_id: pCid } = (await pReq.json()) as { challenge_id: string };
    const wrongCode = capturedCode === "111111" ? "222222" : "111111";
    const parallelRes = await Promise.all(
      Array.from({ length: 20 }, () =>
        otpApp.request(
          "/auth/email-otp/verify",
          {
            method: "POST",
            headers: { ...ipHeader(), "content-type": "application/json" },
            body: JSON.stringify({ challenge_id: pCid, email: parallelEmail, code: wrongCode }),
          },
          otpEnv,
        ),
      ),
    );
    expect(parallelRes.filter((r) => r.status === 401).length).toBeLessThanOrEqual(5);
    const attRow = await env.DB.prepare(`SELECT attempts FROM email_otp_challenges WHERE id = ?`)
      .bind(pCid)
      .first<{ attempts: number }>();
    expect(attRow?.attempts).toBe(5);

    const capEmail = "hourly-cap@example.invalid";
    for (let round = 0; round < 2; round++) {
      const rr = await otpApp.request(
        "/auth/email-otp/request",
        {
          method: "POST",
          headers: { ...ipHeader(), "content-type": "application/json" },
          body: JSON.stringify({ email: capEmail }),
        },
        otpEnv,
      );
      const { challenge_id: cid } = (await rr.json()) as { challenge_id: string };
      const bad = capturedCode === "333333" ? "444444" : "333333";
      for (let i = 0; i < 5; i++) {
        await otpApp.request(
          "/auth/email-otp/verify",
          {
            method: "POST",
            headers: { ...ipHeader(), "content-type": "application/json" },
            body: JSON.stringify({ challenge_id: cid, email: capEmail, code: bad }),
          },
          otpEnv,
        );
      }
    }
    const r3 = await otpApp.request(
      "/auth/email-otp/request",
      {
        method: "POST",
        headers: { ...ipHeader(), "content-type": "application/json" },
        body: JSON.stringify({ email: capEmail }),
      },
      otpEnv,
    );
    const { challenge_id: cid3 } = (await r3.json()) as { challenge_id: string };
    const cappedRes = await otpApp.request(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { ...ipHeader(), "content-type": "application/json" },
        body: JSON.stringify({ challenge_id: cid3, email: capEmail, code: capturedCode }),
      },
      otpEnv,
    );
    expect(cappedRes.status).toBe(429);

    // M1, M2, L5: Scope intersection, primary-owner rules, and token revocation on role demotion
    const adminUser = await store.createHumanUser({ displayName: "Admin Two" });
    const coOwnerUser = await store.createHumanUser({ displayName: "Co-Owner" });
    const targetUser = await store.createHumanUser({ displayName: "Target User" });
    await exports.default.fetch(`https://api.kumiro.test/v1/orgs/${org.id}/members`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerSess.token}`, "content-type": "application/json" },
      body: JSON.stringify({ user_id: adminUser.id, role: "admin" }),
    });
    await exports.default.fetch(`https://api.kumiro.test/v1/orgs/${org.id}/members`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerSess.token}`, "content-type": "application/json" },
      body: JSON.stringify({ user_id: coOwnerUser.id, role: "owner" }),
    });
    const adminSess = await orgStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: adminUser.id,
      ttlSeconds: 3600,
    });
    const coOwnerSess = await orgStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: coOwnerUser.id,
      ttlSeconds: 3600,
    });
    if (adminSess.decision !== "ALLOW" || !adminSess.token) throw new Error("admin sess failed");
    if (coOwnerSess.decision !== "ALLOW" || !coOwnerSess.token) {
      throw new Error("co-owner sess failed");
    }

    const secOwnerGrant = await exports.default.fetch(
      `https://api.kumiro.test/v1/orgs/${org.id}/members`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${coOwnerSess.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ user_id: targetUser.id, role: "owner" }),
      },
    );
    expect(secOwnerGrant.status).toBe(403);

    for (const tok of [adminSess.token, coOwnerSess.token]) {
      const denyOverride = await exports.default.fetch(
        `https://api.kumiro.test/orgs/${org.id}/tokens`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
          body: JSON.stringify({
            employee_id: emp.id,
            name: "Restricted PAT",
            scopes: ["room.read", "override.security"],
          }),
        },
      );
      expect(denyOverride.status).toBe(403);
    }

    const patRes = await exports.default.fetch(`https://api.kumiro.test/orgs/${org.id}/tokens`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminSess.token}`, "content-type": "application/json" },
      body: JSON.stringify({ employee_id: emp.id, name: "Admin PAT", scopes: ["room.read"] }),
    });
    expect(patRes.status).toBe(201);
    const { token: adminPat } = (await patRes.json()) as { token: string };

    const cbUri = "http://localhost:45555/cb";
    const dcr = await exports.default.fetch("https://api.kumiro.test/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Standard MCP Client",
        redirect_uris: [cbUri],
      }),
    });
    expect(dcr.status).toBe(201);
    const { client_id: clientId } = (await dcr.json()) as { client_id: string };
    const verifier = "z".repeat(48);
    const challenge = await pkceChallenge(verifier);

    expect(
      (
        await exports.default.fetch(
          `https://api.kumiro.test/oauth/mcp/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(cbUri)}&code_challenge=${challenge}&code_challenge_method=plain`,
          { redirect: "manual" },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await exports.default.fetch(
          `https://api.kumiro.test/oauth/mcp/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent("http://localhost:45555/other")}&code_challenge=${challenge}&code_challenge_method=S256`,
          { redirect: "manual" },
        )
      ).status,
    ).toBe(400);
    const getAuth = await exports.default.fetch(
      `https://api.kumiro.test/oauth/mcp/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(cbUri)}&code_challenge=${challenge}&code_challenge_method=S256&scope=room.read&state=st1`,
      { redirect: "manual" },
    );
    expect(getAuth.status).toBe(302);
    const consentLocation = getAuth.headers.get("location") ?? "";
    expect(consentLocation).toContain("/app/oauth/mcp/consent");
    const consentParsed = new URL(consentLocation);
    expect(consentParsed.searchParams.get("client_id")).toBe(clientId);
    expect(consentParsed.searchParams.get("redirect_uri")).toBe(cbUri);
    expect(consentParsed.searchParams.get("code_challenge")).toBe(challenge);
    expect(consentParsed.searchParams.get("code_challenge_method")).toBe("S256");
    expect(consentParsed.searchParams.get("scope")).toBe("room.read");
    expect(consentParsed.searchParams.get("state")).toBe("st1");
    expect(consentParsed.searchParams.has("client_name")).toBe(false);

    const infoRes = await exports.default.fetch(
      `https://api.kumiro.test/oauth/mcp/client-info?client_id=${clientId}&redirect_uri=${encodeURIComponent(cbUri)}`,
    );
    expect(infoRes.status).toBe(200);

    const approveRes = await exports.default.fetch("https://api.kumiro.test/oauth/mcp/authorize", {
      method: "POST",
      headers: { authorization: `Bearer ${adminSess.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        client_id: clientId,
        org_id: org.id,
        employee_id: emp.id,
        redirect_uri: cbUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
        scopes: ["room.read"],
        state: "st1",
        decision: "approve",
      }),
    });
    expect(approveRes.status).toBe(200);
    const { code } = (await approveRes.json()) as { code: string };
    const tokRes = await exports.default.fetch("https://api.kumiro.test/oauth/mcp/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        redirect_uri: cbUri,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokRes.status).toBe(200);
    const oauthPair = (await tokRes.json()) as { access_token: string; refresh_token: string };

    expect(
      (
        await exports.default.fetch("https://api.kumiro.test/v1/me", {
          headers: { authorization: `Bearer ${adminPat}` },
        })
      ).status,
    ).toBe(200);
    const mcpRes = await exports.default.fetch("https://api.kumiro.test/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${oauthPair.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "room_whoami", arguments: {} },
      }),
    });
    expect(mcpRes.status).toBe(200);

    const demoteRes = await exports.default.fetch(
      `https://api.kumiro.test/v1/orgs/${org.id}/members`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSess.token}`, "content-type": "application/json" },
        body: JSON.stringify({ user_id: adminUser.id, role: "member" }),
      },
    );
    expect(demoteRes.status).toBe(201);
    expect(
      (
        await exports.default.fetch("https://api.kumiro.test/v1/me", {
          headers: { authorization: `Bearer ${adminPat}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await exports.default.fetch("https://api.kumiro.test/v1/me", {
          headers: { authorization: `Bearer ${oauthPair.access_token}` },
        })
      ).status,
    ).toBe(401);

    // L1: webhook URL policy (non-canonical IPv6 & wildcard-IP DNS)
    expect(assertSafeWebhookUrl(["https://[0:", ":1]/hook"].join("")).ok).toBe(false);
    expect(assertSafeWebhookUrl(["https://[0:0:0:0:0:0:0:", "1]/hook"].join("")).ok).toBe(false);
    expect(assertSafeWebhookUrl(["https://[::ffff:127.0.0.", "1]/hook"].join("")).ok).toBe(false);
    expect(assertSafeWebhookUrl(`https://${["127.0.0.1", "nip", "io"].join(".")}/hook`).ok).toBe(
      false,
    );
    expect(assertSafeWebhookUrl(`https://${["10.0.0.1", "sslip", "io"].join(".")}/hook`).ok).toBe(
      false,
    );
    expect(assertSafeWebhookUrl("https://hooks.kumiro.test/hook").ok).toBe(true);

    // L2: Inbound webhook v1-signature idempotency fallback
    const inbRes = await exports.default.fetch(
      `https://api.kumiro.test/orgs/${org.id}/inbound-hooks`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSess.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          room_id: room.id,
          name: "Idem Hook",
          target_action: "room.message",
        }),
      },
    );
    expect(inbRes.status).toBe(201);
    const inb = (await inbRes.json()) as { signing_secret: string; ingest_path: string };
    const payload = JSON.stringify({ text: "Same signed webhook twice" });
    const sig = await signWebhookPayload(
      inb.signing_secret,
      Math.floor(Date.now() / 1000),
      payload,
    );
    const firstRes = await exports.default.fetch(`https://api.kumiro.test${inb.ingest_path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-kumiro-signature-256": sig },
      body: payload,
    });
    expect(firstRes.status).toBe(201);
    const firstJson = (await firstRes.json()) as { seq: number; event_id: string };

    const dupRes = await exports.default.fetch(`https://api.kumiro.test${inb.ingest_path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-kumiro-signature-256": sig },
      body: payload,
    });
    expect(dupRes.status).toBe(201);
    const dupJson = (await dupRes.json()) as { seq: number; event_id: string };
    expect(dupJson.seq).toBe(firstJson.seq);
    expect(dupJson.event_id).toBe(firstJson.event_id);

    // L4: Member cannot probe emails; owner creates generic 202 invite; invitee accepts
    const memberSess = await orgStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: adminUser.id,
      ttlSeconds: 3600,
    });
    if (memberSess.decision !== "ALLOW" || !memberSess.token) throw new Error("member sess failed");
    const memberProbe = await exports.default.fetch(
      `https://api.kumiro.test/v1/orgs/${org.id}/members`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${memberSess.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "unknown@example.invalid", role: "viewer" }),
      },
    );
    expect(memberProbe.status).toBe(403);

    const invitee = await store.createHumanUser({ displayName: "Invitee Eve" });
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO email_verified_identities (email, user_id, verified_at, last_login_at) VALUES (?, ?, ?, ?)`,
    )
      .bind("eve@example.invalid", invitee.id, nowIso, nowIso)
      .run();
    const invRes = await exports.default.fetch(
      `https://api.kumiro.test/v1/orgs/${org.id}/members`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSess.token}`, "content-type": "application/json" },
        body: JSON.stringify({ email: "eve@example.invalid", role: "viewer" }),
      },
    );
    expect(invRes.status).toBe(202);
    const inv = (await invRes.json()) as { invite_token: string; status: string };
    expect(inv.status).toBe("invited");

    // LOW: /v1/invites/accept requires an authenticated invitee session and checks invite_token first
    const unauthAcc = await exports.default.fetch("https://api.kumiro.test/v1/invites/accept", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invite_token: inv.invite_token }),
    });
    expect(unauthAcc.status).toBe(401);

    const inviteeOrg = await store.createOrganization({
      name: "Eve Personal",
      createdByUserId: invitee.id,
    });
    const inviteeSess = await organizationStub(inviteeOrg.id).issueHumanSession({
      orgId: inviteeOrg.id,
      actorType: "human",
      actorId: invitee.id,
      ttlSeconds: 3600,
    });
    if (inviteeSess.decision !== "ALLOW" || !inviteeSess.token) {
      throw new Error("invitee sess failed");
    }

    // Invalid token rejected BEFORE session lookup (400 INVITE_INVALID)
    const badTokAcc = await exports.default.fetch("https://api.kumiro.test/v1/invites/accept", {
      method: "POST",
      headers: {
        authorization: `Bearer ${inviteeSess.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ invite_token: `kmr_inv_${"0".repeat(48)}` }),
    });
    expect(badTokAcc.status).toBe(400);

    // Valid invitee session + valid token succeeds
    const accRes = await exports.default.fetch("https://api.kumiro.test/v1/invites/accept", {
      method: "POST",
      headers: {
        authorization: `Bearer ${inviteeSess.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ invite_token: inv.invite_token }),
    });
    expect(accRes.status).toBe(200);
    expect(((await accRes.json()) as { status: string }).status).toBe("active");
  });

  it("proves PR #59 follow-up audit fixes: H1 V6 INSERT on 0001-0034, M4 device/PKCE/slow_down, M5 timeout + non-blocking queue, L6 DO rollback + log, LOW key & OTP errors", async () => {
    const { store, org } = await createStudio("Audit Followup Org");
    const orgStub = organizationStub(org.id);
    const ownerSess = await orgStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    if (ownerSess.decision !== "ALLOW" || !ownerSess.token) throw new Error("owner sess failed");
    const room = await store.createRoom(org.id, { name: "Followup Room", departmentId: null });
    const emp = await hire(store, org.id, "Followup Bot");
    await orgStub.adoptEmployee({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: emp.id,
    });
    const empRole = await store.getRoleByCode(org.id, "employee");
    if (!empRole) throw new Error("Missing employee role");
    await orgStub.assignRole({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: emp.id,
      roleId: empRole.id,
    });
    await store.addRoomMember(org.id, room.id, emp.id);
    const now = new Date().toISOString();

    // 1. H1: Exact V6 Worker INSERT ... ON CONFLICT(repo_full_name, pr_number) (without org_id) works on 0001-0034
    const createdTask = await taskStub(org.id).execute({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "h1_v6_compat_task",
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "V6 Compat Task",
      objective: "Verify 0034",
      roomId: room.id,
      dependsOn: [],
    });
    if (createdTask.decision !== "ALLOW" || !createdTask.taskId) {
      throw new Error("Failed to create task for H1 test");
    }
    const taskId = createdTask.taskId;
    const putArt = await artifactStub(org.id).put({
      orgId: org.id,
      actorType: "employee",
      actorId: emp.id,
      idempotencyKey: "h1_v6_compat_art",
      roomId: room.id,
      artifactId: null,
      taskId,
      mediaType: "text/plain",
      filename: "pr.txt",
      checksum: await sha256Hex("pr-ref"),
      bodyBase64: btoa("pr-ref"),
    });
    if (putArt.decision !== "ALLOW" || !putArt.artifactId) {
      throw new Error("Failed to create artifact for H1 test");
    }
    const artId = putArt.artifactId;
    const v6InsertSql = `INSERT INTO artifact_github_state
        (artifact_id, repo_full_name, pr_number, head_sha, ci_state, review_state,
         mergeable, lease_check, violation_paths_json, updated_at)
      VALUES (?, ?, ?, ?, 'pending', 'unknown', ?, ?, ?, ?)
      ON CONFLICT(repo_full_name, pr_number) DO UPDATE SET
        head_sha = excluded.head_sha,
        ci_state = 'pending',
        mergeable = excluded.mergeable,
        lease_check = excluded.lease_check,
        violation_paths_json = excluded.violation_paths_json,
        updated_at = excluded.updated_at
      WHERE artifact_github_state.artifact_id = excluded.artifact_id`;
    await env.DB.prepare(v6InsertSql)
      .bind(artId, "acme/v6-compat-repo", 99, "sha-v6-1", 1, "ok", "[]", now)
      .run();
    await env.DB.prepare(v6InsertSql)
      .bind(artId, "acme/v6-compat-repo", 99, "sha-v6-2", 1, "ok", "[]", now)
      .run();
    const ghRow = await env.DB.prepare(
      `SELECT org_id, head_sha FROM artifact_github_state WHERE artifact_id = ?`,
    )
      .bind(artId)
      .first<{ org_id: string; head_sha: string }>();
    expect(ghRow?.org_id).toBe(org.id);
    expect(ghRow?.head_sha).toBe("sha-v6-2");

    // 2. M4: Device verification_uri uses WEB_ORIGIN/app/device, PKCE verifier enforces 43..128, polling enforces slow_down
    const webOriginEnv = {
      ...env,
      WEB_ORIGIN: "https://console.kumiro.test",
      V7_GATEWAY_ENABLED: "1",
    } as Env;
    const dummyCtx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const dcrRes = await worker.fetch(
      new Request("https://api.kumiro.test/oauth/mcp/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "M4 Client",
          redirect_uris: ["http://localhost:45556/cb"],
        }),
      }),
      webOriginEnv,
      dummyCtx,
    );
    expect(dcrRes.status).toBe(201);
    const { client_id: m4ClientId } = (await dcrRes.json()) as { client_id: string };

    const devRes = await worker.fetch(
      new Request("https://api.kumiro.test/oauth/mcp/device", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: m4ClientId }).toString(),
      }),
      webOriginEnv,
      dummyCtx,
    );
    expect(devRes.status).toBe(200);
    const devJson = (await devRes.json()) as {
      device_code: string;
      verification_uri: string;
      verification_uri_complete: string;
    };
    expect(devJson.verification_uri).toBe("https://console.kumiro.test/app/device");
    expect(devJson.verification_uri_complete).toMatch(
      /^https:\/\/console\.kumiro\.test\/app\/device\?user_code=/,
    );

    // Poll 1 -> authorization_pending; immediate Poll 2 (< 5s) -> slow_down
    const poll1 = await worker.fetch(
      new Request("https://api.kumiro.test/oauth/mcp/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          client_id: m4ClientId,
          device_code: devJson.device_code,
        }).toString(),
      }),
      webOriginEnv,
      dummyCtx,
    );
    expect(((await poll1.json()) as { error: string }).error).toBe("authorization_pending");
    const poll2 = await worker.fetch(
      new Request("https://api.kumiro.test/oauth/mcp/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          client_id: m4ClientId,
          device_code: devJson.device_code,
        }).toString(),
      }),
      webOriginEnv,
      dummyCtx,
    );
    expect(((await poll2.json()) as { error: string }).error).toBe("slow_down");

    // PKCE code_verifier < 43 or > 128 rejected
    for (const badVerifier of ["a".repeat(42), "a".repeat(129)]) {
      const badPkce = await worker.fetch(
        new Request("https://api.kumiro.test/oauth/mcp/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: m4ClientId,
            code: "kmr_code_fake",
            redirect_uri: "http://localhost:45556/cb",
            code_verifier: badVerifier,
          }).toString(),
        }),
        webOriginEnv,
        dummyCtx,
      );
      expect(badPkce.status).toBe(400);
      expect(((await badPkce.json()) as { error: string }).error).toBe("invalid_request");
    }

    // 3. M5: Outbound webhook & A2A push timeout + handleQueue uses ctx.waitUntil (non-blocking)
    const whId = `whk_${"c".repeat(32)}`;
    await env.DB.prepare(
      `INSERT INTO webhook_endpoints (id, org_id, url, description, signing_secret, events_json, status, created_by, created_at, updated_at)
       VALUES (?, ?, 'https://hooks.kumiro.test/slow', 'Slow', 'whsec_test', '["*"]', 'active', ?, ?, ?)`,
    )
      .bind(whId, org.id, org.createdByUserId, now, now)
      .run();
    const hangingFetch: typeof fetch = () => new Promise<Response>(() => {});
    const webhookDnsFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ Answer: [{ type: 1, data: "93.184.216.34" }] }), {
        status: 200,
        headers: { "content-type": "application/dns-json" },
      });
    const whTimeoutRes = await dispatchOrgWebhooks(
      env,
      org.id,
      "task.created",
      "evt_timeout_1",
      { ok: true },
      webhookDnsFetch,
      50,
      { kind: "test", fetcher: hangingFetch },
    );
    expect(whTimeoutRes.failed).toBe(1);
    const whDel = await env.DB.prepare(
      `SELECT last_error FROM webhook_deliveries WHERE endpoint_id = ? AND event_id = ?`,
    )
      .bind(whId, "evt_timeout_1")
      .first<{ last_error: string }>();
    expect(whDel?.last_error).toBe("WEBHOOK_TIMEOUT");

    const a2aId = `a2a_${"d".repeat(32)}`;
    await env.DB.prepare(
      `INSERT INTO a2a_tasks (id, org_id, room_id, task_id, employee_id, context_id, state, last_message_json, push_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'ctx1', 'submitted', '{}', 'https://hooks.kumiro.test/a2a-slow', ?, ?)`,
    )
      .bind(a2aId, org.id, room.id, taskId, emp.id, now, now)
      .run();
    const publicDohFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ Answer: [{ type: 1, data: "93.184.216.34" }] }), {
        status: 200,
        headers: { "content-type": "application/dns-json" },
      });
    const a2aTimeoutRes = await dispatchA2APushNotifications(
      env,
      org.id,
      taskId,
      "task.updated",
      { ok: true },
      hangingFetch,
      50,
      publicDohFetch,
      { kind: "test", fetcher: hangingFetch },
    );
    expect(a2aTimeoutRes.attempted).toBe(1);
    expect(a2aTimeoutRes.delivered).toBe(0);

    let waitUntilCalls = 0;
    let acked = false;
    const validTaskEvent = buildTaskEvent({
      command: "create",
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      idempotencyKey: "idem_m5_nonblocking",
      occurredAt: now,
      taskId,
      fromState: null,
      state: "CREATED",
      assigneeId: null,
      roomId: room.id,
      handoffCount: 0,
      humanReviewRequired: 0,
      pauseReason: null,
      version: 1,
    });
    const fakeBatch = {
      queue: "kumiro-staging-domain-events",
      messages: [
        {
          id: "msg_m5_1",
          timestamp: new Date(),
          attempts: 1,
          body: validTaskEvent,
          ack: () => {
            acked = true;
          },
          retry: () => {},
        },
      ],
    } as unknown as MessageBatch<unknown>;
    const queuedPush: unknown[] = [];
    const queueEnv = Object.create(env, {
      V7_GATEWAY_ENABLED: { value: "1", enumerable: true },
      AGENT_DELIVERY: {
        value: {
          send: async (msg: unknown) => {
            queuedPush.push(msg);
          },
        },
        enumerable: true,
      },
    }) as Env;
    await handleQueue(fakeBatch, queueEnv, {
      waitUntil: (p) => {
        waitUntilCalls += 1;
        void Promise.resolve(p).catch(() => {});
      },
    });
    expect(acked).toBe(true);
    expect(waitUntilCalls).toBe(0);
    expect(queuedPush.length).toBeGreaterThanOrEqual(2);

    // 4. L6: Quick-connect mid-flight failure cleans up both D1 and OrganizationDO state and logs error
    const beforeCount = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM employees WHERE org_id = ?`,
    )
      .bind(org.id)
      .first<{ cnt: number }>();
    const errorLogs: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) => {
      errorLogs.push(args.map(String).join(" "));
    };
    try {
      const qcFail = await exports.default.fetch(
        `https://api.kumiro.test/v1/orgs/${org.id}/bots/quick-connect`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerSess.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            template_id: "muse",
            room_id: `room_${"f".repeat(32)}`,
          }),
        },
      );
      expect(qcFail.status).toBe(404);
    } finally {
      console.error = origErr;
    }
    const afterCount = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM employees WHERE org_id = ?`,
    )
      .bind(org.id)
      .first<{ cnt: number }>();
    expect(afterCount?.cnt).toBe(beforeCount?.cnt);
    expect(errorLogs.some((line) => line.includes("quick_connect_rollback"))).toBe(true);
    const rolledBackEmpId = errorLogs
      .map((line) => {
        try {
          return (JSON.parse(line) as { employee_id?: string }).employee_id;
        } catch {
          return undefined;
        }
      })
      .find(Boolean);
    expect(rolledBackEmpId).toMatch(/^emp_/);
    if (rolledBackEmpId) {
      const doCheck = await orgStub.describeActor({
        orgId: org.id,
        actorType: "employee",
        actorId: rolledBackEmpId,
      });
      expect(doCheck.decision).toBe("DENY");
    }

    // 5. LOW: Missing WEBHOOK_ENCRYPTION_KEY returns 503 WEBHOOK_ENCRYPTION_KEY_MISSING (not 500)
    const encHookId = `inh_${"7".repeat(32)}`;
    await env.DB.prepare(
      `INSERT INTO inbound_webhook_hooks (id, org_id, room_id, name, signing_secret, target_action, status, created_by, created_at)
       VALUES (?, ?, ?, 'Encrypted Hook', 'enc:v1:AAAA:BBBB', 'room.message', 'active', ?, ?)`,
    )
      .bind(encHookId, org.id, room.id, org.createdByUserId, now)
      .run();
    const missingKeyRes = await worker.fetch(
      new Request(`https://api.kumiro.test/v1/hooks/${encHookId}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-kumiro-signature-256": "t=1,v1=0" },
        body: JSON.stringify({ text: "hello" }),
      }),
      { ...env, V7_GATEWAY_ENABLED: "1", WEBHOOK_ENCRYPTION_KEY: "" } as Env,
      dummyCtx,
    );
    expect(missingKeyRes.status).toBe(503);
    expect(((await missingKeyRes.json()) as { error?: { code?: string } }).error?.code).toBe(
      "WEBHOOK_ENCRYPTION_KEY_MISSING",
    );

    // 6. LOW: Email OTP returns 503 OTP_DELIVERY_FAILED when webhook delivery fails
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("upstream error", { status: 502 })) as typeof fetch;
    try {
      const failOtpRes = await otpApp.request(
        "/auth/email-otp/request",
        {
          method: "POST",
          headers: { ...ipHeader(), "content-type": "application/json" },
          body: JSON.stringify({ email: "delivery-fail@example.invalid" }),
        },
        { ...otpEnv, EMAIL_OTP_WEBHOOK_URL: "https://mail.kumiro.test/send" },
      );
      expect(failOtpRes.status).toBe(503);
      expect(((await failOtpRes.json()) as { error?: { code?: string } }).error?.code).toBe(
        "OTP_DELIVERY_FAILED",
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
