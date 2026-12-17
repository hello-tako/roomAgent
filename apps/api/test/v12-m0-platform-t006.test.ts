import { brandUrls, sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import manifest from "../../../deploy/d1/migrations.manifest.json";
import { assetSurface } from "../../../packages/domain/src/asset-surface";
import { verifyAccessJwt } from "../src/access-jwt";
import { applyCors, buildSurfaceCsp, originDecision } from "../src/http-guard";
import worker from "../src/index";
import { kumiroPlanDigest } from "../src/kumiro-bootstrap-route";
import { verifyPlatformAdmin } from "../src/platform-admin";
import { renderSystemEmailTemplate } from "../src/w8-status-emails";

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const encodePart = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));

async function makeSigner() {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const sign = async (claims: Record<string, unknown>, kid = "t006-key") => {
    const body = `${encodePart({ alg: "RS256", kid })}.${encodePart(claims)}`;
    const sig = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      new TextEncoder().encode(body),
    );
    return `${body}.${b64url(new Uint8Array(sig))}`;
  };
  return { pub, sign };
}

function makeExecCtx(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    flush: async () => {
      await Promise.allSettled(pending);
    },
  };
}

function assertFullSecurityHeaders(res: Response) {
  expect(res.headers.get("strict-transport-security")).toContain("max-age=63072000");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  const csp = res.headers.get("content-security-policy") ?? "";
  expect(csp).toContain("script-src 'self'");
  expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/i);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("T006 H4: console asset surface static 404s, SPA fallback, and security headers", () => {
  const makeStaticAssets = (files: Record<string, { body: string; type: string }>) => ({
    ASSETS: {
      fetch: async (req: Request) => {
        const pathname = new URL(req.url).pathname;
        const hit = files[pathname];
        if (!hit) {
          return new Response("Not found", {
            status: 404,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
        return new Response(hit.body, {
          status: 200,
          headers: { "content-type": hit.type },
        });
      },
    },
  });

  const assets = makeStaticAssets({
    "/": { body: "<!doctype html><div id='root'></div>", type: "text/html; charset=utf-8" },
    "/assets/app.js": { body: "console.log('ok');", type: "application/javascript; charset=utf-8" },
    "/theme-init.js": {
      body: "document.documentElement.dataset.theme='light';",
      type: "application/javascript; charset=utf-8",
    },
    "/brand/logo.svg": { body: "<svg/>", type: "image/svg+xml" },
    "/og/card.png": { body: "png-bytes", type: "image/png" },
    "/offline.html": { body: "<!doctype html><p>Offline</p>", type: "text/html; charset=utf-8" },
  });

  for (const brandEnv of ["prod-kumiro", "staging-kumiro"] as const) {
    it(`handles missing assets, SPA routes, and static headers on ${brandEnv}`, async () => {
      const origin = brandUrls(brandEnv).CONSOLE_URL;
      const surface = assetSurface("console", brandEnv);

      for (const missingPath of [
        "/assets/missing.js",
        "/assets/missing",
        "/brand/nope.png",
        "/og/nope.png",
        "/missing-manifest.webmanifest",
      ]) {
        const res = await surface.fetch(new Request(origin + missingPath), assets);
        expect(res.status, missingPath).toBe(404);
        const ct = res.headers.get("content-type") ?? "";
        expect(ct, missingPath).toContain("text/plain");
        expect(ct, missingPath).not.toContain("text/html");
        assertFullSecurityHeaders(res);
      }

      const assetsWithoutTheme = makeStaticAssets({
        "/": { body: "<!doctype html><div id='root'></div>", type: "text/html; charset=utf-8" },
      });
      const missingTheme = await surface.fetch(
        new Request(origin + "/theme-init.js"),
        assetsWithoutTheme,
      );
      expect(missingTheme.status).toBe(404);
      expect(missingTheme.headers.get("content-type")).toContain("text/plain");

      for (const route of [
        "/app/settings",
        "/app/overview",
        "/app/rooms/room_abc123",
        "/app/login",
      ]) {
        const res = await surface.fetch(new Request(origin + route), assets);
        expect(res.status, route).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/html");
        expect(await res.text()).toContain("id='root'");
        assertFullSecurityHeaders(res);
      }

      for (const [path, expectedType] of [
        ["/assets/app.js", "application/javascript"],
        ["/theme-init.js", "application/javascript"],
        ["/brand/logo.svg", "image/svg+xml"],
        ["/og/card.png", "image/png"],
        ["/offline.html", "text/html"],
      ] as const) {
        const res = await surface.fetch(new Request(origin + path), assets);
        expect(res.status, path).toBe(200);
        const ct = res.headers.get("content-type") ?? "";
        expect(ct, path).toContain(expectedType);
        if (path !== "/offline.html") {
          expect(ct, path).not.toContain("text/html");
        }
        assertFullSecurityHeaders(res);
      }
    });
  }

  it("still returns 404 text/plain if ASSETS rewrites a missing static file to SPA HTML", async () => {
    const origin = brandUrls("prod-kumiro").CONSOLE_URL;
    const spaFallbackAssets = {
      ASSETS: {
        fetch: async () =>
          new Response("<!doctype html><div id='root'></div>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8", etag: '"shell"' },
          }),
      },
    };
    const res = await assetSurface("console", "prod-kumiro").fetch(
      new Request(origin + "/assets/missing.js"),
      spaFallbackAssets,
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(res.headers.get("etag")).toBeNull();
    assertFullSecurityHeaders(res);
  });
});

describe("T006 H6: email action URL allowlist drops legacy staging domain", () => {
  it("rejects legacy staging host and keeps allowed Kumiro and loopback hosts", () => {
    const legacyHost = ["console-staging", "tungjp", "store"].join(".");
    const legacyUrl = `https://${legacyHost}/app/rooms`;
    const renderedLegacy = renderSystemEmailTemplate("welcome", "en", { action_url: legacyUrl });
    expect(renderedLegacy.text).not.toContain(legacyHost);
    expect(renderedLegacy.html).not.toContain(legacyHost);
    expect(renderedLegacy.text).toContain("https://kumiro.dev");

    for (const allowedUrl of [
      "https://kumiro.dev/docs",
      "https://console.kumiro.dev/app",
      "https://console.kumiro.example/app",
      "http://127.0.0.1:5173/app",
      "http://localhost:5173/app",
    ]) {
      const rendered = renderSystemEmailTemplate("welcome", "en", { action_url: allowedUrl });
      expect(rendered.text, allowedUrl).toContain(allowedUrl);
    }
  });
});

describe("T006 H2: /admin/bootstrap/first-owner ordering, prod DB name, and OAuth-only ACCESS_AUD", () => {
  const issuer = "https://t006-bootstrap.cloudflareaccess.com";
  const ownerEmail = "owner@example.invalid";
  const ownerSubject = "t006-owner-sub";
  const adminAud = "ab".repeat(32);
  const bootstrapUrl = `${brandUrls("prod-kumiro").API_URL}/admin/bootstrap/first-owner`;

  async function buildPlan(databaseName: string) {
    return {
      environment: "prod-kumiro",
      worker: "kumiro-api",
      databaseName,
      accountId: "12".repeat(16),
      zoneId: "34".repeat(16),
      databaseId: crypto.randomUUID(),
      repositorySha: "de".repeat(20),
      schemaDigest: await sha256Hex(
        JSON.stringify(manifest.migrations.map((m) => [m.name, m.sha256])),
      ),
      orgName: "T006 Org",
      ownerDisplayName: "T006 Owner",
      issuer,
      subject: ownerSubject,
      email: ownerEmail,
      adminAudience: adminAud,
      approvalRef: "t006-approval-ref",
      expiresAt: String(Math.floor(Date.now() / 1000) + 300),
    };
  }

  it("reaches bootstrap handler before /admin/* middleware, enforces kumiro-prod-db, and allows OAuth-only", async () => {
    const { pub, sign } = await makeSigner();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) !== `${issuer}/cdn-cgi/access/certs`) {
        throw new Error(`Unexpected fetch: ${String(input)}`);
      }
      return Response.json({ keys: [{ ...pub, kid: "t006-key", alg: "RS256" }] });
    });

    const prodPlan = await buildPlan("kumiro-prod-db");
    const prodDigest = await kumiroPlanDigest(prodPlan);
    const baseEnv = {
      DB: env.DB,
      ENV: "prod-kumiro",
      ACCESS_TEAM_DOMAIN: issuer,
      ADMIN_ACCESS_AUD: adminAud,
      OAUTH_ENABLED: "1",
      KUMIRO_FIRST_OWNER: "enabled",
      KUMIRO_RELEASE_SHA: prodPlan.repositorySha,
      KUMIRO_BOOTSTRAP_DIGEST: prodDigest,
      STAGING_OPERATOR_BOOTSTRAP: "",
      LOCAL_PRODUCT_FIXTURE: "",
    } as unknown as Env;

    const { ctx, flush } = makeExecCtx();

    // Missing Access assertion reaches bootstrap handler (401 ACCESS_REQUIRED), not /admin/* middleware (403).
    const noAssertion = await worker.fetch(
      new Request(bootstrapUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(prodPlan),
      }),
      baseEnv,
      ctx,
    );
    expect(noAssertion.status).toBe(401);
    expect(await noAssertion.json()).toEqual({ state: "ACCESS_REQUIRED" });

    // Invalid assertion also gets bootstrap's 401.
    const badAssertion = await worker.fetch(
      new Request(bootstrapUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": "invalid.claim.sig",
        },
        body: JSON.stringify(prodPlan),
      }),
      baseEnv,
      ctx,
    );
    expect(badAssertion.status).toBe(401);
    expect(await badAssertion.json()).toEqual({ state: "ACCESS_REQUIRED" });

    // Without ACCESS_AUD and without OAUTH_ENABLED="1", bootstrap fails closed with 403 DENIED.
    const closedNoOauth = await worker.fetch(
      new Request(bootstrapUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(prodPlan),
      }),
      { ...baseEnv, OAUTH_ENABLED: "0" } as unknown as Env,
      ctx,
    );
    expect(closedNoOauth.status).toBe(403);
    expect(await closedNoOauth.json()).toEqual({ state: "DENIED" });

    // When disabled, returns 404 NOT_FOUND (not middleware 403).
    const disabled = await worker.fetch(
      new Request(bootstrapUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(prodPlan),
      }),
      { ...baseEnv, KUMIRO_FIRST_OWNER: "disabled" } as unknown as Env,
      ctx,
    );
    expect(disabled.status).toBe(404);
    expect(await disabled.json()).toEqual({ state: "NOT_FOUND" });

    // Other /admin/* routes remain guarded by requirePlatformAdminMiddleware (403 Access denied).
    const adminMe = await worker.fetch(
      new Request(`${brandUrls("prod-kumiro").API_URL}/admin/me`),
      baseEnv,
      ctx,
    );
    expect(adminMe.status).toBe(403);
    expect(await adminMe.json()).toEqual({ error: "Access denied" });

    const validAssertion = await sign({
      iss: issuer,
      email: ownerEmail,
      sub: ownerSubject,
      aud: [adminAud],
      exp: Math.floor(Date.now() / 1000) + 120,
      type: "app",
    });

    // Old staging database name ("kumiro-db") is rejected even with matching digest and valid assertion.
    const oldPlan = await buildPlan("kumiro-db");
    const oldDigest = await kumiroPlanDigest(oldPlan);
    const oldDbRes = await worker.fetch(
      new Request(bootstrapUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": validAssertion,
        },
        body: JSON.stringify(oldPlan),
      }),
      { ...baseEnv, KUMIRO_BOOTSTRAP_DIGEST: oldDigest } as unknown as Env,
      ctx,
    );
    expect(oldDbRes.status).toBe(403);
    expect(await oldDbRes.json()).toEqual({ state: "DENIED" });

    // Matching ACCESS_AUD === ADMIN_ACCESS_AUD is rejected even with OAUTH_ENABLED="1".
    const sameAudRes = await worker.fetch(
      new Request(bootstrapUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": validAssertion,
        },
        body: JSON.stringify(prodPlan),
      }),
      { ...baseEnv, ACCESS_AUD: adminAud } as unknown as Env,
      ctx,
    );
    expect(sameAudRes.status).toBe(403);

    // Valid kumiro-prod-db plan succeeds in OAuth-only mode (no ACCESS_AUD) once receipt exists.
    await env.DB.prepare(
      "INSERT INTO platform_audit(id,actor,action,target,reason,created_at,idem,payload_hash) VALUES(?,'release-operator','first-owner.approved',?,'fixture',CURRENT_TIMESTAMP,?,?)",
    )
      .bind(`kumiro-receipt-${prodDigest}`, prodPlan.databaseId, prodDigest, prodDigest)
      .run();
    const created = await worker.fetch(
      new Request(bootstrapUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": validAssertion,
        },
        body: JSON.stringify(prodPlan),
      }),
      baseEnv,
      ctx,
    );
    await flush();
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ state: "FIRST_OWNER_CREATED" });
  });
});

describe("T006 M1: CORS x-d1-bookmark, API_ORIGIN, and Vary append", () => {
  const webOrigin = "https://console.kumiro.example";
  const adminOrigin = "https://admin.kumiro.example";
  const landingOrigin = "https://kumiro.example";
  const apiOrigin = "https://api.kumiro.example";
  const corsEnv = {
    ...env,
    WEB_ORIGIN: webOrigin,
    ADMIN_ORIGIN: adminOrigin,
    LANDING_ORIGIN: landingOrigin,
    API_ORIGIN: apiOrigin,
  } as unknown as Env;

  it("allows and exposes x-d1-bookmark on preflight and appends Vary without overwriting", async () => {
    const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
    app.use("*", async (c, next) => {
      if (c.req.method === "OPTIONS") {
        c.header("vary", "Accept-Encoding");
        return applyCors(c, originDecision(c));
      }
      await next();
      const dec = originDecision(c);
      if (dec === "match") applyCors(c, dec);
    });
    app.get("/orgs/test", (c) => {
      c.header("vary", "Accept-Encoding");
      return c.text("ok");
    });

    const pre = await app.request(
      "/orgs/test",
      {
        method: "OPTIONS",
        headers: { origin: webOrigin, "access-control-request-headers": "x-d1-bookmark" },
      },
      corsEnv,
    );
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-headers")?.toLowerCase()).toContain(
      "x-d1-bookmark",
    );
    expect(pre.headers.get("access-control-expose-headers")?.toLowerCase()).toContain(
      "x-d1-bookmark",
    );
    const preVary = (pre.headers.get("vary") ?? "").toLowerCase();
    expect(preVary).toContain("accept-encoding");
    expect(preVary).toContain("origin");
    expect(preVary).toContain("access-control-request-method");
    expect(preVary).toContain("access-control-request-headers");

    const getRes = await app.request("/orgs/test", { headers: { origin: webOrigin } }, corsEnv);
    expect(getRes.status).toBe(200);
    const getVary = (getRes.headers.get("vary") ?? "").toLowerCase();
    expect(getVary).toContain("accept-encoding");
    expect(getVary).toContain("origin");

    const badPre = await app.request(
      "/orgs/test",
      { method: "OPTIONS", headers: { origin: "https://evil.example.test" } },
      corsEnv,
    );
    expect(badPre.status).toBe(403);
    expect((badPre.headers.get("vary") ?? "").toLowerCase()).toContain("origin");
  });

  it("permits API_ORIGIN on same-origin API paths while keeping /admin and /public/waitlist isolated", async () => {
    const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
    app.all("*", (c) => c.text(originDecision(c)));

    for (const [path, method, expected] of [
      ["/orgs/fixture", "GET", "match"],
      ["/health", "GET", "match"],
      ["/v1/status/public", "GET", "match"],
      ["/v1/shares/demo", "GET", "match"],
      ["/admin/orgs", "GET", "reject"],
      ["/public/waitlist", "POST", "reject"],
    ] as const) {
      const res = await app.request(path, { method, headers: { origin: apiOrigin } }, corsEnv);
      expect(await res.text(), `${method} ${path}`).toBe(expected);
    }

    const csp = buildSurfaceCsp("console", corsEnv);
    expect(csp).toContain(apiOrigin);
    expect(csp).toContain("wss://api.kumiro.example");
  });
});

describe("T006 M2/M3: /health rate limit and onError without ExecutionContext", () => {
  it("rate limits /health and /healthz via RL_IP_BURST_10S before touching D1", async () => {
    let prepareCalls = 0;
    const watchedDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            prepareCalls += 1;
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;

    const seenKeys: string[] = [];
    let allow = false;
    const rlEnv = {
      ...env,
      DB: watchedDb,
      RL_IP_BURST_10S: {
        async limit({ key }: { key: string }) {
          seenKeys.push(key);
          return { success: allow };
        },
      },
    } as unknown as Env;

    const { ctx, flush } = makeExecCtx();
    const blockedHealth = await worker.fetch(
      new Request("https://api.kumiro.example/health", {
        headers: { "cf-connecting-ip": "198.51.100.201" },
      }),
      rlEnv,
      ctx,
    );
    const blockedHealthz = await worker.fetch(
      new Request("https://api.kumiro.example/healthz", {
        headers: { "cf-connecting-ip": "198.51.100.201" },
      }),
      rlEnv,
      ctx,
    );
    expect(blockedHealth.status).toBe(429);
    expect(blockedHealth.headers.get("retry-after")).toBe("10");
    expect(blockedHealthz.status).toBe(429);
    expect(prepareCalls).toBe(0);
    expect(seenKeys).toEqual(["health:198.51.100.201", "health:198.51.100.201"]);

    allow = true;
    const okHealth = await worker.fetch(
      new Request("https://api.kumiro.example/health", {
        headers: { "cf-connecting-ip": "198.51.100.202" },
      }),
      rlEnv,
      ctx,
    );
    await flush();
    expect(okHealth.status).toBe(200);
    expect(prepareCalls).toBeGreaterThanOrEqual(1);
  });

  it("does not throw in app.onError when ExecutionContext is absent", async () => {
    const brokenEnv = {
      ...env,
      DB: {
        prepare() {
          throw new Error("boom");
        },
      },
    } as unknown as Env;

    const callWithoutCtx = worker.fetch as unknown as (
      req: Request,
      bindings: Env,
    ) => Promise<Response>;
    const res = await callWithoutCtx(
      new Request("https://api.kumiro.example/health", {
        headers: { "cf-connecting-ip": "198.51.100.203" },
      }),
      brokenEnv,
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INTERNAL");
  });
});

describe("T006 M4: access-jwt JWKS fetch timeout and verifyPlatformAdmin per-Request memoization", () => {
  it("passes an AbortSignal to JWKS fetch and respects caller abort", async () => {
    const issuer = "https://t006-timeout.cloudflareaccess.com";
    const aud = "cd".repeat(32);
    const { sign } = await makeSigner();
    const assertion = await sign({
      iss: issuer,
      email: "user@example.invalid",
      sub: "t006-sub",
      aud: [aud],
      exp: Math.floor(Date.now() / 1000) + 120,
      type: "app",
    });

    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          {
            once: true,
          },
        );
      });
    });

    const controller = new AbortController();
    const promise = verifyAccessJwt(
      assertion,
      { teamDomain: issuer, audience: aud },
      Math.floor(Date.now() / 1000),
      controller.signal,
    );
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);
    controller.abort();
    expect(await promise).toBeNull();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("memoizes verifyPlatformAdmin once per Request without sharing across distinct Requests", async () => {
    const issuer = "https://t006-admin.cloudflareaccess.com";
    const adminAud = "ef".repeat(32);
    const adminEmail = "t006-admin@example.invalid";
    const { pub, sign } = await makeSigner();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) !== `${issuer}/cdn-cgi/access/certs`) {
        throw new Error(`Unexpected fetch: ${String(input)}`);
      }
      return Response.json({ keys: [{ ...pub, kid: "t006-key", alg: "RS256" }] });
    });

    await env.DB.prepare("INSERT OR IGNORE INTO platform_admins(email, created_at) VALUES(?, ?)")
      .bind(adminEmail, new Date().toISOString())
      .run();

    const assertion = await sign({
      iss: issuer,
      email: adminEmail,
      sub: "t006-admin-sub",
      aud: [adminAud],
      exp: Math.floor(Date.now() / 1000) + 120,
      type: "app",
    });

    let adminLookupCount = 0;
    const watchedDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("platform_admins")) {
              adminLookupCount += 1;
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;

    const adminEnv = {
      ...env,
      DB: watchedDb,
      ACCESS_TEAM_DOMAIN: issuer,
      ADMIN_ACCESS_AUD: adminAud,
      ACCESS_AUD: "",
    } as unknown as Env;

    const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
    app.get("/check", async (c) => {
      const [first, second] = await Promise.all([verifyPlatformAdmin(c), verifyPlatformAdmin(c)]);
      const third = await verifyPlatformAdmin(c);
      return c.json({ first, second, third });
    });

    const req1 = new Request("https://api.kumiro.example/check", {
      headers: { "cf-access-jwt-assertion": assertion },
    });
    const res1 = await app.fetch(req1, adminEnv);
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({
      first: { email: adminEmail },
      second: { email: adminEmail },
      third: { email: adminEmail },
    });
    expect(adminLookupCount).toBe(1);

    const req2 = new Request("https://api.kumiro.example/check", {
      headers: { "cf-access-jwt-assertion": assertion },
    });
    const res2 = await app.fetch(req2, adminEnv);
    expect(res2.status).toBe(200);
    expect(adminLookupCount).toBe(2);
  });
});
