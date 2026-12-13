import { env, exports } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import {
  generateSecureOtpCode,
  registerEmailOtpRoutes,
  setTestOtpDeliveryHook,
} from "../src/email-otp-route";
import { createStudio, organizationStub } from "./helpers";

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
  EMAIL_OTP_ENABLED: "1",
  EMAIL_OTP_HMAC_SECRET: "wave6-test-hmac-secret-0123456789abcdef0123456789",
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
          authorization: `Bearer ${bobPersonalSess.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from_org_id: memberPersonalOrg.id,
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
});
