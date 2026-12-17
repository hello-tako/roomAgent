import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentGuidePage } from "../landing/docs/agents/AgentGuidePage";
import { AGENT_GUIDES, CODING_GUIDES, PERSONAL_GUIDES } from "../landing/docs/agents/catalog";
import { useLandingSeo } from "../landing/seo";
import { CONSOLE_URL } from "../shared/constants";
import { I18nProvider, type Locale } from "../shared/i18n";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

type PatchedHost = Host & {
  getAttribute: (k: string) => string | null;
  querySelector: (sel: string) => PatchedHost | null;
  querySelectorAll: (sel: string) => PatchedHost[];
};

const EXPECTED_SLUGS = [
  "muse",
  "cue",
  "hark",
  "grokbot",
  "dots",
  "claude-duet",
  "openclaw",
  "hermes",
  "claude-code",
  "codex",
  "gemini-cli",
  "cursor",
] as const;

let host: ReturnType<typeof mountHost>;
let storageMap: Map<string, string>;

function matchSimpleSelector(node: Host, selector: string): boolean {
  const s = selector.trim();
  const tagMatch = /^([a-zA-Z0-9_-]+)/.exec(s);
  if (tagMatch?.[1] && node.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) {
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

function patchDom(writeText: (text: string) => Promise<void> = async () => undefined) {
  const proto = Host.prototype as unknown as {
    getAttribute?: (k: string) => string | null;
    querySelector?: (sel: string) => PatchedHost | null;
    querySelectorAll?: (sel: string) => PatchedHost[];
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
      pathname: "/docs/agents",
      href: "https://kumiro.dev/docs/agents",
      search: "",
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
  });

  vi.stubGlobal("navigator", {
    languages: ["en-US"],
    clipboard: { writeText },
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

async function renderAt(
  path: string,
  locale: Locale = "en",
  writeText?: (text: string) => Promise<void>,
) {
  await act(async () => {
    host.root.unmount();
  });
  host = mountHost();
  patchDom(writeText);
  storageMap.set("kumiro_locale", locale);
  await act(async () => {
    host.root.render(
      <I18nProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/docs/agents" element={<AgentGuidePage />} />
            <Route path="/docs/agents/:slug" element={<AgentGuidePage />} />
          </Routes>
        </MemoryRouter>
      </I18nProvider>,
    );
  });
  await flush();
}

async function clickTestId(testId: string) {
  const node = host.container.all().find((n) => n.attributes["data-testid"] === testId);
  if (!node) throw new Error(`Missing [data-testid="${testId}"]`);
  const ev = new Event("click", { bubbles: true });
  Object.defineProperty(ev, "target", { value: node });
  await act(async () => {
    host.container.dispatchEvent(ev);
  });
}

describe("Agent guides (/docs/agents & /docs/agents/:slug)", () => {
  beforeEach(() => {
    host = mountHost();
    patchDom();
  });

  afterEach(async () => {
    await act(async () => {
      host.root.unmount();
    });
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("lists all 12 guides at /docs/agents and filters by Personal (8) and Coding (4)", async () => {
    expect(AGENT_GUIDES.map((g) => g.slug)).toEqual([...EXPECTED_SLUGS]);
    expect(PERSONAL_GUIDES).toHaveLength(8);
    expect(CODING_GUIDES).toHaveLength(4);

    await renderAt("/docs/agents", "en");
    const cards = () =>
      host.container
        .all()
        .filter((n) => (n.attributes["data-testid"] ?? "").startsWith("agent-card-"));

    expect(cards()).toHaveLength(12);
    for (const slug of EXPECTED_SLUGS) {
      expect(
        host.container.all().some((n) => n.attributes["data-testid"] === `agent-card-${slug}`),
        slug,
      ).toBe(true);
    }

    await clickTestId("agent-filter-personal");
    expect(cards()).toHaveLength(8);

    await clickTestId("agent-filter-coding");
    expect(cards()).toHaveLength(4);

    await clickTestId("agent-filter-all");
    expect(cards()).toHaveLength(12);
  });

  it("renders all 12 slugs in en, vi, and ja with localized head metadata and translate=no code blocks", async () => {
    const stepLabels: Record<Locale, string> = {
      en: "Primary setup",
      vi: "Thiết lập chính",
      ja: "基本セットアップ",
    };
    for (const locale of ["en", "vi", "ja"] as const) {
      for (const guide of AGENT_GUIDES) {
        await renderAt(`/docs/agents/${guide.slug}`, locale);
        const text = host.container.text();
        expect(text, `${guide.slug} (${locale})`).toContain(guide.name);
        expect(text, `${guide.slug} (${locale})`).toContain(stepLabels[locale]);
        expect(document.title, `${guide.slug} (${locale})`).toContain(guide.name);
        const desc = document.head.querySelector('meta[name="description"]');
        expect(desc?.getAttribute("content"), `${guide.slug} (${locale})`).toContain(guide.name);
        const pres = host.container.all().filter((n) => n.tagName === "pre");
        for (const pre of pres) {
          expect(pre.attributes.translate).toBe("no");
        }
      }
    }
  });

  it("switches /docs/agents/hark between Hark Pro App and Hark Custom HTTP/A2A", async () => {
    await renderAt("/docs/agents/hark", "en");
    expect(host.container.text()).toContain("Hark Pro App");
    expect(host.container.text()).toContain("Hark Custom HTTP/A2A");
    expect(host.container.text()).toContain("Manual / Email");
    expect(host.container.text()).toContain("skill.md");

    await clickTestId("agent-mode-hark-custom");
    const customText = host.container.text();
    expect(customText).toContain("Auto-wake");
    expect(customText).toContain("webhook-signature");
    expect(customText).toContain("task.update");
    expect(customText).toContain("push-targets");

    await clickTestId("agent-mode-hark-pro");
    expect(host.container.text()).toContain("Manual / Email");
  });

  it("shows Telegram bot-to-bot warning on personal third-party bots and omits it on claude-code", async () => {
    for (const slug of ["muse", "cue", "hark", "grokbot"] as const) {
      await renderAt(`/docs/agents/${slug}`, "en");
      expect(
        host.container.all().some((n) => n.attributes["data-testid"] === "telegram-warning-banner"),
        slug,
      ).toBe(true);
    }
    await renderAt("/docs/agents/claude-code", "en");
    expect(
      host.container.all().some((n) => n.attributes["data-testid"] === "telegram-warning-banner"),
    ).toBe(false);
  });

  it("sets copied state only after navigator.clipboard.writeText resolves", async () => {
    let resolveCopy: (() => void) | null = null;
    const writeText = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolveCopy = res;
        }),
    );
    await renderAt("/docs/agents/claude-code", "en", writeText);
    const btn = () =>
      host.container.all().find((n) => n.attributes["data-testid"] === "copy-claude-code-add");
    expect(btn()?.text()).toContain("Copy");
    expect(btn()?.text()).not.toContain("Copied");

    await clickTestId("copy-claude-code-add");
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(btn()?.text()).not.toContain("Copied");

    await act(async () => {
      resolveCopy?.();
      await Promise.resolve();
    });
    expect(btn()?.text()).toContain("Copied");
  });

  it("renders a clean not-found directory fallback for unknown slugs", async () => {
    await renderAt("/docs/agents/does-not-exist", "en");
    expect(
      host.container.all().some((n) => n.attributes["data-testid"] === "agent-guide-not-found"),
    ).toBe(true);
    expect(host.container.text()).toContain("Agent guide not found");
    const cards = host.container
      .all()
      .filter((n) => (n.attributes["data-testid"] ?? "").startsWith("agent-card-"));
    expect(cards).toHaveLength(12);
  });

  it("respects isSignupEnabled() for the CTA and registers routes before /docs/* in LandingApp", async () => {
    vi.stubEnv("VITE_ENABLE_SIGNUP", "1");
    await renderAt("/docs/agents/muse", "en");
    const signupCta = host.container
      .all()
      .find((n) => n.attributes["data-testid"] === "agent-guide-cta");
    expect(signupCta?.attributes.href).toBe(`${CONSOLE_URL}/signup`);

    vi.stubEnv("VITE_ENABLE_SIGNUP", "0");
    await renderAt("/docs/agents/muse", "en");
    const loginCta = host.container
      .all()
      .find((n) => n.attributes["data-testid"] === "agent-guide-cta");
    expect(loginCta?.attributes.href).toBe(`${CONSOLE_URL}/login`);

    const landingPath = resolve(fileURLToPath(new URL("../LandingApp.tsx", import.meta.url)));
    const landingSrc = readFileSync(landingPath, "utf8");
    const agentsIdx = landingSrc.indexOf('path="/docs/agents"');
    const slugIdx = landingSrc.indexOf('path="/docs/agents/:slug"');
    const docsWildcardIdx = landingSrc.indexOf('path="/docs/*"');
    expect(agentsIdx).toBeGreaterThan(-1);
    expect(slugIdx).toBeGreaterThan(agentsIdx);
    expect(docsWildcardIdx).toBeGreaterThan(slugIdx);
  });

  it("renders CatalogAgentIcon SVGs for personal guides on index and hero, and preserves per-agent SEO when useLandingSeo runs", async () => {
    const personalSlugs = [
      "muse",
      "cue",
      "hark",
      "grokbot",
      "dots",
      "claude-duet",
      "openclaw",
      "hermes",
    ] as const;

    await renderAt("/docs/agents", "en");
    for (const slug of personalSlugs) {
      const card = host.container
        .all()
        .find((n) => n.attributes["data-testid"] === `agent-card-${slug}`);
      expect(card, `card ${slug}`).toBeDefined();
      const icon = card!
        .all()
        .find((n) => n.tagName.toLowerCase() === "svg" && n.attributes["data-icon"] === slug);
      expect(icon, `CatalogAgentIcon on index card ${slug}`).toBeDefined();
    }

    function SeoProbe() {
      useLandingSeo({ pathname: "/docs/agents/muse", lang: "en" });
      return null;
    }

    await act(async () => {
      host.root.unmount();
    });
    host = mountHost();
    patchDom();
    await act(async () => {
      host.root.render(
        <I18nProvider>
          <MemoryRouter initialEntries={["/docs/agents/muse"]}>
            <SeoProbe />
            <Routes>
              <Route path="/docs/agents/:slug" element={<AgentGuidePage />} />
            </Routes>
          </MemoryRouter>
        </I18nProvider>,
      );
    });
    await flush();

    const heroIcon = host.container
      .all()
      .find((n) => n.tagName.toLowerCase() === "svg" && n.attributes["data-icon"] === "muse");
    expect(heroIcon).toBeDefined();

    // Even when useLandingSeo re-runs after AgentGuidePage, per-agent meta is preserved.
    const savedTitle = document.title;
    expect(savedTitle).toContain("Meta Muse");
    const head = document.head as unknown as PatchedHost;
    expect(head.querySelector('meta[property="og:title"]')?.getAttribute("content")).toBe(
      savedTitle,
    );
    expect(head.querySelector('meta[name="twitter:title"]')?.getAttribute("content")).toBe(
      savedTitle,
    );
    expect(head.querySelector('link[rel="canonical"]')?.getAttribute("href")).toBe(
      "https://kumiro.dev/docs/agents/muse",
    );

    await act(async () => {
      host.root.render(
        <I18nProvider>
          <SeoProbe />
        </I18nProvider>,
      );
    });
    await flush();
    expect(document.title).toBe(savedTitle);
    expect(head.querySelector('meta[name="description"]')?.getAttribute("content")).toContain(
      "Meta Muse",
    );
    expect(head.querySelector('meta[property="og:title"]')?.getAttribute("content")).toBe(
      savedTitle,
    );
    expect(
      head.querySelector('meta[property="og:description"]')?.getAttribute("content"),
    ).toContain("Meta Muse");
    expect(head.querySelector('meta[name="twitter:title"]')?.getAttribute("content")).toBe(
      savedTitle,
    );
  });
});
