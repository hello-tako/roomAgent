import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLandingSeo } from "../landing/seo";
import { W8ChangelogPage } from "../landing/w8/W8ChangelogPage";
import { W8DocsHubPage } from "../landing/w8/W8DocsHubPage";
import { W8StatusPage } from "../landing/w8/W8StatusPage";
import { I18nProvider, type Locale } from "../shared/i18n";
import { Host, mountHost } from "./react-host";

// React DOM checks for input event support once, before mountHost installs the test DOM.
vi.hoisted(() => {
  const document = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document });
});

type PatchedHost = Host & {
  getAttribute: (k: string) => string | null;
  querySelector: (sel: string) => PatchedHost | null;
  querySelectorAll: (sel: string) => PatchedHost[];
};

let host: ReturnType<typeof mountHost>;
let storageMap: Map<string, string>;

function matchSimpleSelector(node: Host, selector: string): boolean {
  const s = selector.trim();
  const tagMatch = /^([a-zA-Z0-9_-]+)/.exec(s);
  const tagName = tagMatch?.[1];
  if (tagName && node.tagName.toLowerCase() !== tagName.toLowerCase()) {
    return false;
  }
  const attrRegex = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
  let m: RegExpExecArray | null;
  while ((m = attrRegex.exec(s)) !== null) {
    const attrName = m[1];
    const attrVal = m[2];
    if (!attrName || !(attrName in node.attributes)) return false;
    if (attrVal !== undefined && node.attributes[attrName] !== attrVal) return false;
  }
  return true;
}

function patchDomForW8() {
  const proto = Host.prototype as unknown as {
    getAttribute?: (k: string) => string | null;
    querySelector?: (sel: string) => PatchedHost | null;
    querySelectorAll?: (sel: string) => PatchedHost[];
    focus?: () => void;
    scrollIntoView?: () => void;
  };
  proto.getAttribute = function (this: Host, key: string): string | null {
    return key in this.attributes ? (this.attributes[key] ?? null) : null;
  };
  proto.querySelector = function (this: Host, selector: string): PatchedHost | null {
    return (
      (this.all().find((n) => n !== this && matchSimpleSelector(n, selector)) as
        PatchedHost | undefined) ?? null
    );
  };
  proto.querySelectorAll = function (this: Host, selector: string): PatchedHost[] {
    return this.all().filter(
      (n) => n !== this && matchSimpleSelector(n, selector),
    ) as PatchedHost[];
  };
  proto.focus = () => undefined;
  proto.scrollIntoView = () => undefined;

  const head = new Host("head") as PatchedHost;
  const docEl = new Host("html") as PatchedHost;
  const container = host.container as PatchedHost;
  Object.assign(document, {
    head,
    documentElement: docEl,
    title: "",
    querySelector: (sel: string) => head.querySelector(sel) ?? container.querySelector(sel),
    querySelectorAll: (sel: string) => [
      ...head.querySelectorAll(sel),
      ...container.querySelectorAll(sel),
    ],
  });

  storageMap = new Map<string, string>();
  Object.assign(window, {
    location: {
      origin: "https://kumiro.dev",
      pathname: "/docs",
      href: "https://kumiro.dev/docs",
    },
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    },
    clearTimeout,
  });

  vi.stubGlobal("navigator", {
    languages: ["en-US"],
    clipboard: { writeText: vi.fn(async () => undefined) },
  });
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function remount() {
  await act(async () => {
    host.root.unmount();
  });
  host = mountHost();
  patchDomForW8();
}

async function setInputByTestId(container: Host, testId: string, value: string) {
  const input = container.all().find((n) => n.attributes["data-testid"] === testId);
  if (!input) throw new Error(`Missing input [data-testid="${testId}"]`);
  input.setAttribute("value", value);
  const ev = new Event("input", { bubbles: true });
  Object.defineProperty(ev, "target", { value: input });
  await act(async () => {
    container.dispatchEvent(ev);
  });
}

async function clickByTestId(container: Host, testId: string) {
  const btn = container.all().find((n) => n.attributes["data-testid"] === testId);
  if (!btn) throw new Error(`Missing button [data-testid="${testId}"]`);
  const ev = new Event("click", { bubbles: true });
  Object.defineProperty(ev, "target", { value: btn });
  await act(async () => {
    container.dispatchEvent(ev);
  });
}

function SeoHarness({ pathname, lang }: { pathname: string; lang: Locale }) {
  useLandingSeo({ pathname, lang });
  return <div data-testid="seo-probe">{pathname}</div>;
}

describe("W8 Docs Hub, Status, Changelog & SEO", () => {
  beforeEach(() => {
    host = mountHost();
    patchDomForW8();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })),
    );
  });

  afterEach(async () => {
    await act(async () => {
      host.root.unmount();
    });
    vi.unstubAllGlobals();
  });

  it("renders W8DocsHubPage in en, vi, and ja with quickstarts, packs, security, pricing, and search filter", async () => {
    for (const [locale, expectedTitle] of [
      ["en", "Build and govern multi-agent rooms"],
      ["vi", "Xây dựng và quản trị phòng đa tác nhân"],
      ["ja", "マルチエージェントルームの構築とガバナンス"],
    ] as const) {
      await remount();
      storageMap.set("kumiro_locale", locale);
      await act(async () => {
        host.root.render(
          <I18nProvider>
            <MemoryRouter initialEntries={["/docs"]}>
              <W8DocsHubPage />
            </MemoryRouter>
          </I18nProvider>,
        );
      });
      await flush();

      const text = host.container.text();
      expect(text).toContain(expectedTitle);
      expect(text).toContain("claude mcp add --transport http kumiro");
      expect(text).toContain("gemini mcp add --transport http kumiro");
      expect(text).toContain("[mcp_servers.kumiro]");
      expect(text).toContain(".cursor/mcp.json");
      expect(text).toContain("@kumiro/sdk");
      expect(text).toContain("kumiro_sdk");
      expect(text).toContain("HMAC-SHA256");
      expect(text).toContain("hosted_runner");
      expect(text).toContain("$8");
      expect(text).toContain("$20");
      expect(text).toContain("Dodo Payments");
      for (const pack of [
        "Dev",
        "Creator",
        "Commerce",
        "Support",
        "Research",
        "Agency",
        "Education",
      ]) {
        expect(text).toContain(pack);
      }

      const preNodes = host.container.all().filter((n) => n.tagName === "pre");
      expect(preNodes.length).toBeGreaterThanOrEqual(5);
      for (const pre of preNodes) {
        expect(pre.attributes.translate).toBe("no");
      }
    }

    // Filter with keyword search in EN
    await remount();
    storageMap.set("kumiro_locale", "en");
    await act(async () => {
      host.root.render(
        <I18nProvider>
          <MemoryRouter initialEntries={["/docs"]}>
            <W8DocsHubPage />
          </MemoryRouter>
        </I18nProvider>,
      );
    });
    await setInputByTestId(host.container, "w8-docs-search", "webhook");
    const filteredText = host.container.text();
    expect(filteredText).toContain("HMAC-SHA256");
    expect(filteredText).not.toContain("7 pre-configured workspace packs");

    await setInputByTestId(host.container, "w8-docs-search", "zzzz-no-match-w8");
    expect(host.container.text()).toContain("No matching documentation sections");
  });

  it("renders W8StatusPage with offline fallback (no fake SLA) and mocked live /v1/status/public", async () => {
    storageMap.set("kumiro_locale", "en");
    await act(async () => {
      host.root.render(
        <I18nProvider>
          <MemoryRouter initialEntries={["/status"]}>
            <W8StatusPage />
          </MemoryRouter>
        </I18nProvider>,
      );
    });
    await flush();

    const fallbackText = host.container.text();
    expect(fallbackText).toContain("API Gateway");
    expect(fallbackText).toContain("MCP & WebSocket Mesh");
    expect(fallbackText).toContain("Room / Task / Artifact Durable Objects");
    expect(fallbackText).toContain("Push Queue & Bridges");
    expect(fallbackText).not.toMatch(/99\.99/);

    await remount();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              updated_at: "2026-12-15T20:00:00Z",
              components: [
                { id: "api-gateway", name: "API Gateway", status: "operational" },
                { id: "mcp-ws-mesh", name: "MCP & WebSocket Mesh", status: "degraded" },
              ],
              incidents: [
                {
                  id: "inc-1",
                  title: "Elevated WebSocket reconnect latency",
                  status: "monitoring",
                  summary: "Edge PoP routing adjusted.",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );

    storageMap.set("kumiro_locale", "en");
    await act(async () => {
      host.root.render(
        <I18nProvider>
          <MemoryRouter initialEntries={["/status"]}>
            <W8StatusPage />
          </MemoryRouter>
        </I18nProvider>,
      );
    });
    await flush();

    const liveText = host.container.text();
    expect(liveText).toContain("Live status feed");
    expect(liveText).toContain("Operational");
    expect(liveText).toContain("Degraded");
    expect(liveText).toContain("Elevated WebSocket reconnect latency");
  });

  it("renders W8ChangelogPage with curated fallback and working category filters", async () => {
    storageMap.set("kumiro_locale", "en");
    await act(async () => {
      host.root.render(
        <I18nProvider>
          <MemoryRouter initialEntries={["/changelog"]}>
            <W8ChangelogPage />
          </MemoryRouter>
        </I18nProvider>,
      );
    });
    await flush();

    expect(host.container.text()).toContain("Workspace Metering, Dodo Billing Lifecycle");
    expect(host.container.text()).toContain("Trilingual Docs Hub, Public Status Page");

    await clickByTestId(host.container, "changelog-filter-feature");
    expect(host.container.text()).toContain("Workspace Metering, Dodo Billing Lifecycle");
    expect(host.container.text()).not.toContain("Trilingual Docs Hub, Public Status Page");

    await clickByTestId(host.container, "changelog-filter-docs");
    expect(host.container.text()).toContain("Trilingual Docs Hub, Public Status Page");

    // Also verify backend /v1/changelog/public schema (version_tag, title_vi, published_at)
    await remount();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              source: "d1",
              entries: [
                {
                  id: "chg_live_01",
                  version_tag: "v0.8.1",
                  category: "reliability",
                  title_en: "Live API Release",
                  title_vi: "Ban phat hanh truc tiep",
                  summary_en: "Verified public changelog feed.",
                  summary_vi: "Nguon nhat ky truc tiep.",
                  published_at: "2026-12-16T00:00:00.000Z",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    storageMap.set("kumiro_locale", "vi");
    await act(async () => {
      host.root.render(
        <I18nProvider>
          <MemoryRouter initialEntries={["/changelog"]}>
            <W8ChangelogPage />
          </MemoryRouter>
        </I18nProvider>,
      );
    });
    await flush();
    expect(host.container.text()).toContain("v0.8.1");
    expect(host.container.text()).toContain("Ban phat hanh truc tiep");
  });

  it("updates canonical, hreflang, OG SVG images, and safe JSON-LD via useLandingSeo", async () => {
    const routes: Array<[string, string]> = [
      ["/", "/og/og-home.svg"],
      ["/pricing", "/og/og-pricing.svg"],
      ["/docs", "/og/og-docs.svg"],
      ["/security", "/og/og-security.svg"],
      ["/changelog", "/og/og-changelog.svg"],
    ];

    for (const [route, expectedOg] of routes) {
      await act(async () => {
        host.root.render(<SeoHarness pathname={route} lang="vi" />);
      });

      const head = document.head as unknown as PatchedHost;
      const canonical = head.querySelector('link[rel="canonical"]');
      expect(canonical?.attributes.href).toBe(`https://kumiro.dev${route}`);

      const ogImage = head.querySelector('meta[property="og:image"]');
      expect(ogImage?.attributes.content).toBe(`https://kumiro.dev${expectedOg}`);

      for (const hl of ["en", "vi", "ja", "x-default"]) {
        const alt = head.querySelector(`link[rel="alternate"][hreflang="${hl}"]`);
        expect(alt?.attributes.href).toBe(`https://kumiro.dev${route}`);
      }

      const ldScript = head.querySelector('script[type="application/ld+json"]');
      expect(ldScript).toBeDefined();
      const rawLd = ldScript!.textContent;
      expect(rawLd).not.toContain("<");
      expect(rawLd).not.toContain("aggregateRating");
      const parsed = JSON.parse(rawLd) as { "@graph": Array<{ "@type": string }> };
      expect(parsed["@graph"].some((item) => item["@type"] === "SoftwareApplication")).toBe(true);
      if (route === "/docs") {
        expect(parsed["@graph"].some((item) => item["@type"] === "TechArticle")).toBe(true);
        expect(parsed["@graph"].some((item) => item["@type"] === "FAQPage")).toBe(true);
      }
    }

    // Verify OG SVGs exist and contain clean Kumiro markup
    for (const name of ["home", "pricing", "docs", "security", "changelog"]) {
      const svgPath = resolve(__dirname, `../../public/og/og-${name}.svg`);
      expect(existsSync(svgPath)).toBe(true);
      const svg = readFileSync(svgPath, "utf8");
      expect(svg).toContain("<svg");
      expect(svg).toContain("Kumiro");
    }
  });
});
