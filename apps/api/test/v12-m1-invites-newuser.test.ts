import { sha256Hex } from "@ai-company/domain";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setTestOtpDeliveryHook } from "../src/email-otp-route";
import { COOKIE_SESSION_NAME, CSRF_COOKIE_NAME } from "../src/http-principal";
import worker from "../src/index";
import { acceptInviteForVerifiedUser } from "../src/members-route";
import { createStudio, organizationStub } from "./helpers";

// Synthetic fixtures only; zero secret-shaped literals and zero D1 shims.
const BASE_URL = "https://api.kumiro.dev";
const WEB_ORIGIN = "https://console.kumiro.dev";
const OAUTH_REDIRECT_BASE = "https://api.kumiro.dev";

let ipCounter = 40;
function nextIp(): string {
  const octet = (ipCounter++ % 210) + 1;
  return `198.51.100.${octet}`;
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function readSetCookie(headers: Headers, name: string): string | null {
  const list = headers.getSetCookie?.() ?? [];
  const hit = list.find((item) => item.startsWith(`${name}=`) && !item.includes("Max-Age=0"));
  if (!hit) return null;
  const raw = hit.slice(name.length + 1).split(";")[0] ?? "";
  return decodeURIComponent(raw);
}

function hasClearedCookie(headers: Headers, name: string): boolean {
  const list = headers.getSetCookie?.() ?? [];
  return list.some((item) => item.startsWith(`${name}=`) && item.includes("Max-Age=0"));
}

function makeEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    DB: env.DB,
    ORGANIZATION: env.ORGANIZATION,
    ENV: "test",
    WEB_ORIGIN,
    OAUTH_ENABLED: "1",
    OAUTH_REDIRECT_BASE,
    OAUTH_STATE_HMAC_KEY: "placeholder-newuser-invite-hmac-key-012345",
    GOOGLE_OAUTH_CLIENT_ID: "local-fixture.apps.example.test",
    GOOGLE_OAUTH_CLIENT_SECRET: "placeholder-google-client-secret",
    EMAIL_OTP_ENABLED: "1",
    EMAIL_OTP_HMAC_SECRET: "placeholder-newuser-otp-hmac-secret-012345",
    EMAIL_OTP_WEBHOOK_URL: "",
    W1_SECURITY_HARDENING_ENABLED: "1",
    V7_GATEWAY_ENABLED: "1",
    BILLING_ENABLED: "0",
    W7_ENTITLEMENTS_V2_ENABLED: "0",
    W7_TEAM_RBAC_V2_ENABLED: "0",
    ...overrides,
  } as unknown as Env;
}

async function callApi(path: string, init: RequestInit, testEnv: Env): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("cf-connecting-ip")) {
    headers.set("cf-connecting-ip", nextIp());
  }
  const ctx = createExecutionContext();
  return worker.fetch(new Request(`${BASE_URL}${path}`, { ...init, headers }), testEnv, ctx);
}

async function issueBearer(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (issued.decision !== "ALLOW" || !issued.token) {
    throw new Error(`Could not issue session: ${issued.reason}`);
  }
  return issued.token;
}

async function createInvite(
  testEnv: Env,
  orgId: string,
  ownerBearer: string,
  email: string,
  role: "owner" | "admin" | "member" | "viewer" = "member",
): Promise<{ inviteId: string; rawToken: string }> {
  const res = await callApi(
    `/v1/orgs/${orgId}/invites`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerBearer}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ email, role }),
    },
    testEnv,
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as { invite_id: string; invite_token: string };
  return { inviteId: body.invite_id, rawToken: body.invite_token };
}

async function memberCount(testEnv: Env, orgId: string, ownerBearer: string): Promise<number> {
  const res = await callApi(
    `/v1/orgs/${orgId}/members`,
    { headers: { authorization: `Bearer ${ownerBearer}` } },
    testEnv,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { members: unknown[] };
  return body.members.length;
}

async function requestOtp(
  testEnv: Env,
  email: string,
  purpose: "login" | "invite_accept" = "invite_accept",
): Promise<{ challengeId: string; code: string }> {
  let captured = "";
  setTestOtpDeliveryHook((payload) => {
    captured = payload.code;
  });
  const res = await callApi(
    "/auth/email-otp/request",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, purpose }),
    },
    testEnv,
  );
  expect(res.status).toBe(201);
  expect(captured).toMatch(/^[0-9]{6}$/);
  const body = (await res.json()) as { challenge_id: string };
  return { challengeId: body.challenge_id, code: captured };
}

async function runGoogleOAuthCallback(
  testEnv: Env,
  subject: string,
  email: string,
  name: string,
  bff = false,
): Promise<{ pendingCookie: string; location: URL }> {
  const extra: Record<string, string> = bff
    ? { "x-kumiro-bff": "1", "x-forwarded-host": "console.kumiro.dev" }
    : {};
  const started = await callApi(
    `/oauth/google/start?return_to=${encodeURIComponent(`${WEB_ORIGIN}/app/auth/callback`)}`,
    { headers: extra },
    testEnv,
  );
  expect(started.status).toBe(302);
  const authUrl = new URL(started.headers.get("location")!);
  const state = authUrl.searchParams.get("state")!;
  const tx = readSetCookie(started.headers, "oauth_tx")!;
  expect(tx).toBeTruthy();

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://oauth2.googleapis.com/token") {
      return Response.json({ access_token: "placeholder-google-access" });
    }
    if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
      return Response.json({ sub: subject, email, email_verified: true, name });
    }
    throw new Error(`Unexpected outbound fetch: ${url}`);
  });

  const callbackRes = await callApi(
    `/oauth/google/callback?code=local-code&state=${encodeURIComponent(state)}`,
    { headers: { ...extra, cookie: `oauth_tx=${encodeURIComponent(tx)}` } },
    testEnv,
  );
  vi.restoreAllMocks();
  expect(callbackRes.status).toBe(302);
  const pendingCookie = readSetCookie(callbackRes.headers, "oauth_pending_google")!;
  expect(pendingCookie).toBeTruthy();
  return { pendingCookie, location: new URL(callbackRes.headers.get("location")!) };
}

async function seedTeamSub(orgId: string, userId: string, seats: number): Promise<void> {
  const nowIso = new Date().toISOString();
  const futureIso = new Date(Date.now() + 30 * 86_400_000).toISOString();
  await env.DB.prepare(
    `INSERT INTO billing_subscriptions (
       dodo_subscription_id, user_id, org_id, plan_code, plan_tier, billing_interval,
       provider_status, entitlement_status, status, seats, seat_quantity,
       current_period_end, created_at, updated_at
     ) VALUES (?, ?, ?, 'team_yearly', 'team', 'yearly', 'active', 'active', 'active', ?, ?, ?, ?, ?)`,
  )
    .bind(`sub_newuser_${randomHex(8)}`, userId, orgId, seats, seats, futureIso, nowIso, nowIso)
    .run();
}

afterEach(() => {
  setTestOtpDeliveryHook(null);
  vi.restoreAllMocks();
});

describe("M1 T022: brand-new zero-workspace user invite acceptance (real D1 FK)", () => {
  it("enforces real D1 FK constraints on human_cookie_sessions.org_id", async () => {
    const fk = await env.DB.prepare("PRAGMA foreign_keys").first<{ foreign_keys: number }>();
    expect(fk?.foreign_keys).toBe(1);
    const { org } = await createStudio("FK Check Org");
    await expect(
      env.DB.prepare(
        `INSERT INTO human_cookie_sessions (
           session_id, org_id, user_id, csrf_token_hash, created_at, revoked_at
         ) VALUES (?, '', ?, ?, ?, NULL)`,
      )
        .bind(randomHex(32), org.createdByUserId, randomHex(32), new Date().toISOString())
        .run(),
    ).rejects.toThrow(/FOREIGN KEY/i);
  });

  it("lets a brand-new 0-workspace user accept an email-bound invite via POST /auth/email-otp/verify", async () => {
    const testEnv = makeEnv();
    const { org } = await createStudio("OTP Invite Org");
    const ownerBearer = await issueBearer(org.id, org.createdByUserId);
    expect(await memberCount(testEnv, org.id, ownerBearer)).toBe(1);

    const inviteeEmail = `new-otp-${randomHex(4)}@example.invalid`;
    const { inviteId, rawToken } = await createInvite(
      testEnv,
      org.id,
      ownerBearer,
      inviteeEmail.toUpperCase(),
      "member",
    );

    const { challengeId, code } = await requestOtp(testEnv, inviteeEmail, "invite_accept");
    const verifyRes = await callApi(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challenge_id: challengeId,
          email: inviteeEmail,
          code,
          invite_token: rawToken,
        }),
      },
      testEnv,
    );
    expect(verifyRes.status).toBe(200);
    const verified = (await verifyRes.json()) as {
      user_id: string;
      email: string;
      workspaces: Array<{ id: string; role: string }>;
      session: { workspace_id: string; session_id: string } | null;
      totp_required: boolean;
    };
    expect(verified.email).toBe(inviteeEmail);
    expect(verified.totp_required).toBe(false);
    expect(verified.session?.workspace_id).toBe(org.id);
    expect(verified.workspaces.some((w) => w.id === org.id && w.role === "member")).toBe(true);

    const sessionCookie = readSetCookie(verifyRes.headers, COOKIE_SESSION_NAME);
    const csrfCookie = readSetCookie(verifyRes.headers, CSRF_COOKIE_NAME);
    expect(sessionCookie).toBeTruthy();
    expect(csrfCookie).toBeTruthy();

    const cookieRow = await env.DB.prepare(
      `SELECT org_id, user_id, revoked_at FROM human_cookie_sessions WHERE session_id = ?`,
    )
      .bind(await sha256Hex(sessionCookie!))
      .first<{ org_id: string; user_id: string; revoked_at: string | null }>();
    expect(cookieRow).toEqual({ org_id: org.id, user_id: verified.user_id, revoked_at: null });

    const inviteRow = await env.DB.prepare(
      `SELECT status, accepted_by_user_id, accepted_at FROM organization_human_invites WHERE id = ?`,
    )
      .bind(inviteId)
      .first<{ status: string; accepted_by_user_id: string | null; accepted_at: string | null }>();
    expect(inviteRow?.status).toBe("accepted");
    expect(inviteRow?.accepted_by_user_id).toBe(verified.user_id);
    expect(inviteRow?.accepted_at).toBeTruthy();

    expect(await memberCount(testEnv, org.id, ownerBearer)).toBe(2);

    const meRes = await callApi(
      "/auth/me",
      { headers: { cookie: `${COOKIE_SESSION_NAME}=${sessionCookie}` } },
      testEnv,
    );
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as { org_id: string; user: { id: string; email: string } };
    expect(me.org_id).toBe(org.id);
    expect(me.user.id).toBe(verified.user_id);
    expect(me.user.email).toBe(inviteeEmail);
  });

  it("lets a brand-new 0-workspace user accept an invite via POST /oauth/google/accept-invite without hitting oauth_workspace_links_owner", async () => {
    const testEnv = makeEnv();
    const { org } = await createStudio("Google Invite Org");
    const ownerBearer = await issueBearer(org.id, org.createdByUserId);
    expect(await memberCount(testEnv, org.id, ownerBearer)).toBe(1);

    // 1. Standard invited member with terms consent in BFF mode.
    const memberEmail = `new-goog-${randomHex(4)}@example.invalid`;
    const memberInvite = await createInvite(testEnv, org.id, ownerBearer, memberEmail, "member");
    const cb = await runGoogleOAuthCallback(
      testEnv,
      `goog-sub-${randomHex(6)}`,
      memberEmail,
      "New Google Member",
      true,
    );
    expect(cb.location.searchParams.get("oauth")).toBe("ready");

    const wsRes = await callApi(
      "/oauth/google/workspaces",
      { headers: { cookie: `oauth_pending_google=${cb.pendingCookie}`, "x-kumiro-bff": "1" } },
      testEnv,
    );
    expect(wsRes.status).toBe(200);
    expect(((await wsRes.json()) as { workspaces: unknown[] }).workspaces).toEqual([]);

    const pendingTokenDigest = await sha256Hex(cb.pendingCookie);
    const staleClaimId = `stale-${randomHex(12)}`;
    const claimedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    const claimNow = new Date().toISOString();
    const staleClaim = await env.DB.prepare(
      `UPDATE oauth_pending_logins SET claimed_at = ?, claim_id = ?
       WHERE token_digest = ? AND consumed_at IS NULL AND expires_at > ?`,
    )
      .bind(claimedAt, staleClaimId, pendingTokenDigest, claimNow)
      .run();
    expect(staleClaim.meta.changes).toBe(1);

    const sendAcceptInvite = () =>
      callApi(
        "/oauth/google/accept-invite",
        {
          method: "POST",
          headers: {
            cookie: `oauth_pending_google=${cb.pendingCookie}`,
            origin: WEB_ORIGIN,
            "x-kumiro-bff": "1",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            invite_token: memberInvite.rawToken,
            source: "signup",
            terms_accepted: true,
            terms_version: "2026-12-17",
            privacy_version: "2026-12-17",
          }),
        },
        testEnv,
      );
    const concurrentAccepts = await Promise.all([sendAcceptInvite(), sendAcceptInvite()]);
    expect(concurrentAccepts.map((res) => res.status).sort((a, b) => a - b)).toEqual([200, 401]);
    const acceptRes = concurrentAccepts.find((res) => res.status === 200)!;
    expect(acceptRes.status).toBe(200);
    const accepted = (await acceptRes.json()) as {
      workspace: { id: string; name: string };
      workspace_id: string;
      role: string;
      token: string;
      token_type: string;
      auth_mode?: string;
    };
    expect(accepted).toMatchObject({
      workspace: { id: org.id, name: "Google Invite Org" },
      workspace_id: org.id,
      role: "member",
      token: "",
      token_type: "Cookie",
      auth_mode: "cookie",
    });

    const sessionCookie = readSetCookie(acceptRes.headers, COOKIE_SESSION_NAME);
    const csrfCookie = readSetCookie(acceptRes.headers, CSRF_COOKIE_NAME);
    expect(sessionCookie).toBeTruthy();
    expect(csrfCookie).toBeTruthy();
    expect(hasClearedCookie(acceptRes.headers, "oauth_pending_google")).toBe(true);

    const cookieRow = await env.DB.prepare(
      `SELECT org_id, user_id, revoked_at FROM human_cookie_sessions WHERE session_id = ?`,
    )
      .bind(await sha256Hex(sessionCookie!))
      .first<{ org_id: string; user_id: string; revoked_at: string | null }>();
    expect(cookieRow?.org_id).toBe(org.id);
    expect(cookieRow?.revoked_at).toBeNull();
    const joinedUserId = cookieRow!.user_id;

    // Pending login row was consumed.
    const pendingRow = await env.DB.prepare(
      `SELECT consumed_at, oauth_identity_id, claimed_at, claim_id
       FROM oauth_pending_logins WHERE token_digest = ?`,
    )
      .bind(await sha256Hex(cb.pendingCookie))
      .first<{
        consumed_at: string | null;
        oauth_identity_id: string;
        claimed_at: string | null;
        claim_id: string | null;
      }>();
    expect(pendingRow?.consumed_at).toBeTruthy();
    expect(pendingRow?.claimed_at).toBeNull();
    expect(pendingRow?.claim_id).toBeNull();

    const staleOwnerConsume = await env.DB.prepare(
      `UPDATE oauth_pending_logins SET consumed_at = ?, claimed_at = NULL, claim_id = NULL
       WHERE token_digest = ? AND claim_id = ? AND consumed_at IS NULL AND expires_at > ?`,
    )
      .bind(new Date().toISOString(), pendingTokenDigest, staleClaimId, new Date().toISOString())
      .run();
    expect(staleOwnerConsume.meta.changes).toBe(0);

    // Non-owner did not write into oauth_workspace_links.
    const linkCount = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM oauth_workspace_links WHERE oauth_identity_id = ?`,
    )
      .bind(pendingRow!.oauth_identity_id)
      .first<{ cnt: number }>();
    expect(linkCount?.cnt).toBe(0);

    // Legal consent recorded against the joined org and human_users updated.
    const consentRow = await env.DB.prepare(
      `SELECT org_id, terms_version, privacy_version, source FROM user_legal_consents WHERE user_id = ?`,
    )
      .bind(joinedUserId)
      .first<{ org_id: string; terms_version: string; privacy_version: string; source: string }>();
    expect(consentRow).toEqual({
      org_id: org.id,
      terms_version: "2026-12-17",
      privacy_version: "2026-12-17",
      source: "signup",
    });
    const userRow = await env.DB.prepare(
      `SELECT terms_version, privacy_version, consented_at FROM human_users WHERE id = ?`,
    )
      .bind(joinedUserId)
      .first<{
        terms_version: string | null;
        privacy_version: string | null;
        consented_at: string | null;
      }>();
    expect(userRow?.terms_version).toBe("2026-12-17");
    expect(userRow?.privacy_version).toBe("2026-12-17");
    expect(userRow?.consented_at).toBeTruthy();

    expect(await memberCount(testEnv, org.id, ownerBearer)).toBe(2);

    const meRes = await callApi(
      "/auth/me",
      { headers: { cookie: `${COOKIE_SESSION_NAME}=${sessionCookie}` } },
      testEnv,
    );
    expect(meRes.status).toBe(200);
    expect(((await meRes.json()) as { org_id: string }).org_id).toBe(org.id);

    // 2. Non-creator invited with role='owner' also skips oauth_workspace_links_owner trigger.
    const coOwnerEmail = `coowner-goog-${randomHex(4)}@example.invalid`;
    const coOwnerInvite = await createInvite(testEnv, org.id, ownerBearer, coOwnerEmail, "owner");
    const cbOwner = await runGoogleOAuthCallback(
      testEnv,
      `goog-sub-${randomHex(6)}`,
      coOwnerEmail,
      "Invited Co-Owner",
      false,
    );
    const acceptOwnerRes = await callApi(
      "/oauth/google/accept-invite",
      {
        method: "POST",
        headers: {
          cookie: `oauth_pending_google=${cbOwner.pendingCookie}`,
          origin: WEB_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ invite_token: coOwnerInvite.rawToken }),
      },
      testEnv,
    );
    expect(acceptOwnerRes.status).toBe(200);
    expect(readSetCookie(acceptOwnerRes.headers, COOKIE_SESSION_NAME)).toBeTruthy();
    expect(await memberCount(testEnv, org.id, ownerBearer)).toBe(3);
  });

  it("does not consume an invite or upsert membership when its OAuth claim has been taken over", async () => {
    const testEnv = makeEnv();
    const { org } = await createStudio("Stale Claim Invite Org");
    const ownerBearer = await issueBearer(org.id, org.createdByUserId);
    const inviteeEmail = `stale-owner-${randomHex(4)}@example.invalid`;
    const { inviteId, rawToken } = await createInvite(
      testEnv,
      org.id,
      ownerBearer,
      inviteeEmail,
      "member",
    );
    const callback = await runGoogleOAuthCallback(
      testEnv,
      `goog-stale-${randomHex(6)}`,
      inviteeEmail,
      "Stale Claim Invitee",
    );
    const tokenDigest = await sha256Hex(callback.pendingCookie);
    const pending = await env.DB.prepare(
      `SELECT user_id FROM oauth_pending_logins WHERE token_digest = ?`,
    )
      .bind(tokenDigest)
      .first<{ user_id: string }>();
    expect(pending?.user_id).toBeTruthy();

    const currentOwnerId = `owner-${randomHex(12)}`;
    const takeover = await env.DB.prepare(
      `UPDATE oauth_pending_logins SET claimed_at = ?, claim_id = ?
       WHERE token_digest = ? AND consumed_at IS NULL AND expires_at > ?`,
    )
      .bind(new Date().toISOString(), currentOwnerId, tokenDigest, new Date().toISOString())
      .run();
    expect(takeover.meta.changes).toBe(1);

    const result = await acceptInviteForVerifiedUser(env, {
      rawToken,
      userId: pending!.user_id,
      verifiedEmail: inviteeEmail,
      requestId: "req_stale_claim_fixture",
      pendingClaim: { tokenDigest, claimId: `stale-${randomHex(12)}` },
    });
    expect(result).toMatchObject({
      ok: false,
      status: 401,
      code: "OAUTH_SESSION_REQUIRED",
    });

    const invite = await env.DB.prepare(
      `SELECT status, accepted_by_user_id FROM organization_human_invites WHERE id = ?`,
    )
      .bind(inviteId)
      .first<{ status: string; accepted_by_user_id: string | null }>();
    expect(invite).toEqual({ status: "pending", accepted_by_user_id: null });
    expect(await memberCount(testEnv, org.id, ownerBearer)).toBe(1);
  });

  it("rejects wrong email (403), unknown/expired/replayed invite (404/410), and seat cap (402) with no session cookie", async () => {
    const testEnv = makeEnv();
    const { store, org } = await createStudio("Rejections Org");
    const ownerBearer = await issueBearer(org.id, org.createdByUserId);

    const countCookieSessionsForEmail = async (email: string): Promise<number> => {
      const row = await env.DB.prepare(
        `SELECT COUNT(*) AS cnt
         FROM human_cookie_sessions h
         WHERE h.user_id IN (
           SELECT user_id FROM email_verified_identities WHERE lower(email) = lower(?)
           UNION
           SELECT user_id FROM oauth_identities WHERE lower(email) = lower(?)
         )`,
      )
        .bind(email, email)
        .first<{ cnt: number }>();
      return Number(row?.cnt ?? 0);
    };

    const targetEmail = `intended-${randomHex(4)}@example.invalid`;
    const validInvite = await createInvite(testEnv, org.id, ownerBearer, targetEmail, "member");
    const expiredInvite = await createInvite(
      testEnv,
      org.id,
      ownerBearer,
      `exp-${randomHex(4)}@example.invalid`,
      "member",
    );
    await env.DB.prepare(`UPDATE organization_human_invites SET expires_at = ? WHERE id = ?`)
      .bind(new Date(Date.now() - 60_000).toISOString(), expiredInvite.inviteId)
      .run();

    const unknownToken = `kmr_inv_${"e".repeat(48)}`;
    const wrongOtpEmail = `wrong-otp-${randomHex(4)}@example.invalid`;
    const wrongGoogEmail = `wrong-goog-${randomHex(4)}@example.invalid`;

    // Missing pending cookie (401) and missing Origin (403) on OAuth accept-invite.
    const noPending = await callApi(
      "/oauth/google/accept-invite",
      {
        method: "POST",
        headers: { origin: WEB_ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ invite_token: validInvite.rawToken }),
      },
      testEnv,
    );
    expect(noPending.status).toBe(401);
    expect(readSetCookie(noPending.headers, COOKIE_SESSION_NAME)).toBeNull();

    const googCb = await runGoogleOAuthCallback(
      testEnv,
      `goog-wrong-${randomHex(6)}`,
      wrongGoogEmail,
      "Wrong Google",
    );
    const noOrigin = await callApi(
      "/oauth/google/accept-invite",
      {
        method: "POST",
        headers: {
          cookie: `oauth_pending_google=${googCb.pendingCookie}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ invite_token: validInvite.rawToken }),
      },
      testEnv,
    );
    expect(noOrigin.status).toBe(403);
    expect(readSetCookie(noOrigin.headers, COOKIE_SESSION_NAME)).toBeNull();

    // Wrong email -> 403 (both OTP and OAuth), no session cookie, pending stays unconsumed.
    const otpWrong = await requestOtp(testEnv, wrongOtpEmail);
    const otpWrongRes = await callApi(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challenge_id: otpWrong.challengeId,
          email: wrongOtpEmail,
          code: otpWrong.code,
          invite_token: validInvite.rawToken,
        }),
      },
      testEnv,
    );
    expect(otpWrongRes.status).toBe(403);
    expect(readSetCookie(otpWrongRes.headers, COOKIE_SESSION_NAME)).toBeNull();

    const googWrongRes = await callApi(
      "/oauth/google/accept-invite",
      {
        method: "POST",
        headers: {
          cookie: `oauth_pending_google=${googCb.pendingCookie}`,
          origin: WEB_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ invite_token: validInvite.rawToken }),
      },
      testEnv,
    );
    expect(googWrongRes.status).toBe(403);
    expect(readSetCookie(googWrongRes.headers, COOKIE_SESSION_NAME)).toBeNull();
    expect(hasClearedCookie(googWrongRes.headers, "oauth_pending_google")).toBe(false);

    // Unknown token -> 404 (both OTP and OAuth).
    const otpUnknown = await requestOtp(testEnv, wrongOtpEmail);
    const otpUnknownRes = await callApi(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challenge_id: otpUnknown.challengeId,
          email: wrongOtpEmail,
          code: otpUnknown.code,
          invite_token: unknownToken,
        }),
      },
      testEnv,
    );
    expect(otpUnknownRes.status).toBe(404);
    expect(readSetCookie(otpUnknownRes.headers, COOKIE_SESSION_NAME)).toBeNull();

    const googUnknownRes = await callApi(
      "/oauth/google/accept-invite",
      {
        method: "POST",
        headers: {
          cookie: `oauth_pending_google=${googCb.pendingCookie}`,
          origin: WEB_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ invite_token: unknownToken }),
      },
      testEnv,
    );
    expect(googUnknownRes.status).toBe(404);
    expect(readSetCookie(googUnknownRes.headers, COOKIE_SESSION_NAME)).toBeNull();

    // Expired invite -> 410 (both OTP and OAuth).
    const otpExpired = await requestOtp(testEnv, wrongOtpEmail);
    const otpExpiredRes = await callApi(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challenge_id: otpExpired.challengeId,
          email: wrongOtpEmail,
          code: otpExpired.code,
          invite_token: expiredInvite.rawToken,
        }),
      },
      testEnv,
    );
    expect(otpExpiredRes.status).toBe(410);
    expect(readSetCookie(otpExpiredRes.headers, COOKIE_SESSION_NAME)).toBeNull();

    const googExpiredRes = await callApi(
      "/oauth/google/accept-invite",
      {
        method: "POST",
        headers: {
          cookie: `oauth_pending_google=${googCb.pendingCookie}`,
          origin: WEB_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ invite_token: expiredInvite.rawToken }),
      },
      testEnv,
    );
    expect(googExpiredRes.status).toBe(410);
    expect(readSetCookie(googExpiredRes.headers, COOKIE_SESSION_NAME)).toBeNull();

    // Consume validInvite once, then replay -> 410 (both OTP and OAuth).
    const targetOtp = await requestOtp(testEnv, targetEmail);
    const firstAccept = await callApi(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challenge_id: targetOtp.challengeId,
          email: targetEmail,
          code: targetOtp.code,
          invite_token: validInvite.rawToken,
        }),
      },
      testEnv,
    );
    expect(firstAccept.status).toBe(200);

    const replayOtp = await requestOtp(testEnv, wrongOtpEmail);
    const replayOtpRes = await callApi(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challenge_id: replayOtp.challengeId,
          email: wrongOtpEmail,
          code: replayOtp.code,
          invite_token: validInvite.rawToken,
        }),
      },
      testEnv,
    );
    expect(replayOtpRes.status).toBe(410);
    expect(readSetCookie(replayOtpRes.headers, COOKIE_SESSION_NAME)).toBeNull();

    const replayGoogRes = await callApi(
      "/oauth/google/accept-invite",
      {
        method: "POST",
        headers: {
          cookie: `oauth_pending_google=${googCb.pendingCookie}`,
          origin: WEB_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ invite_token: validInvite.rawToken }),
      },
      testEnv,
    );
    expect(replayGoogRes.status).toBe(410);
    expect(readSetCookie(replayGoogRes.headers, COOKIE_SESSION_NAME)).toBeNull();

    expect(await countCookieSessionsForEmail(wrongOtpEmail)).toBe(0);
    expect(await countCookieSessionsForEmail(wrongGoogEmail)).toBe(0);

    // Seat cap exceeded -> 402 (both OTP and OAuth), no session cookie, invite stays pending.
    const billedEnv = makeEnv({ BILLING_ENABLED: "1" });
    const { org: cappedOrg } = await createStudio("Capped Org");
    const cappedBearer = await issueBearer(cappedOrg.id, cappedOrg.createdByUserId);
    await seedTeamSub(cappedOrg.id, cappedOrg.createdByUserId, 2);

    const cappedOtpEmail = `cap-otp-${randomHex(4)}@example.invalid`;
    const cappedOtpInvite = await createInvite(
      billedEnv,
      cappedOrg.id,
      cappedBearer,
      cappedOtpEmail,
      "member",
    );
    // Fill the second seat before the invitee accepts (now 2 active members + 2 seat limit).
    const filler = await store.createHumanUser({ displayName: "Seat Filler" });
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO organization_human_memberships
         (id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, 'member', 'active', ?, ?, ?)`,
    )
      .bind(
        `hmem_${randomHex(16)}`,
        cappedOrg.id,
        filler.id,
        cappedOrg.createdByUserId,
        nowIso,
        nowIso,
      )
      .run();

    const capOtp = await requestOtp(billedEnv, cappedOtpEmail);
    const capOtpRes = await callApi(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challenge_id: capOtp.challengeId,
          email: cappedOtpEmail,
          code: capOtp.code,
          invite_token: cappedOtpInvite.rawToken,
        }),
      },
      billedEnv,
    );
    expect(capOtpRes.status).toBe(402);
    expect(readSetCookie(capOtpRes.headers, COOKIE_SESSION_NAME)).toBeNull();
    expect(await countCookieSessionsForEmail(cappedOtpEmail)).toBe(0);

    const capGoogEmail = `cap-goog-${randomHex(4)}@example.invalid`;
    // Create a pending invite on a 1-seat Free org directly via unbilledEnv, then enforce on accept.
    const capGoogInvite = await createInvite(
      testEnv,
      cappedOrg.id,
      cappedBearer,
      capGoogEmail,
      "member",
    );
    const capGoogCb = await runGoogleOAuthCallback(
      billedEnv,
      `goog-cap-${randomHex(6)}`,
      capGoogEmail,
      "Capped Google",
    );
    const capGoogRes = await callApi(
      "/oauth/google/accept-invite",
      {
        method: "POST",
        headers: {
          cookie: `oauth_pending_google=${capGoogCb.pendingCookie}`,
          origin: WEB_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ invite_token: capGoogInvite.rawToken }),
      },
      billedEnv,
    );
    expect(capGoogRes.status).toBe(402);
    expect(readSetCookie(capGoogRes.headers, COOKIE_SESSION_NAME)).toBeNull();
    expect(await countCookieSessionsForEmail(capGoogEmail)).toBe(0);

    const stillPending = await env.DB.prepare(
      `SELECT status FROM organization_human_invites WHERE id = ?`,
    )
      .bind(capGoogInvite.inviteId)
      .first<{ status: string }>();
    expect(stillPending?.status).toBe("pending");
  });
});
