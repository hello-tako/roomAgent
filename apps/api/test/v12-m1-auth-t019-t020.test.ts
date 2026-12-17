import { env } from "cloudflare:workers";
import { createId, sha256Hex } from "@ai-company/domain";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assetSurface } from "../../../packages/domain/src/asset-surface";
import {
  COOKIE_SESSION_NAME,
  CSRF_COOKIE_NAME,
  extractCookieSessionToken,
  extractCsrfCookieToken,
  resolveHumanCookieSession,
  verifyDoubleSubmitCsrf,
} from "../src/http-principal";
import { registerOAuthRoutes } from "../src/oauth-route";
import { base32Decode, generateTotpCode, registerW1SecurityRoutes } from "../src/w1-security";
import { createStudio, organizationStub } from "./helpers";

// Synthetic fixtures only; zero secret-shaped literals.
const WEB = "https://console.kumiro.dev";
const baseEnv = {
  ...env,
  DB: env.DB,
  ORGANIZATION: env.ORGANIZATION,
  ENV: "test",
  OAUTH_ENABLED: "1",
  W1_SECURITY_HARDENING_ENABLED: "1",
  OAUTH_REDIRECT_BASE: "https://api-staging.kumiro.dev",
  OAUTH_STATE_HMAC_KEY: "local-test-hmac-key-0123456789abcdef",
  GITHUB_OAUTH_CLIENT_ID: "Iv1.localfixture",
  GITHUB_OAUTH_CLIENT_SECRET: "placeholder-fixture-secret",
  GOOGLE_OAUTH_CLIENT_ID: "local-fixture.apps.example.test",
  GOOGLE_OAUTH_CLIENT_SECRET: "placeholder-fixture-secret",
  TOTP_ENCRYPTION_KEY: "placeholder-totp-key-0123456789",
  WEB_ORIGIN: WEB,
};

const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
app.use("*", async (c, next) => {
  c.set("requestId", "req_test_t019_t020");
  await next();
});
registerOAuthRoutes(app);
registerW1SecurityRoutes(app);

afterEach(() => vi.restoreAllMocks());

let ipSeq = 10;
const ipHeaders = (extra: Record<string, string> = {}) => ({
  "cf-connecting-ip": `198.51.100.${(ipSeq++ % 220) + 1}`,
  ...extra,
});

function readSetCookie(headers: Headers, name: string): string | null {
  const list = headers.getSetCookie?.() ?? [];
  const hit = list.find((c) => c.startsWith(`${name}=`) && !c.includes("Max-Age=0"));
  if (!hit) return null;
  const raw = hit.slice(name.length + 1).split(";")[0] ?? "";
  return decodeURIComponent(raw);
}

function mockProvider(provider: "github" | "google", subject: string, email: string, name: string) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (provider === "github") {
      if (url === "https://github.com/login/oauth/access_token") {
        return Response.json({ access_token: "placeholder-gho" });
      }
      if (url === "https://api.github.com/user") {
        return Response.json({ id: subject, login: "fixture-user", name });
      }
      if (url === "https://api.github.com/user/emails") {
        return Response.json([{ email, verified: true, primary: true }]);
      }
    } else {
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: "placeholder-goog" });
      }
      if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
        return Response.json({ sub: subject, email, email_verified: true, name });
      }
    }
    throw new Error(`Unexpected outbound fetch: ${url}`);
  });
}

async function runOAuthCallback(
  provider: "github" | "google",
  subject: string,
  email: string,
  name = "Fixture Member",
  envOverride: object = baseEnv,
  bff = false,
): Promise<{ pending: string; location: URL; setCookies: string[] }> {
  const extra: Record<string, string> = bff
    ? { "x-kumiro-bff": "1", "x-forwarded-host": "console.kumiro.dev" }
    : {};
  const started = await app.request(
    `/oauth/${provider}/start?return_to=${encodeURIComponent(`${WEB}/app/auth/callback`)}`,
    { headers: ipHeaders(extra) },
    envOverride,
  );
  expect(started.status).toBe(302);
  const authUrl = new URL(started.headers.get("location")!);
  const state = authUrl.searchParams.get("state")!;
  const tx = readSetCookie(started.headers, "oauth_tx")!;
  expect(tx).toBeTruthy();

  mockProvider(provider, subject, email, name);
  const back = await app.request(
    `/oauth/${provider}/callback?code=local-code&state=${encodeURIComponent(state)}`,
    { headers: ipHeaders({ ...extra, cookie: `oauth_tx=${encodeURIComponent(tx)}` }) },
    envOverride,
  );
  vi.restoreAllMocks();
  expect(back.status).toBe(302);
  return {
    pending: readSetCookie(back.headers, `oauth_pending_${provider}`)!,
    location: new URL(back.headers.get("location")!),
    setCookies: back.headers.getSetCookie(),
  };
}

describe("M1 T019/T020 — Unified Cookie Auth, family_id, BFF Proxy & OAuth T020", () => {
  it("L3 rejects legacy kumiro_session and kumiro_csrf cookies without __Host- prefix", async () => {
    const { org } = await createStudio("L3 Legacy Cookie Org");
    const rawSess = `cses_${"a".repeat(48)}`;
    const rawCsrf = `csrf_${"b".repeat(48)}`;
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO human_cookie_sessions (session_id, org_id, user_id, csrf_token_hash, created_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    )
      .bind(await sha256Hex(rawSess), org.id, org.createdByUserId, await sha256Hex(rawCsrf), nowIso)
      .run();

    expect(extractCookieSessionToken(`kumiro_session=${rawSess}`)).toBeNull();
    expect(extractCsrfCookieToken(`kumiro_csrf=${rawCsrf}`)).toBeNull();
    expect(verifyDoubleSubmitCsrf(`kumiro_csrf=${rawCsrf}`, rawCsrf)).toBe(false);

    const denied = await resolveHumanCookieSession(baseEnv as Env, org.id, {
      cookieHeader: `kumiro_session=${rawSess}; kumiro_csrf=${rawCsrf}`,
      method: "GET",
    });
    expect(denied.decision).toBe("DENY");

    const allowed = await resolveHumanCookieSession(baseEnv as Env, org.id, {
      cookieHeader: `${COOKIE_SESSION_NAME}=${rawSess}; ${CSRF_COOKIE_NAME}=${rawCsrf}`,
      method: "GET",
    });
    expect(allowed.decision).toBe("ALLOW");
    expect(allowed.actorId).toBe(org.createdByUserId);
  });

  it("shows invited team workspace in OAuth workspaces and lets active member start a session", async () => {
    const { org: teamOrg } = await createStudio("Invited Team Org");
    const memberEmail = "invited-member@example.invalid";
    const memberSub = "gh-invited-9001";

    // Create the member user first via OAuth callback (no workspace yet).
    const first = await runOAuthCallback("github", memberSub, memberEmail, "Invited Alice");
    expect(first.location.searchParams.get("oauth")).toBe("ready");
    const identity = await env.DB.prepare(
      `SELECT user_id FROM oauth_identities WHERE provider = 'github' AND provider_subject = ?`,
    )
      .bind(memberSub)
      .first<{ user_id: string }>();
    expect(identity?.user_id).toBeTruthy();

    // Invite/add as active member (NOT created_by_user_id).
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO organization_human_memberships (id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, 'member', 'active', ?, ?, ?)`,
    )
      .bind(
        `hmem_${crypto.randomUUID().replaceAll("-", "")}`,
        teamOrg.id,
        identity!.user_id,
        teamOrg.createdByUserId,
        nowIso,
        nowIso,
      )
      .run();

    const wsRes = await app.request(
      "/oauth/github/workspaces",
      { headers: ipHeaders({ cookie: `oauth_pending_github=${first.pending}` }) },
      baseEnv,
    );
    expect(wsRes.status).toBe(200);
    const wsJson = (await wsRes.json()) as {
      workspaces: Array<{ id: string; role: string }>;
      can_create: boolean;
    };
    expect(wsJson.workspaces.some((w) => w.id === teamOrg.id && w.role === "member")).toBe(true);
    expect(wsJson.can_create).toBe(true);

    // Member can open a session on the invited workspace.
    const sessRes = await app.request(
      "/oauth/github/session",
      {
        method: "POST",
        headers: ipHeaders({
          cookie: `oauth_pending_github=${first.pending}`,
          origin: WEB,
          "content-type": "application/json",
        }),
        body: JSON.stringify({ workspace_id: teamOrg.id }),
      },
      baseEnv,
    );
    expect(sessRes.status).toBe(201);
    const sessJson = (await sessRes.json()) as { workspace_id: string; token: string };
    expect(sessJson.workspace_id).toBe(teamOrg.id);
    expect(sessJson.token).toMatch(/^hum_[0-9a-f]{64}$/);
  });

  it("reuses the same human_users.id when Google/GitHub matches email_verified_identities", async () => {
    const otpUserId = createId("usr");
    const email = "otp-then-google@example.invalid";
    const nowIso = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO human_users (id, display_name, created_at) VALUES (?, ?, ?)`,
      ).bind(otpUserId, "OTP User", nowIso),
      env.DB.prepare(
        `INSERT INTO email_verified_identities (email, user_id, verified_at, last_login_at) VALUES (?, ?, ?, ?)`,
      ).bind(email, otpUserId, nowIso, nowIso),
    ]);

    const back = await runOAuthCallback("google", "goog-sub-otp-77", email, "OTP User");
    expect(back.location.searchParams.get("oauth")).toBe("ready");

    const linked = await env.DB.prepare(
      `SELECT user_id FROM oauth_identities WHERE provider = 'google' AND provider_subject = 'goog-sub-otp-77'`,
    ).first<{ user_id: string }>();
    expect(linked?.user_id).toBe(otpUserId);

    const userCount = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM human_users WHERE id = ?`)
      .bind(otpUserId)
      .first<{ cnt: number }>();
    expect(userCount?.cnt).toBe(1);
  });

  it("omits raw token in BFF mode, sets __Host- cookies + hint, restores via /auth/me, and supports TOTP verify rotation", async () => {
    const back = await runOAuthCallback(
      "github",
      "gh-bff-101",
      "bff-user@example.invalid",
      "BFF User",
      baseEnv,
      true,
    );
    expect(back.setCookies.some((c) => c.includes("Path=/api/oauth"))).toBe(true);

    const created = await app.request(
      "https://api.kumiro.dev/oauth/github/workspace",
      {
        method: "POST",
        headers: ipHeaders({
          cookie: `oauth_pending_github=${back.pending}`,
          origin: WEB,
          "x-kumiro-bff": "1",
          "x-forwarded-host": "console.kumiro.dev",
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          name: "BFF Space",
          source: "signup",
          terms_accepted: true,
          terms_version: "2026-12-17",
          privacy_version: "2026-12-17",
        }),
      },
      baseEnv,
    );
    expect(created.status).toBe(201);
    const body = (await created.json()) as {
      token: string;
      auth_mode: string;
      workspace_id: string;
      totp_required: boolean;
    };
    expect(body.token).toBe("");
    expect(body.auth_mode).toBe("cookie");
    expect(body.totp_required).toBe(false);

    const setCookies = created.headers.getSetCookie();
    const sessCookie = readSetCookie(created.headers, COOKIE_SESSION_NAME)!;
    const csrfCookie = readSetCookie(created.headers, CSRF_COOKIE_NAME)!;
    expect(sessCookie).toMatch(/^cses_[0-9a-f]{48}$/);
    expect(csrfCookie).toMatch(/^csrf_[0-9a-f]{48}$/);
    expect(
      setCookies.some(
        (c) =>
          c.startsWith(`${COOKIE_SESSION_NAME}=`) &&
          c.includes("HttpOnly") &&
          c.includes("Secure") &&
          c.includes("SameSite=Lax") &&
          c.includes("Max-Age=604800"),
      ),
    ).toBe(true);
    expect(
      setCookies.some(
        (c) =>
          c.startsWith(`${CSRF_COOKIE_NAME}=`) &&
          !c.includes("HttpOnly") &&
          c.includes("Max-Age=604800"),
      ),
    ).toBe(true);
    expect(
      setCookies.some(
        (c) =>
          c.startsWith("kumiro_signed_in=1;") &&
          c.includes("Domain=.kumiro.dev") &&
          !c.includes("cses_") &&
          !c.includes("hum_"),
      ),
    ).toBe(true);

    // GET /auth/hint returns signed_in without PII.
    const hintAnon = await app.request("/auth/hint", { headers: ipHeaders() }, baseEnv);
    expect(await hintAnon.json()).toEqual({ signed_in: false });
    const hintAuthed = await app.request(
      "/auth/hint",
      { headers: ipHeaders({ cookie: `${COOKIE_SESSION_NAME}=${sessCookie}` }) },
      baseEnv,
    );
    expect(await hintAuthed.json()).toEqual({ signed_in: true });

    // GET /auth/me restores session metadata without Authorization header.
    const meRes = await app.request(
      "/auth/me",
      { headers: ipHeaders({ cookie: `${COOKIE_SESSION_NAME}=${sessCookie}` }) },
      baseEnv,
    );
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as {
      org_id: string;
      totp_required: boolean;
      user: { email: string; display_name: string };
      workspaces: Array<{ id: string }>;
      token?: string;
    };
    expect(meJson.org_id).toBe(body.workspace_id);
    expect(meJson.totp_required).toBe(false);
    expect(meJson.user.email).toBe("bff-user@example.invalid");
    expect(meJson.workspaces.map((w) => w.id)).toEqual([body.workspace_id]);
    expect(meJson.token).toBeUndefined();

    // Enable TOTP for this user via cookie + CSRF, then sign in again via BFF to verify pending-TOTP flow.
    const setupRes = await app.request(
      "/me/2fa/totp/setup",
      {
        method: "POST",
        headers: ipHeaders({
          cookie: `${COOKIE_SESSION_NAME}=${sessCookie}; ${CSRF_COOKIE_NAME}=${csrfCookie}`,
          "x-csrf-token": csrfCookie,
          origin: WEB,
        }),
      },
      baseEnv,
    );
    expect(setupRes.status).toBe(200);
    const setup = (await setupRes.json()) as { secret_base32: string };
    const nowSec = Math.floor(Date.now() / 1000);
    const code1 = await generateTotpCode(base32Decode(setup.secret_base32), nowSec - 30);
    const activateRes = await app.request(
      "/me/2fa/totp/verify",
      {
        method: "POST",
        headers: ipHeaders({
          cookie: `${COOKIE_SESSION_NAME}=${sessCookie}; ${CSRF_COOKIE_NAME}=${csrfCookie}`,
          "x-csrf-token": csrfCookie,
          origin: WEB,
          "content-type": "application/json",
        }),
        body: JSON.stringify({ code: code1 }),
      },
      baseEnv,
    );
    expect(activateRes.status).toBe(200);
    expect(await activateRes.json()).toMatchObject({ ok: true, verified: true });

    // Second login returns totp_required: true and issues a pending cookie rejected on normal endpoints.
    const back2 = await runOAuthCallback(
      "github",
      "gh-bff-101",
      "bff-user@example.invalid",
      "BFF User",
      baseEnv,
      true,
    );
    const login2 = await app.request(
      "/oauth/github/session",
      {
        method: "POST",
        headers: ipHeaders({
          cookie: `oauth_pending_github=${back2.pending}`,
          origin: WEB,
          "x-kumiro-bff": "1",
          "content-type": "application/json",
        }),
        body: JSON.stringify({ workspace_id: body.workspace_id }),
      },
      baseEnv,
    );
    expect(login2.status).toBe(201);
    const login2Json = (await login2.json()) as { totp_required: boolean; token: string };
    expect(login2Json.totp_required).toBe(true);
    expect(login2Json.token).toBe("");
    const pendingCookie = readSetCookie(login2.headers, COOKIE_SESSION_NAME)!;
    const pendingCsrf = readSetCookie(login2.headers, CSRF_COOKIE_NAME)!;
    expect(pendingCookie.startsWith("cses_pending_")).toBe(true);

    const blocked = await resolveHumanCookieSession(baseEnv as Env, body.workspace_id, {
      cookieHeader: `${COOKIE_SESSION_NAME}=${pendingCookie}`,
      method: "GET",
    });
    expect(blocked.decision).toBe("DENY");
    expect(blocked.reason).toBe("TOTP_REQUIRED");

    const code2 = await generateTotpCode(base32Decode(setup.secret_base32), nowSec);
    const verify2 = await app.request(
      "/me/2fa/totp/verify",
      {
        method: "POST",
        headers: ipHeaders({
          cookie: `${COOKIE_SESSION_NAME}=${pendingCookie}; ${CSRF_COOKIE_NAME}=${pendingCsrf}`,
          "x-csrf-token": pendingCsrf,
          origin: WEB,
          "content-type": "application/json",
        }),
        body: JSON.stringify({ code: code2 }),
      },
      baseEnv,
    );
    expect(verify2.status).toBe(200);
    expect(await verify2.json()).toMatchObject({ ok: true, verified: true });
    const verifiedCookie = readSetCookie(verify2.headers, COOKIE_SESSION_NAME)!;
    expect(verifiedCookie).toMatch(/^cses_[0-9a-f]{48}$/);

    const afterVerify = await resolveHumanCookieSession(baseEnv as Env, body.workspace_id, {
      cookieHeader: `${COOKIE_SESSION_NAME}=${verifiedCookie}`,
      method: "GET",
    });
    expect(afterVerify.decision).toBe("ALLOW");

    // Replaying the revoked pending cookie is denied and revokes the session family (BE-M7).
    const oldPending = await resolveHumanCookieSession(baseEnv as Env, body.workspace_id, {
      cookieHeader: `${COOKIE_SESSION_NAME}=${pendingCookie}`,
      method: "GET",
    });
    expect(oldPending.decision).toBe("DENY");

    const afterReplay = await resolveHumanCookieSession(baseEnv as Env, body.workspace_id, {
      cookieHeader: `${COOKIE_SESSION_NAME}=${verifiedCookie}`,
      method: "GET",
    });
    expect(afterReplay.decision).toBe("DENY");
  });

  it("revokes old session on switch-workspace and revokes entire family_id on logout", async () => {
    const wsA = await createStudio("Family Org A");
    const wsB = await createStudio("Family Org B");
    await env.DB.prepare(`UPDATE organizations SET created_by_user_id = ? WHERE id = ?`)
      .bind(wsA.org.createdByUserId, wsB.org.id)
      .run();

    const sA = await organizationStub(wsA.org.id).issueHumanSession({
      orgId: wsA.org.id,
      actorType: "human",
      actorId: wsA.org.createdByUserId,
      ttlSeconds: 3600,
    });
    expect(sA.decision).toBe("ALLOW");
    const familyId = crypto.randomUUID();
    await env.DB.prepare(`UPDATE human_sessions SET family_id = ? WHERE id = ?`)
      .bind(familyId, sA.sessionId!)
      .run();

    // Also add a sibling cookie session in the same family.
    const siblingCookieRaw = `cses_${"c".repeat(48)}`;
    await env.DB.prepare(
      `INSERT INTO human_cookie_sessions (session_id, org_id, user_id, csrf_token_hash, created_at, revoked_at, family_id)
       VALUES (?, ?, ?, ?, ?, NULL, ?)`,
    )
      .bind(
        await sha256Hex(siblingCookieRaw),
        wsA.org.id,
        wsA.org.createdByUserId,
        await sha256Hex("csrf-sib"),
        new Date().toISOString(),
        familyId,
      )
      .run();

    const sw = await app.request(
      "/auth/switch-workspace",
      {
        method: "POST",
        headers: ipHeaders({
          authorization: `Bearer ${sA.token}`,
          "content-type": "application/json",
        }),
        body: JSON.stringify({ from_org_id: wsA.org.id, workspace_id: wsB.org.id }),
      },
      baseEnv,
    );
    expect(sw.status).toBe(200);
    const swJson = (await sw.json()) as { session_id: string; token: string };
    const swCookie = readSetCookie(sw.headers, COOKIE_SESSION_NAME)!;
    const swCsrf = readSetCookie(sw.headers, CSRF_COOKIE_NAME)!;
    expect(swCookie).toMatch(/^cses_/);

    // Old hum_ session in wsA is immediately revoked; new session shares family_id.
    const oldRow = await env.DB.prepare(`SELECT revoked_at FROM human_sessions WHERE id = ?`)
      .bind(sA.sessionId!)
      .first<{ revoked_at: string | null }>();
    expect(oldRow?.revoked_at).toBeTruthy();

    const newRow = await env.DB.prepare(`SELECT family_id FROM human_sessions WHERE id = ?`)
      .bind(swJson.session_id)
      .first<{ family_id: string | null }>();
    expect(newRow?.family_id).toBe(familyId);

    // Logout via cookie + CSRF revokes ALL human_sessions & human_cookie_sessions in family_id.
    const out = await app.request(
      "https://api.kumiro.dev/auth/logout",
      {
        method: "POST",
        headers: ipHeaders({
          cookie: `${COOKIE_SESSION_NAME}=${swCookie}; ${CSRF_COOKIE_NAME}=${swCsrf}`,
          "x-csrf-token": swCsrf,
          origin: WEB,
        }),
      },
      baseEnv,
    );
    expect(out.status).toBe(200);
    const cleared = out.headers.getSetCookie();
    expect(
      cleared.some((c) => c.startsWith(`${COOKIE_SESSION_NAME}=;`) && c.includes("Max-Age=0")),
    ).toBe(true);
    expect(
      cleared.some((c) => c.startsWith("kumiro_human_session=;") && c.includes("Max-Age=0")),
    ).toBe(true);
    expect(cleared.some((c) => c.startsWith("kumiro_session=;") && c.includes("Max-Age=0"))).toBe(
      true,
    );
    expect(cleared.some((c) => c.startsWith("kumiro_signed_in=;") && c.includes("Max-Age=0"))).toBe(
      true,
    );

    const activeHumans = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM human_sessions WHERE family_id = ? AND revoked_at IS NULL`,
    )
      .bind(familyId)
      .first<{ cnt: number }>();
    const activeCookies = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM human_cookie_sessions WHERE family_id = ? AND revoked_at IS NULL`,
    )
      .bind(familyId)
      .first<{ cnt: number }>();
    expect(activeHumans?.cnt).toBe(0);
    expect(activeCookies?.cnt).toBe(0);
  });

  it("enforces max_workspaces_per_user (Free=1, Pro=3), records user_legal_consents, referred_by_code, and enqueues welcome email", async () => {
    const queued: unknown[] = [];
    const queueEnv = {
      ...baseEnv,
      W8_SYSTEM_EMAILS_ENABLED: "1",
      DOMAIN_EVENTS: {
        send: async (msg: unknown) => {
          queued.push(msg);
        },
      },
    };

    const email = "plans-consent@example.invalid";
    const sub = "gh-plans-303";
    const cb1 = await runOAuthCallback("github", sub, email, "Plan Owner", queueEnv);

    // source === "signup" without terms_accepted -> 400 TERMS_REQUIRED (pending not burned).
    const noTerms = await app.request(
      "/oauth/github/workspace",
      {
        method: "POST",
        headers: ipHeaders({
          cookie: `oauth_pending_github=${cb1.pending}`,
          origin: WEB,
          "content-type": "application/json",
        }),
        body: JSON.stringify({ name: "WS One", source: "signup" }),
      },
      queueEnv,
    );
    expect(noTerms.status).toBe(400);
    expect(((await noTerms.json()) as { error: { code: string } }).error.code).toBe(
      "TERMS_REQUIRED",
    );

    const clientIp = "203.0.113.42";
    const create1 = await app.request(
      "/oauth/github/workspace",
      {
        method: "POST",
        headers: {
          "cf-connecting-ip": clientIp,
          cookie: `oauth_pending_github=${cb1.pending}`,
          origin: WEB,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "WS One",
          source: "signup",
          terms_accepted: true,
          terms_version: "2026-12-17",
          privacy_version: "2026-12-17",
          ref_code: "partner_abc",
        }),
      },
      queueEnv,
    );
    expect(create1.status).toBe(201);
    const ws1 = (await create1.json()) as { workspace: { id: string } };

    const identity = await env.DB.prepare(
      `SELECT user_id FROM oauth_identities WHERE provider = 'github' AND provider_subject = ?`,
    )
      .bind(sub)
      .first<{ user_id: string }>();
    const userId = identity!.user_id;

    const consent = await env.DB.prepare(
      `SELECT terms_version, privacy_version, source, ip_hash FROM user_legal_consents WHERE user_id = ? AND org_id = ?`,
    )
      .bind(userId, ws1.workspace.id)
      .first<{ terms_version: string; privacy_version: string; source: string; ip_hash: string }>();
    expect(consent).toEqual({
      terms_version: "2026-12-17",
      privacy_version: "2026-12-17",
      source: "signup",
      ip_hash: await sha256Hex(clientIp),
    });

    const userRow = await env.DB.prepare(
      `SELECT terms_version, privacy_version, consented_at FROM human_users WHERE id = ?`,
    )
      .bind(userId)
      .first<{ terms_version: string; privacy_version: string; consented_at: string }>();
    expect(userRow?.terms_version).toBe("2026-12-17");
    expect(userRow?.privacy_version).toBe("2026-12-17");
    expect(userRow?.consented_at).toBeTruthy();

    const orgRow = await env.DB.prepare(`SELECT referred_by_code FROM organizations WHERE id = ?`)
      .bind(ws1.workspace.id)
      .first<{ referred_by_code: string | null }>();
    expect(orgRow?.referred_by_code).toBe("partner_abc");

    expect(queued).toContainEqual({
      kind: "v12_system_email",
      org_id: ws1.workspace.id,
      template_code: "welcome",
      to_email: email,
      locale: "en",
      idempotency_key: `welcome:${ws1.workspace.id}`,
      vars: {
        org_name: "WS One",
        display_name: "Plan Owner",
        console_url: `${WEB}/app`,
        action_url: `${WEB}/app`,
      },
    });

    // Free plan: capped at 1 workspace.
    const cbFree2 = await runOAuthCallback("github", sub, email, "Plan Owner", queueEnv);
    const freeBlocked = await app.request(
      "/oauth/github/workspace",
      {
        method: "POST",
        headers: ipHeaders({
          cookie: `oauth_pending_github=${cbFree2.pending}`,
          origin: WEB,
          "content-type": "application/json",
        }),
        body: JSON.stringify({ name: "WS Two" }),
      },
      queueEnv,
    );
    expect(freeBlocked.status).toBe(402);
    expect(await freeBlocked.json()).toMatchObject({
      error: {
        code: "PLAN_LIMIT_REACHED",
        details: {
          resource: "workspaces",
          current: 1,
          limit: 1,
          current_plan: "free",
          recommended_plan: "pro_yearly",
          upgrade_url: "/app/billing?upgrade=pro_yearly&reason=workspaces",
        },
      },
    });

    // Upgrade ws1 to active Pro subscription -> allowed up to 3 workspaces total.
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO billing_subscriptions
         (dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status, status, plan_tier, created_at, updated_at)
       VALUES (?, ?, ?, 'pro_monthly', 'active', 'active', 'active', 'pro', ?, ?)`,
    )
      .bind(`sub_test_${ws1.workspace.id}`, userId, ws1.workspace.id, nowIso, nowIso)
      .run();

    const cbPro2 = await runOAuthCallback("github", sub, email, "Plan Owner", queueEnv);
    const pro2 = await app.request(
      "/oauth/github/workspace",
      {
        method: "POST",
        headers: ipHeaders({
          cookie: `oauth_pending_github=${cbPro2.pending}`,
          origin: WEB,
          "content-type": "application/json",
        }),
        body: JSON.stringify({ name: "WS Two" }),
      },
      queueEnv,
    );
    expect(pro2.status).toBe(201);

    const cbPro3 = await runOAuthCallback("github", sub, email, "Plan Owner", queueEnv);
    const pro3 = await app.request(
      "/oauth/github/workspace",
      {
        method: "POST",
        headers: ipHeaders({
          cookie: `oauth_pending_github=${cbPro3.pending}`,
          origin: WEB,
          "content-type": "application/json",
        }),
        body: JSON.stringify({ name: "WS Three" }),
      },
      queueEnv,
    );
    expect(pro3.status).toBe(201);

    const cbPro4 = await runOAuthCallback("github", sub, email, "Plan Owner", queueEnv);
    const pro4 = await app.request(
      "/oauth/github/workspace",
      {
        method: "POST",
        headers: ipHeaders({
          cookie: `oauth_pending_github=${cbPro4.pending}`,
          origin: WEB,
          "content-type": "application/json",
        }),
        body: JSON.stringify({ name: "WS Four" }),
      },
      queueEnv,
    );
    expect(pro4.status).toBe(402);
    expect(await pro4.json()).toMatchObject({
      error: {
        code: "PLAN_LIMIT_REACHED",
        details: {
          resource: "workspaces",
          current: 3,
          limit: 3,
          current_plan: "pro",
          recommended_plan: "team_yearly",
          upgrade_url: "/app/billing?upgrade=team_yearly&reason=workspaces",
        },
      },
    });
  });

  it("assetSurface('console') proxies /api/* with X-Kumiro-BFF, strips /api, preserves Set-Cookie, and returns 503 without API binding", async () => {
    const worker = assetSurface("console");
    const assets = {
      fetch: async () => new Response("asset", { status: 200 }),
    };

    const missing = await worker.fetch(new Request("https://console.kumiro.dev/api/auth/hint"), {
      ASSETS: assets,
    });
    expect(missing.status).toBe(503);
    expect(await missing.json()).toEqual({
      error: {
        code: "API_BINDING_UNCONFIGURED",
        message: "API service binding is not configured.",
      },
    });

    let capturedUrl = "";
    let capturedMethod = "";
    let capturedBff = "";
    let capturedCsrf = "";
    let capturedHost: string | null = "";
    let capturedBody = "";
    const api = {
      fetch: async (req: Request) => {
        capturedUrl = req.url;
        capturedMethod = req.method;
        capturedBff = req.headers.get("x-kumiro-bff") ?? "";
        capturedCsrf = req.headers.get("x-csrf-token") ?? "";
        capturedHost = req.headers.get("host");
        capturedBody = await req.text();
        const headers = new Headers({ "content-type": "application/json" });
        headers.append(
          "set-cookie",
          "__Host-kumiro_session=abc; HttpOnly; Secure; SameSite=Lax; Path=/",
        );
        headers.append("set-cookie", "__Host-kumiro_csrf=def; Secure; SameSite=Lax; Path=/");
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
      },
    };

    const proxied = await worker.fetch(
      new Request("https://console.kumiro.dev/api/auth/switch-workspace?foo=1", {
        method: "POST",
        headers: {
          host: "console.kumiro.dev",
          "content-type": "application/json",
          "x-csrf-token": ["placeholder", "csrf", "val"].join("-"),
          "x-kumiro-bff": "0",
        },
        body: JSON.stringify({ workspace_id: "org_123" }),
      }),
      { ASSETS: assets, API: api },
    );
    expect(proxied.status).toBe(200);
    expect(capturedUrl).toBe("https://api.kumiro.dev/auth/switch-workspace?foo=1");
    expect(capturedMethod).toBe("POST");
    expect(capturedBff).toBe("1");
    expect(capturedCsrf).toBe("placeholder-csrf-val");
    expect(capturedHost).toBeNull();
    expect(capturedBody).toBe(JSON.stringify({ workspace_id: "org_123" }));
    expect(proxied.headers.get("cache-control")).toBe("private, no-store");
    expect(proxied.headers.getSetCookie()).toHaveLength(2);
    expect(await proxied.json()).toEqual({ ok: true });
  });
});
