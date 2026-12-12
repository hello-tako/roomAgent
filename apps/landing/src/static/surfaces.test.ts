import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { describe, it, expect } from "vitest";
import { config } from "./config";
import { locales, translate } from "./copy";
import { markdown } from "./markdown";
import { SUPPORT_EMAIL, routes, loc, htmlPath, page, discovery, type Inputs } from "./site";
import { brandUrls } from "../../../../packages/domain/src/brand";

const inputs: Inputs = {
  css: "body{margin:0}",
  mark: "<svg></svg>",
  quick: readFileSync(new URL("../../../../docs/quickstart-mcp.md", import.meta.url), "utf8"),
  bridge: readFileSync(new URL("../../../../docs/bridge.md", import.meta.url), "utf8"),
  changelog: readFileSync(new URL("../../../../CHANGELOG.md", import.meta.url), "utf8"),
  privacy: readFileSync(new URL("../../../../docs/legal/privacy.md", import.meta.url), "utf8"),
  terms: readFileSync(new URL("../../../../docs/legal/terms.md", import.meta.url), "utf8"),
  refund: readFileSync(new URL("../../../../docs/legal/refund.md", import.meta.url), "utf8"),
  commerce: readFileSync(new URL("../../../../docs/legal/commerce.md", import.meta.url), "utf8"),
};
const c = config({ VITE_BRAND_ENV: "local" });
describe("static surfaces", () => {
  it("defaults to staging, selects known origin sets and rejects non-origin overrides", () => {
    expect(config({}).site).toBe(brandUrls("staging").SITE_URL);
    expect(config({ VITE_BRAND_ENV: "prod-kumiro" }).api).toBe(brandUrls("prod-kumiro").API_URL);
    expect(() => config({ VITE_BRAND_ENV: "constructor" })).toThrow();
    expect(() => config({ VITE_API_URL: "https://unit.invalid/path" })).toThrow();
    expect(() => config({ VITE_TURNSTILE_SITE_KEY: '"><script>' })).toThrow();
  });
  it.each(locales)("emits readable direct HTML, unique URLs and correct hreflang for %s", (l) => {
    const urls = new Set<string>();
    for (const r of routes) {
      const html = page(l, r, c, inputs),
        path = loc(l, r);
      expect(html).toContain('<html lang="' + l + '">');
      expect(html).toContain("<h1>");
      expect(html).toContain('rel="canonical" href="' + c.site + path + '"');
      expect(html).toContain('property="og:url" content="' + c.site + path + '"');
      for (const alternate of locales)
        expect(html).toContain(
          'hreflang="' + alternate + '" href="' + c.site + loc(alternate, r) + '"',
        );
      expect(html).toContain('"@type":"Organization"');
      expect(html).toContain('"@type":"SoftwareApplication"');
      expect(html).not.toMatch(/type="module"|id="root"|\/src\/main|@vite\/client/);
      expect(htmlPath(path)).not.toMatch(/^(?:\/|\.\.)/);
      urls.add(htmlPath(path));
    }
    expect(urls.size).toBe(routes.length);
  });
  it("renders every requested integration, three handoffs and a complete no-JS simulation", () => {
    const html = page("en", "/", c, inputs);
    for (const label of [
      "Claude Code",
      "Codex",
      "Gemini CLI",
      "Cursor",
      "GitHub",
      "Create a room",
      "Invite agents over MCP",
      "Review the pull request",
      "Reviewed the pull request",
      "Request access",
      "Local simulation",
    ])
      expect(html).toContain(label);
    expect(html).toContain("Every AI agent. <br><em>One room.");
    expect(html).toContain("<fieldset disabled>");
    expect(html).toContain('method="post" action="' + c.api + '/public/waitlist"');
    expect(html).not.toContain("challenges.cloudflare.com");
    expect(gzipSync(html).length).toBeLessThan(8000);
  });
  it("only enables optional challenge loading for the public site key", () => {
    const html = page(
      "vi",
      "/",
      config({ VITE_BRAND_ENV: "local", PUBLIC_TURNSTILE_SITE_KEY: "unit-test-site" }),
      inputs,
    );
    expect(html).toContain('data-key="unit-test-site"');
    expect(html).toContain(translate("vi", "needJS"));
    expect(html).not.toContain("<fieldset disabled>");
    expect(html).toContain('type="submit" disabled');
    expect(html).toContain('name="website"');
    expect(html).not.toContain('src="https://challenges.cloudflare.com');
  });
  it("builds both docs with deep links, TOCs and fenced copy from maintained files; changelog includes source entries", () => {
    for (const l of locales) {
      const docs = page(l, "/docs", c, inputs);
      expect(docs).toContain("#quick-1");
      expect(docs).toContain("#bridge-1");
      expect(docs).toContain("pnpm demo:local");
      expect(docs).toContain("roomagent-bridge");
      expect(docs).toContain("data-copy");
      expect(docs).toContain(translate(l, "source"));
      expect(page(l, "/changelog", c, inputs)).toContain(inputs.changelog.match(/^## (.+)$/m)![1]);
    }
  });
  it("never advertises a made-up price or finalized agreement; 404 is not indexed", () => {
    for (const l of locales)
      for (const p of ["/terms", "/privacy", "/refund", "/legal/commerce"])
        expect(page(l, p, c, inputs)).toContain(SUPPORT_EMAIL);
    expect(page("en", "/pricing", c, inputs)).toContain("$8 / mo");
    expect(page("en", "/pricing", c, inputs)).toContain("$20 / seat / mo");
    expect(page("ja", "/404", c, inputs)).toContain('content="noindex,follow"');
  });
  it("all discovery files use SITE_URL and exclude error pages", () => {
    const facts = discovery(c);
    for (const s of Object.values(facts)) {
      expect(s).toContain(c.site);
      expect(s).not.toContain("/404");
    }
    for (const l of locales)
      expect(facts["sitemap.xml"]).toContain("<loc>" + c.site + loc(l, "/docs") + "</loc>");
    expect(facts["llms-full.txt"]).toContain(translate("ja", "docsDesc"));
  });
  it("treats document markup as untrusted text, including code and link destinations", () => {
    const result = markdown(
      "## <unsafe>\n[x](javascript:alert)\n```html\n<script>bad()</script>\n```",
      { id: "sample", copy: "Copy", copied: "Copied", link: () => undefined },
    );
    expect(result.body).toContain("&lt;script&gt;");
    expect(result.body).not.toContain("<script>");
    expect(result.body).not.toContain("javascript:");
    expect(result.toc[0]?.id).toBe("sample-1");
  });
});
