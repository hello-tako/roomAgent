import { describe, it, expect } from "vitest";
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
});
