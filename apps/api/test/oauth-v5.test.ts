import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerOAuthRoutes, redirectUriFor, returnToFor } from "../src/oauth-route";
import { createStudio, organizationStub } from "./helpers";

// Synthetic provider fixtures only; every provider URL is answered by a local fetch mock.
const WEB = "https://console.example.test";
const settings = {
  ...env,
  DB: env.DB,
  ORGANIZATION: env.ORGANIZATION,
  OAUTH_ENABLED: "1",
  OAUTH_REDIRECT_BASE: "https://api-staging.kumiro.dev",
  OAUTH_STATE_HMAC_KEY: "local-test-hmac-key-0123456789abcdef",
  GITHUB_OAUTH_CLIENT_ID: "Iv1.localfixture",
  GITHUB_OAUTH_CLIENT_SECRET: "placeholder-fixture-secret",
  GOOGLE_OAUTH_CLIENT_ID: "local-fixture.apps.example.test",
  GOOGLE_OAUTH_CLIENT_SECRET: "placeholder-fixture-secret",
  WEB_ORIGIN: WEB,
};
const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
registerOAuthRoutes(app);
afterEach(() => vi.restoreAllMocks());

let ip = 0;
const headers = (extra: Record<string, string> = {}) => ({
  "cf-connecting-ip": `198.51.100.${++ip % 250}`,
  ...extra,
});

function mockGitHub(subject: number, email: string) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://github.com/login/oauth/access_token")
      return Response.json({ access_token: "placeholder-gho" });
    if (url === "https://api.github.com/user")
      return Response.json({ id: subject, login: "fixture-user", name: "Fixture User" });
    if (url === "https://api.github.com/user/emails")
      return Response.json([{ email, verified: true, primary: true }]);
    throw new Error("Unexpected outbound request");
  });
}

function cookieValue(setCookies: string[], name: string): string | null {
  const hit = setCookies.find((c) => c.startsWith(name + "=") && !c.includes("Max-Age=0"));
  return hit ? decodeURIComponent(hit.slice(name.length + 1).split(";")[0] ?? "") : null;
}

/** Runs start + callback and returns the pending cookie and the console redirect. */
async function signIn(subject: number, email: string, ctx: object = settings) {
  const started = await app.request(
    `/oauth/github/start?return_to=${encodeURIComponent(WEB + "/auth/callback")}`,
    { headers: headers() },
    ctx,
  );
  expect(started.status).toBe(302);
  const provider = new URL(started.headers.get("location")!);
  expect(provider.searchParams.get("redirect_uri")).toBe(
    "https://api-staging.kumiro.dev/oauth/github/callback",
  );
  const tx = cookieValue(started.headers.getSetCookie(), "oauth_tx")!;
  mockGitHub(subject, email);
  const state = provider.searchParams.get("state")!;
  const back = await app.request(
    `/oauth/github/callback?code=local-code&state=${encodeURIComponent(state)}`,
    { headers: headers({ cookie: `oauth_tx=${encodeURIComponent(tx)}` }) },
    ctx,
  );
  vi.restoreAllMocks();
  return back;
}

describe("A8/A9/A15 configuration", () => {
  it("is on only for OAUTH_ENABLED=1", async () => {
    for (const value of ["0", "enabled", "true", ""]) {
      const res = await app.request(
        "/oauth/github/start",
        { headers: headers() },
        { ...settings, OAUTH_ENABLED: value },
      );
      expect(res.status).toBe(404);
    }
  });

  it("allowlists callback hosts and console return URLs", () => {
    expect(redirectUriFor(settings, "google")).toBe(
      "https://api-staging.kumiro.dev/oauth/google/callback",
    );
    expect(
      redirectUriFor({ ...settings, OAUTH_REDIRECT_BASE: "https://api.kumiro.dev" }, "github"),
    ).toBe("https://api.kumiro.dev/oauth/github/callback");
    expect(
      redirectUriFor({ ...settings, OAUTH_REDIRECT_BASE: "https://evil.example.test" }, "github"),
    ).toBeNull();
    expect(returnToFor(settings, undefined)).toBe(WEB + "/auth/callback");
    expect(returnToFor(settings, WEB + "/x?y=1#frag")).toBe(WEB + "/x?y=1");
    const consentNext =
      "/app/oauth/mcp/consent?client_id=mcpo_0123456789abcdef0123456789abcdef" +
      "&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback" +
      "&code_challenge=" +
      "c".repeat(86) +
      "&code_challenge_method=S256&scope=room.read%20room.message.send&state=" +
      "s".repeat(240);
    const callbackWithConsent = `${WEB}/auth/callback?next=${encodeURIComponent(consentNext)}`;
    expect(callbackWithConsent.length).toBeGreaterThan(512);
    expect(returnToFor(settings, callbackWithConsent)).toBe(callbackWithConsent);
    expect(returnToFor(settings, `${WEB}/auth/callback?next=${"x".repeat(2050)}`)).toBeNull();
    expect(returnToFor(settings, "https://evil.example.test/auth/callback")).toBeNull();
    expect(returnToFor(settings, "javascript:alert(1)")).toBeNull();
  });

  it("rejects a foreign return_to and an unlisted redirect base", async () => {
    const foreign = await app.request(
      "/oauth/github/start?return_to=https%3A%2F%2Fevil.example.test%2F",
      { headers: headers() },
      settings,
    );
    expect(foreign.status).toBe(400);
    const base = await app.request(
      "/oauth/github/start",
      { headers: headers() },
      { ...settings, OAUTH_REDIRECT_BASE: "https://evil.example.test" },
    );
    expect(base.status).toBe(503);
  });

  it("google start uses its registered callback and PKCE", async () => {
    const res = await app.request("/oauth/google/start", { headers: headers() }, settings);
    const url = new URL(res.headers.get("location")!);
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://api-staging.kumiro.dev/oauth/google/callback",
    );
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });
});

describe("A2/H1 + A10 sign-in flow", () => {
  it("sets separate Set-Cookie headers, onboards a new user once, and signs in again later", async () => {
    const back = await signIn(424201, "new-user@example.invalid");
    expect(back.status).toBe(302);
    const location = new URL(back.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(WEB + "/auth/callback");
    expect(location.searchParams.get("oauth")).toBe("ready");
    const cookies = back.headers.getSetCookie();
    expect(cookies).toHaveLength(2);
    expect(cookies.some((c) => c.startsWith("oauth_tx=;") && c.includes("Max-Age=0"))).toBe(true);
    const pending = cookieValue(cookies, "oauth_pending_github")!;
    expect(pending).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const jar = { cookie: `oauth_pending_github=${pending}`, origin: WEB };

    const list = await app.request("/oauth/github/workspaces", { headers: jar }, settings);
    expect(await list.json()).toMatchObject({
      link_required: false,
      workspaces: [],
      can_create: true,
    });

    const create = () =>
      app.request(
        "/oauth/github/workspace",
        {
          method: "POST",
          headers: { ...jar, "content-type": "application/json" },
          body: JSON.stringify({ name: "Fixture Space", terms_accepted: true }),
        },
        settings,
      );
    const created = await create();
    expect(created.status).toBe(201);
    const body = (await created.json()) as {
      workspace: { id: string };
      token: string;
      session_id: string;
    };
    expect(body.token).toMatch(/^hum_[0-9a-f]{64}$/);
    const verified = await organizationStub(body.workspace.id).verifyHumanSession({
      orgId: body.workspace.id,
      token: body.token,
    });
    expect(verified.decision).toBe("ALLOW");
    const source = await env.DB.prepare("SELECT auth_source FROM human_sessions WHERE id=?")
      .bind(body.session_id)
      .first<{ auth_source: string }>();
    expect(source?.auth_source).toBe("oauth");
    // Single use: the same pending cookie cannot mint a second session.
    expect((await create()).status).toBe(401);

    // Second sign-in with the same identity: picks the existing workspace (no duplicate).
    const again = await signIn(424201, "new-user@example.invalid");
    const pending2 = cookieValue(again.headers.getSetCookie(), "oauth_pending_github")!;
    const jar2 = {
      cookie: `oauth_pending_github=${pending2}`,
      origin: WEB,
      "content-type": "application/json",
    };
    const ws = (await (
      await app.request("/oauth/github/workspaces", { headers: jar2 }, settings)
    ).json()) as { workspaces: { id: string }[]; can_create: boolean };
    expect(ws.workspaces.map((w) => w.id)).toEqual([body.workspace.id]);
    expect(ws.can_create).toBe(false);
    const dupe = await app.request(
      "/oauth/github/workspace",
      { method: "POST", headers: jar2, body: JSON.stringify({ name: "Second" }) },
      settings,
    );
    expect(dupe.status).toBe(402);
    const session = await app.request(
      "/oauth/github/session",
      { method: "POST", headers: jar2, body: JSON.stringify({ workspace_id: body.workspace.id }) },
      settings,
    );
    expect(session.status).toBe(201);
  });

  it("replayed state is rejected", async () => {
    const started = await app.request("/oauth/github/start", { headers: headers() }, settings);
    const provider = new URL(started.headers.get("location")!);
    const tx = cookieValue(started.headers.getSetCookie(), "oauth_tx")!;
    const state = provider.searchParams.get("state")!;
    mockGitHub(424202, "replay@example.invalid");
    const call = () =>
      app.request(
        `/oauth/github/callback?code=c&state=${encodeURIComponent(state)}`,
        { headers: headers({ cookie: `oauth_tx=${encodeURIComponent(tx)}` }) },
        settings,
      );
    expect((await call()).status).toBe(302);
    expect((await call()).status).toBe(400);
  });

  it("cannot open a workspace the identity does not own", async () => {
    const { org } = await createStudio("OAuth Foreign");
    const back = await signIn(424203, "stranger@example.invalid");
    const pending = cookieValue(back.headers.getSetCookie(), "oauth_pending_github")!;
    const res = await app.request(
      "/oauth/github/session",
      {
        method: "POST",
        headers: {
          cookie: `oauth_pending_github=${pending}`,
          origin: WEB,
          "content-type": "application/json",
        },
        body: JSON.stringify({ workspace_id: org.id }),
      },
      settings,
    );
    expect(res.status).toBe(403);
  });

  it("existing Access users link explicitly with their current session", async () => {
    const { org } = await createStudio("OAuth Link");
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO human_identities (id, issuer, email, subject, user_id, attestation_ref, status, created_at, updated_at)
       VALUES (?, 'https://fixture.cloudflareaccess.com', 'access-owner@example.invalid', 'sub-fixture', ?, 'fixture-attestation', 'active', ?, ?)`,
    )
      .bind(`hid_${"a".repeat(32)}`, org.createdByUserId, now, now)
      .run();
    const back = await signIn(424204, "access-owner@example.invalid");
    expect(new URL(back.headers.get("location")!).searchParams.get("oauth")).toBe("link_required");
    const pending = cookieValue(back.headers.getSetCookie(), "oauth_pending_github")!;
    const jar = {
      cookie: `oauth_pending_github=${pending}`,
      origin: WEB,
      "content-type": "application/json",
    };
    expect(
      await (await app.request("/oauth/github/workspaces", { headers: jar }, settings)).json(),
    ).toMatchObject({ link_required: true });
    const noSession = await app.request(
      "/oauth/github/link",
      { method: "POST", headers: jar, body: JSON.stringify({ workspace_id: org.id }) },
      settings,
    );
    expect(noSession.status).toBe(401);
    const human = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 600,
    });
    const linked = await app.request(
      "/oauth/github/link",
      {
        method: "POST",
        headers: { ...jar, authorization: `Bearer ${human.token}` },
        body: JSON.stringify({ workspace_id: org.id }),
      },
      settings,
    );
    expect(linked.status).toBe(201);
    expect(await linked.json()).toMatchObject({ linked: true, workspace_id: org.id });
    const identity = await env.DB.prepare(
      "SELECT user_id FROM oauth_identities WHERE provider='github' AND provider_subject='424204'",
    ).first<{ user_id: string }>();
    expect(identity?.user_id).toBe(org.createdByUserId);
  });

  it("M5 the organization object refuses another tenant's OAuth session", async () => {
    const { org } = await createStudio("OAuth Boundary A");
    const { org: other } = await createStudio("OAuth Boundary B");
    const result = await organizationStub(org.id).issueOAuthHumanSession({
      orgId: other.id,
      userId: other.createdByUserId,
      oauthIdentityId: `oauth_${"b".repeat(32)}`,
      ttlSeconds: 600,
    });
    expect(result).toMatchObject({ decision: "DENY", reason: "TENANT_BOUNDARY" });
  });
});
