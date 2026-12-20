import { describe, it, expect, vi } from "vitest";
import { themes } from "../../brand/src/tokens";
import { assetSurface } from "../src/asset-surface";
import { origins } from "../src/brand";
const urls = origins["prod-kumiro"];
describe("native asset Workers", () => {
  const fixture = {
    ASSETS: {
      fetch: async () =>
        new Response("fixture", {
          headers: {
            "content-type": "text/html",
            "content-security-policy": "style-src 'sha256-fixture'",
          },
        }),
    },
  };
  it("redirects www preserving query, rejects foreign origins and keeps landing CSS hashes", async () => {
    const worker = assetSurface("landing"),
      www = urls.SITE_URL.replace("://", "://www.");
    expect(
      (await worker.fetch(new Request(www + "/docs?x=1"), fixture)).headers.get("location"),
    ).toBe(urls.SITE_URL + "/docs?x=1");
    expect((await worker.fetch(new Request("https://unknown.example.test"), fixture)).status).toBe(
      404,
    );
    const res = await worker.fetch(new Request(urls.SITE_URL + "/vi/404"), fixture);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-security-policy")).toContain("sha256");
    expect(res.headers.get("strict-transport-security")).toContain("63072000");
  });
  it("supports SPA routes but missing assets never masquerade as successful HTML", async () => {
    const worker = assetSurface("console");
    expect(
      (await worker.fetch(new Request(urls.CONSOLE_URL + "/rooms/demo"), fixture)).headers.get(
        "cache-control",
      ),
    ).toBe("private, no-store");
    expect(
      (await worker.fetch(new Request(urls.CONSOLE_URL + "/assets/missing.js"), fixture)).status,
    ).toBe(404);
    expect(
      (await worker.fetch(new Request(urls.CONSOLE_URL + "/", { method: "POST" }), fixture)).status,
    ).toBe(405);
  });
  it("hands the console its own Access token only, never on other surfaces", async () => {
    const jwt = "aaa.bbb.ccc";
    const console = assetSurface("console");
    const ok = await console.fetch(
      new Request(urls.CONSOLE_URL + "/__access/assertion", {
        headers: { "cf-access-jwt-assertion": jwt },
      }),
      fixture,
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ assertion: jwt });
    expect(ok.headers.get("cache-control")).toBe("private, no-store");
    expect(ok.headers.get("access-control-allow-origin")).toBeNull();
    const none = await console.fetch(
      new Request(urls.CONSOLE_URL + "/__access/assertion"),
      fixture,
    );
    expect(none.status).toBe(404);
    const landing = await assetSurface("landing").fetch(
      new Request(urls.SITE_URL + "/__access/assertion", {
        headers: { "cf-access-jwt-assertion": jwt },
      }),
      fixture,
    );
    expect(await landing.text()).toBe("fixture");
  });
  it("includes style-src-attr 'unsafe-inline' alongside style-src 'self' across all surfaces", async () => {
    const plainAssets = {
      ASSETS: {
        fetch: async () =>
          new Response('<!doctype html><div style="display:flex">ok</div>', {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
      },
    };
    for (const [surface, origin] of [
      ["landing", urls.SITE_URL],
      ["console", urls.CONSOLE_URL],
      ["admin", urls.ADMIN_URL],
    ] as const) {
      const res = await assetSurface(surface).fetch(new Request(origin + "/"), plainAssets);
      expect(res.status).toBe(200);
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("style-src 'self'");
      expect(csp).toContain("style-src-attr 'unsafe-inline'");
    }
  });
  it("falls back to index.html 200 for all known landing routes and /docs/* subpaths while returning 404 for unknown paths", async () => {
    const spaAssets = {
      ASSETS: {
        fetch: async (req: Request) => {
          const pathname = new URL(req.url).pathname;
          if (pathname === "/") {
            return new Response("<!doctype html><title>Kumiro</title>", {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          }
          return new Response("Not found", {
            status: 404,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        },
      },
    };
    const landing = assetSurface("landing");
    const validRoutes = [
      "/",
      "/join",
      "/pricing",
      "/docs",
      "/docs/getting-started",
      "/docs/api/rooms_v1",
      "/docs/mcp-guide/",
      "/security",
      "/changelog",
      "/privacy",
      "/terms",
      "/refund",
      "/legal/commerce",
      "/support",
      "/tokushoho",
      "/legal/privacy",
      "/legal/terms",
      "/legal/refund",
      "/status",
      "/for/dev",
      "/for/creator",
      "/for/commerce",
      "/for/research",
      "/for/support",
      "/for/agency",
    ];
    for (const route of validRoutes) {
      const res = await landing.fetch(new Request(urls.SITE_URL + route), spaAssets);
      expect(res.status, `expected 200 for ${route}`).toBe(200);
      expect(await res.text()).toContain("Kumiro");
    }

    for (const unknownRoute of ["/unknown-404", "/for/unknown", "/legal/unknown"]) {
      const res = await landing.fetch(new Request(urls.SITE_URL + unknownRoute), spaAssets);
      expect(res.status, `expected 404 for ${unknownRoute}`).toBe(404);
      expect(res.headers.get("content-type")).toContain("text/html");
      const html = await res.text();
      expect(html).toContain('<meta name="color-scheme" content="light">');
      expect(html).toContain(`<meta name="theme-color" content="${themes.light.bg}">`);
      expect(html).toContain("404");
    }

    const headUnknown = await landing.fetch(
      new Request(urls.SITE_URL + "/unknown-404", { method: "HEAD" }),
      spaAssets,
    );
    expect(headUnknown.status).toBe(404);
    expect(headUnknown.headers.get("content-type")).toContain("text/html");
    expect(await headUnknown.text()).toBe("");

    const missingScript = await landing.fetch(
      new Request(urls.SITE_URL + "/docs/missing.js"),
      spaAssets,
    );
    expect(missingScript.status).toBe(404);
    expect(missingScript.headers.get("content-type")).not.toContain("text/html");

    const foreignRes = await landing.fetch(new Request("https://unknown.example.test/"), spaAssets);
    expect(foreignRes.status).toBe(404);
    expect(foreignRes.headers.get("content-type")).toContain("text/html");
    const foreignHtml = await foreignRes.text();
    expect(foreignHtml).toContain('<meta name="color-scheme" content="light">');
    expect(foreignHtml).toContain(`<meta name="theme-color" content="${themes.light.bg}">`);
  });

  it("caches hashed /assets/* bundles, preserves dotted /app/* SPA routes, normalizes trailing-slash static files, strips 404 HTML etag/content-length, and handles 304 null bodies", async () => {
    let canceledBody = false;
    const assets = {
      ASSETS: {
        fetch: async (req: Request) => {
          const pathname = new URL(req.url).pathname;
          if (pathname === "/") {
            return new Response("<!doctype html><div id='root'></div>", {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          }
          if (pathname === "/assets/app.js") {
            return new Response("export const ok = true;", {
              status: 200,
              headers: { "content-type": "application/javascript; charset=utf-8" },
            });
          }
          if (pathname === "/assets/not-modified.js") {
            const fakeBody = {
              cancel: async () => {
                canceledBody = true;
              },
            };
            return {
              status: 304,
              headers: new Headers({ etag: '"v1"' }),
              body: fakeBody,
            } as unknown as Response;
          }
          return new Response("Not found", {
            status: 404,
            headers: {
              "content-type": "text/plain; charset=utf-8",
              etag: '"stale-404"',
              "content-length": "9",
            },
          });
        },
      },
    };

    const consoleWorker = assetSurface("console");
    const landingWorker = assetSurface("landing");

    const jsRes = await consoleWorker.fetch(
      new Request(urls.CONSOLE_URL + "/assets/app.js"),
      assets,
    );
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");

    const dottedAppRes = await consoleWorker.fetch(
      new Request(urls.CONSOLE_URL + "/app/settings.backup"),
      assets,
    );
    expect(dottedAppRes.status).toBe(200);
    expect(dottedAppRes.headers.get("content-type")).toContain("text/html");
    expect(dottedAppRes.headers.get("cache-control")).toBe("private, no-store");
    expect(await dottedAppRes.text()).toContain("id='root'");

    const trailingFavicon = await consoleWorker.fetch(
      new Request(urls.CONSOLE_URL + "/favicon.ico/"),
      assets,
    );
    expect(trailingFavicon.status).toBe(404);
    expect(trailingFavicon.headers.get("content-type")).toContain("text/plain");

    const landing404 = await landingWorker.fetch(
      new Request(urls.SITE_URL + "/does-not-exist"),
      assets,
    );
    expect(landing404.status).toBe(404);
    expect(landing404.headers.get("content-type")).toContain("text/html");
    expect(landing404.headers.get("etag")).toBeNull();
    expect(landing404.headers.get("content-length")).toBeNull();

    const notModified = await consoleWorker.fetch(
      new Request(urls.CONSOLE_URL + "/assets/not-modified.js"),
      assets,
    );
    expect(notModified.status).toBe(304);
    expect(notModified.body).toBeNull();
    expect(canceledBody).toBe(true);
  });

  it("rejects malformed/traversal BFF paths with 400 and blocks admin/webhook routes with 404", async () => {
    const forwarded: string[] = [];
    const env = {
      ...fixture,
      API: {
        fetch: async (req: Request) => {
          forwarded.push(req.url);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    };
    const consoleWorker = assetSurface("console");

    for (const badPath of ["/api//evil.com/x", "/api//evil.com:99999", "/api/\\evil"]) {
      const res = await consoleWorker.fetch(new Request(urls.CONSOLE_URL + badPath), env);
      expect(res.status, `expected 400 for ${badPath}`).toBe(400);
      expect(res.headers.get("cache-control")).toContain("no-store");
      expect(await res.json()).toEqual({
        error: { code: "INVALID_PATH", message: "Invalid API path." },
      });
    }

    // Literal backslash or control char inside parsed pathname is also rejected with 400.
    const RealURL = globalThis.URL;
    for (const rawPathname of ["/api/foo\\bar", "/api/foo\x00bar", "/api/foo\r\nbar"]) {
      vi.stubGlobal(
        "URL",
        class MockURL extends RealURL {
          override get pathname() {
            return this.href.startsWith(urls.CONSOLE_URL + "/api/probe")
              ? rawPathname
              : super.pathname;
          }
        },
      );
      try {
        const res = await consoleWorker.fetch(new Request(urls.CONSOLE_URL + "/api/probe"), env);
        expect(res.status, `expected 400 for ${JSON.stringify(rawPathname)}`).toBe(400);
        expect(res.headers.get("cache-control")).toContain("no-store");
        expect(await res.json()).toEqual({
          error: { code: "INVALID_PATH", message: "Invalid API path." },
        });
      } finally {
        vi.stubGlobal("URL", RealURL);
      }
    }

    for (const blockedPath of [
      "/api/admin",
      "/api/admin/orgs",
      "/api/billing/webhook",
      "/api/billing/v2/webhook",
      "/api/billing/webhook/",
      "/api/foo/../admin/orgs",
    ]) {
      const res = await consoleWorker.fetch(new Request(urls.CONSOLE_URL + blockedPath), env);
      expect(res.status, `expected 404 for ${blockedPath}`).toBe(404);
      expect(res.headers.get("cache-control")).toContain("no-store");
      expect(await res.json()).toEqual({
        error: { code: "NOT_FOUND", message: "Not found." },
      });
    }
    expect(forwarded).toEqual([]);

    const okRes = await consoleWorker.fetch(new Request(urls.CONSOLE_URL + "/api/health?a=1"), env);
    expect(okRes.status).toBe(200);
    expect(forwarded).toEqual([urls.API_URL + "/health?a=1"]);
  });

  it("allows Cloudflare Turnstile on landing CSP only and adds explicit wss:// console host to console CSP", async () => {
    const plainAssets = {
      ASSETS: {
        fetch: async () =>
          new Response("<!doctype html><div>ok</div>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
      },
    };
    const parseDirectives = (csp: string) =>
      Object.fromEntries(
        csp.split(";").map((part) => {
          const [name, ...rest] = part.trim().split(/\s+/);
          return [name ?? "", rest.join(" ")];
        }),
      );

    const landingRes = await assetSurface("landing").fetch(
      new Request(urls.SITE_URL + "/"),
      plainAssets,
    );
    const landingCsp = parseDirectives(landingRes.headers.get("content-security-policy") ?? "");
    expect(landingCsp["script-src"]).toContain("https://challenges.cloudflare.com");
    expect(landingCsp["connect-src"]).toContain("https://challenges.cloudflare.com");
    expect(landingCsp["frame-src"]).toContain("https://challenges.cloudflare.com");

    const consoleRes = await assetSurface("console").fetch(
      new Request(urls.CONSOLE_URL + "/"),
      plainAssets,
    );
    const consoleCsp = parseDirectives(consoleRes.headers.get("content-security-policy") ?? "");
    expect(consoleCsp["frame-src"]).toBe("'none'");
    expect(consoleCsp["script-src"]).not.toContain("challenges.cloudflare.com");
    expect(consoleCsp["connect-src"]).toContain("'self'");
    expect(consoleCsp["connect-src"]).toContain(urls.API_URL);
    expect(consoleCsp["connect-src"]).toContain(urls.API_URL.replace(/^https:/, "wss:"));
    expect(consoleCsp["connect-src"]).toContain(urls.CONSOLE_URL.replace(/^https:/, "wss:"));

    const adminRes = await assetSurface("admin").fetch(
      new Request(urls.ADMIN_URL + "/"),
      plainAssets,
    );
    const adminCsp = parseDirectives(adminRes.headers.get("content-security-policy") ?? "");
    expect(adminCsp["frame-src"]).toBe("'none'");
    expect(adminCsp["script-src"]).not.toContain("challenges.cloudflare.com");
    expect(adminCsp["connect-src"]).not.toContain("challenges.cloudflare.com");
  });
});
