import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactElement } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PLANS, formatUsd } from "../../../../packages/domain/src/plans";
import HomeBelowFold from "../landing/HomeBelowFold";
import { HomePage } from "../landing/HomePage";
import { LandingLayout } from "../landing/LandingLayout";
import { LiveRoomHeroShowcase } from "../landing/LiveRoomHeroShowcase";
import { PricingPage } from "../landing/SatellitePages";
import { useLandingSeo } from "../landing/seo";
import { I18nProvider, type Locale } from "../shared/i18n";
import { ThemeProvider } from "../shared/theme";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const doc = { oninput: null, cookie: "", createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

const ROOT_DIR = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));

type PatchedHost = Host & {
  getAttribute: (k: string) => string | null;
  querySelector: (sel: string) => PatchedHost | null;
  querySelectorAll: (sel: string) => PatchedHost[];
};

let activeHost: ReturnType<typeof mountHost> | null = null;

function matchSimpleSelector(node: Host, selector: string): boolean {
  const s = selector.trim();
  const tagMatch = /^([a-zA-Z0-9_-]+)/.exec(s);
  if (tagMatch?.[1] && node.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(s)) !== null) {
    const k = m[1];
    const v = m[2];
    if (!k || !(k in node.attributes)) return false;
    if (v !== undefined && node.attributes[k] !== v) return false;
  }
  return true;
}

function setupDom(locale: Locale = "en", path = "/") {
  const host = mountHost();
  activeHost = host;
  const proto = Host.prototype as unknown as {
    getAttribute?: (k: string) => string | null;
    querySelector?: (sel: string) => PatchedHost | null;
    querySelectorAll?: (sel: string) => PatchedHost[];
    focus?: () => void;
    scrollIntoView?: () => void;
  };
  proto.getAttribute = function (this: Host, key: string) {
    return key in this.attributes ? (this.attributes[key] ?? null) : null;
  };
  proto.querySelector = function (this: Host, sel: string) {
    return (
      (this.all().find((n) => n !== this && matchSimpleSelector(n, sel)) as
        PatchedHost | undefined) ?? null
    );
  };
  proto.querySelectorAll = function (this: Host, sel: string) {
    return this.all().filter((n) => n !== this && matchSimpleSelector(n, sel)) as PatchedHost[];
  };
  proto.focus = () => undefined;
  proto.scrollIntoView = () => undefined;

  const storage = new Map<string, string>();
  const head = new Host("head") as PatchedHost;
  const docEl = new Host("html") as PatchedHost;
  const container = host.container as PatchedHost;

  Object.assign(window, {
    location: {
      origin: "https://kumiro.dev",
      pathname: path,
      search: `?lang=${locale}`,
      href: `https://kumiro.dev${path}?lang=${locale}`,
    },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, String(v));
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    },
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    clearTimeout,
  });
  Object.assign(document, {
    head,
    documentElement: docEl,
    title: "INITIAL_TITLE",
    cookie: "",
    querySelector: (sel: string) => head.querySelector(sel) ?? container.querySelector(sel),
    querySelectorAll: (sel: string) => [
      ...head.querySelectorAll(sel),
      ...container.querySelectorAll(sel),
    ],
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ user: null }), { status: 401 })),
  );
  return host;
}

async function renderView(el: ReactElement) {
  await act(async () => {
    activeHost!.root.render(el);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function byTestId(root: Host, testId: string): Host {
  const found = root.all().find((n) => n.attributes["data-testid"] === testId);
  if (!found) throw new Error(`Missing data-testid="${testId}"`);
  return found;
}

async function clickNode(root: Host, node: Host) {
  const ev = new Event("click", { bubbles: true });
  Object.defineProperty(ev, "target", { value: node });
  await act(async () => {
    root.dispatchEvent(ev);
  });
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="loc-probe">{`${loc.pathname}${loc.search}${loc.hash}`}</div>;
}

function SeoHarness({ pathname, lang }: { pathname: string; lang: Locale }) {
  useLandingSeo({ pathname, lang });
  return null;
}

afterEach(async () => {
  if (activeHost) {
    await act(async () => {
      activeHost?.root.unmount();
    });
    activeHost = null;
  }
  const flags = globalThis as { __KUMIRO_ULTRA_FLAGS__?: Record<string, boolean> };
  delete flags.__KUMIRO_ULTRA_FLAGS__;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const FORBIDDEN_DEMO_RE =
  /V10 LIVE|Tarjan SCC|RFC 9449|1\.4M|\bocsf\b|Hyperion|raw[_]token|JOIN-94/i;

describe("v12 M2 T032: Landing & Pricing repositioning", () => {
  it.each([
    {
      locale: "en" as const,
      eyebrow: "Shared rooms for people and AI",
      h1: "Every AI agent.",
      ctaOpen: "Start free",
      ctaClosed: "Sign in",
      guides: "View setup guides",
    },
    {
      locale: "vi" as const,
      eyebrow: "Phòng làm việc chung cho người và AI",
      h1: "Mọi AI agent.",
      ctaOpen: "Bắt đầu miễn phí",
      ctaClosed: "Đăng nhập",
      guides: "Xem hướng dẫn kết nối",
    },
    {
      locale: "ja" as const,
      eyebrow: "人とAIエージェントの共有ルーム",
      h1: "すべてのAIエージェントを、",
      ctaOpen: "無料で始める",
      ctaClosed: "ログイン",
      guides: "接続ガイドを見る",
    },
  ])(
    "HomePage renders localized $locale hero for personal + coding agents, 0 JOIN-94, 8-agent strip, and respects isSignupEnabled()",
    async ({ locale, eyebrow, h1, ctaOpen, ctaClosed, guides }) => {
      const host = setupDom(locale, "/");
      await renderView(
        <MemoryRouter initialEntries={["/?ref=ref_ok"]}>
          <I18nProvider>
            <HomePage />
          </I18nProvider>
        </MemoryRouter>,
      );

      const text = host.container.text();
      expect(text).toContain(eyebrow);
      expect(text).toContain(h1);
      for (const name of [
        "Meta Muse",
        "Manus Cue",
        "Hark",
        "Claude Code",
        "Codex",
        "Gemini CLI",
        "Cursor",
      ]) {
        expect(text).toContain(name);
      }
      expect(text).not.toContain("JOIN-94");
      expect(byTestId(host.container, "hero-primary-cta").text()).toContain(ctaOpen);
      const guidesLink = byTestId(host.container, "hero-guides-cta");
      expect(guidesLink.text()).toContain(guides);
      expect(guidesLink.attributes.href).toBe("/docs/agents");

      // Does not overwrite document.title with hardcoded English
      expect(document.title).toBe("INITIAL_TITLE");

      if (locale === "ja") {
        const heading = host.container.all().find((n) => n.tagName === "h1");
        expect(heading?.attributes.lang).toBe("ja");
        expect(heading?.attributes.class).toContain("auto-phrase");
      }

      // 8-agent logo strip links
      const strip = byTestId(host.container, "hero-agent-strip");
      const anchors = strip.all().filter((n) => n.tagName === "a");
      expect(anchors).toHaveLength(8);
      for (const [id, slug] of [
        ["muse", "muse"],
        ["cue", "cue"],
        ["hark", "hark"],
        ["grokbot", "grokbot"],
        ["gemini", "gemini-cli"],
        ["cursor", "cursor"],
      ] as const) {
        expect(byTestId(host.container, `hero-agent-${id}`).attributes.href).toBe(
          `/docs/agents/${slug}`,
        );
      }
      expect(byTestId(host.container, "hero-agent-claude").attributes.href).toBe(
        "/app/signup?ref=ref_ok",
      );
      expect(byTestId(host.container, "hero-agent-chatgpt").attributes.href).toBe(
        "/app/signup?ref=ref_ok",
      );

      // When signup is disabled, primary CTA becomes Sign in and routes to /app/login
      vi.stubEnv("VITE_ENABLE_SIGNUP", "false");
      await renderView(
        <MemoryRouter initialEntries={["/?ref=ref_ok"]}>
          <I18nProvider>
            <Routes>
              <Route path="/" element={<HomePage />} />
              <Route path="*" element={<LocationProbe />} />
            </Routes>
          </I18nProvider>
        </MemoryRouter>,
      );
      const closedBtn = byTestId(host.container, "hero-primary-cta");
      expect(closedBtn.text()).toContain(ctaClosed);
      expect(closedBtn.text()).not.toContain(ctaOpen);
      await clickNode(host.container, closedBtn);
      expect(byTestId(host.container, "loc-probe").text()).toBe("/app/login?ref=ref_ok");
    },
  );

  it("LiveRoomHeroShowcase shows Demo badge, 3 single-row tabs, 0 Dark button, 0 jargon, and interactive Approve", async () => {
    const host = setupDom("en", "/");
    await renderView(
      <I18nProvider>
        <LiveRoomHeroShowcase />
      </I18nProvider>,
    );

    expect(byTestId(host.container, "hero-demo-badge").text()).toBe("Demo");

    const tablist = host.container.all().find((n) => n.attributes.role === "tablist");
    expect(tablist?.attributes.class).toContain("overflow-x-auto");
    expect(tablist?.attributes.class).toContain("whitespace-nowrap");
    expect(tablist?.attributes.class).not.toContain("flex-wrap");

    const tabs = host.container.all().filter((n) => n.attributes.role === "tab");
    expect(tabs).toHaveLength(3);
    expect(tabs.map((n) => n.attributes["data-testid"])).toEqual([
      "hero-tab-personal",
      "hero-tab-coding",
      "hero-tab-content",
    ]);

    // No standalone Dark/Light theme toggle inside showcase
    const buttons = host.container.all().filter((n) => n.tagName === "button");
    expect(
      buttons.some(
        (b) =>
          b.attributes["data-testid"] === "showcase-theme-toggle" ||
          /\bdark\b/i.test(b.text().trim()),
      ),
    ).toBe(false);

    // Inspect all 3 tabs for forbidden jargon and interactive Approve toggle
    for (const [tabId, expectedSnippet] of [
      ["personal", "Meta Muse"],
      ["coding", "PR #48"],
      ["content", "launch-script-v2.md"],
    ] as const) {
      await clickNode(host.container, byTestId(host.container, `hero-tab-${tabId}`));
      const text = host.container.text();
      expect(text).toContain(expectedSnippet);
      expect(text).not.toMatch(FORBIDDEN_DEMO_RE);
    }

    await clickNode(host.container, byTestId(host.container, "hero-tab-personal"));
    const approveBtn = byTestId(host.container, "hero-demo-approve");
    expect(approveBtn.attributes["aria-pressed"]).toBe("false");
    expect(approveBtn.text()).toContain("Approve");
    await clickNode(host.container, approveBtn);
    expect(byTestId(host.container, "hero-demo-approve").attributes["aria-pressed"]).toBe("true");
    expect(byTestId(host.container, "hero-demo-approve").text()).toContain("Approved (demo)");
    await clickNode(host.container, byTestId(host.container, "hero-demo-reset"));
    expect(byTestId(host.container, "hero-demo-approve").attributes["aria-pressed"]).toBe("false");

    // JA localized Demo badge
    await act(async () => {
      host.root.unmount();
    });
    const jaHost = setupDom("ja", "/");
    await renderView(
      <I18nProvider>
        <LiveRoomHeroShowcase />
      </I18nProvider>,
    );
    expect(byTestId(jaHost.container, "hero-demo-badge").text()).toBe("デモ");
  });

  it("HomeBelowFold renders all 5 compact sections, 6 collapsed FAQ <details>, Recommended badge, and canonical PLANS pricing", async () => {
    const host = setupDom("en", "/");
    await renderView(
      <MemoryRouter initialEntries={["/"]}>
        <I18nProvider>
          <HomeBelowFold />
        </I18nProvider>
      </MemoryRouter>,
    );

    const sections = host.container.all().filter((n) => n.tagName === "section");
    expect(sections).toHaveLength(5);
    for (const id of ["connect", "how", "setups", "pricing", "faq"]) {
      byTestId(host.container, `home-section-${id}`);
    }
    for (const setup of ["personal", "coding", "creator", "support"]) {
      byTestId(host.container, `home-setup-${setup}`);
    }

    const faqItems = host.container
      .all()
      .filter((n) => n.attributes["data-testid"] === "home-faq-item");
    expect(faqItems).toHaveLength(6);
    for (const item of faqItems) {
      expect(item.tagName).toBe("details");
      expect(item.attributes.open).toBeUndefined();
    }

    expect(byTestId(host.container, "home-pricing-card-free").text()).toContain(
      formatUsd(PLANS.free.yearlyPriceUsd),
    );
    expect(byTestId(host.container, "home-pricing-card-pro").text()).toContain("Recommended");
    expect(byTestId(host.container, "home-pricing-card-pro").text()).toContain(
      formatUsd(PLANS.pro.yearlyPriceUsd),
    );
    expect(byTestId(host.container, "home-pricing-card-team").text()).toContain(
      formatUsd(PLANS.team.yearlyPriceUsd),
    );
    expect(byTestId(host.container, "home-pricing-full-link").attributes.href).toBe("/pricing");
  });

  it("LandingLayout footer spans sum to 12 with W6_PERSONA_LANDING_ENABLED OFF and ON, and mounts 1 ThemeToggle", async () => {
    const sumFooterSpans = (root: Host) => {
      const grid = byTestId(root, "landing-footer-grid");
      return grid.children.reduce((sum, child) => {
        const m = /md:col-span-(\d+)/.exec(child.attributes.class ?? "");
        return sum + (m ? Number(m[1]) : 0);
      }, 0);
    };

    const hostOff = setupDom("en", "/");
    const flags = globalThis as { __KUMIRO_ULTRA_FLAGS__?: Record<string, boolean> };
    flags.__KUMIRO_ULTRA_FLAGS__ = { W6_PERSONA_LANDING_ENABLED: false };
    await renderView(
      <MemoryRouter initialEntries={["/"]}>
        <ThemeProvider>
          <I18nProvider>
            <LandingLayout>
              <div>Body</div>
            </LandingLayout>
          </I18nProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
    expect(sumFooterSpans(hostOff.container)).toBe(12);
    expect(byTestId(hostOff.container, "landing-footer-grid").children).toHaveLength(3);
    expect(
      hostOff.container.all().filter((n) => n.attributes["data-testid"] === "theme-toggle"),
    ).toHaveLength(1);

    await act(async () => {
      hostOff.root.unmount();
    });
    const hostOn = setupDom("en", "/");
    flags.__KUMIRO_ULTRA_FLAGS__ = { W6_PERSONA_LANDING_ENABLED: true };
    await renderView(
      <MemoryRouter initialEntries={["/"]}>
        <ThemeProvider>
          <I18nProvider>
            <LandingLayout>
              <div>Body</div>
            </LandingLayout>
          </I18nProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
    expect(sumFooterSpans(hostOn.container)).toBe(12);
    expect(byTestId(hostOn.container, "landing-footer-grid").children).toHaveLength(4);
  });

  it.each([
    { locale: "en" as const, badge: "Recommended", subPhrase: "personal assistants" },
    { locale: "vi" as const, badge: "Phổ biến", subPhrase: "trợ lý cá nhân" },
    { locale: "ja" as const, badge: "おすすめ", subPhrase: "パーソナルアシスタント" },
  ])(
    "PricingPage renders compact hero, inclusive $locale copy, consistent Pro badge, and JA auto-phrase",
    async ({ locale, badge, subPhrase }) => {
      const host = setupDom(locale, "/pricing");
      await renderView(
        <MemoryRouter initialEntries={["/pricing"]}>
          <I18nProvider>
            <PricingPage />
          </I18nProvider>
        </MemoryRouter>,
      );

      const hero = byTestId(host.container, "pricing-hero");
      const heroText = hero.text().toLowerCase();
      expect(heroText).toContain(subPhrase.toLowerCase());
      const inner = hero.children[0];
      expect(inner?.attributes.class).toContain("pt-6");
      expect(inner?.attributes.class).not.toContain("lg:py-20");

      const heading = byTestId(host.container, "pricing-hero-heading");
      expect(heading.attributes.lang).toBe(locale);
      if (locale === "ja") {
        expect(heading.attributes.class).toContain("auto-phrase");
      }

      expect(byTestId(host.container, "pricing-card-pro").text()).toContain(badge);
    },
  );

  it("localizes useLandingSeo across EN/VI/JA including /docs/agents and keeps apps/web/index.html compliant", async () => {
    const routes = [
      "/",
      "/pricing",
      "/docs",
      "/docs/agents",
      "/security",
      "/changelog",
      "/support",
      "/privacy",
      "/terms",
      "/refund",
      "/legal/commerce",
    ] as const;

    const host = setupDom("en", "/");
    const head = document.head as unknown as PatchedHost;
    for (const route of routes) {
      const titles = new Set<string>();
      const descs = new Set<string>();
      for (const lang of ["en", "vi", "ja"] as const) {
        await renderView(<SeoHarness pathname={route} lang={lang} />);
        titles.add(document.title);
        descs.add(head.querySelector('meta[name="description"]')?.attributes.content ?? "");
      }
      expect(titles.size, `distinct localized titles for ${route}`).toBe(3);
      expect(descs.size, `distinct localized descriptions for ${route}`).toBe(3);
    }

    const indexHtml = readFileSync(resolve(ROOT_DIR, "apps/web/index.html"), "utf8");
    expect(indexHtml).toContain("personal assistants");
    expect(indexHtml).toContain("coding agents");
    expect(indexHtml).toContain('translate="no"');
    expect(indexHtml).toContain("notranslate");
    expect(indexHtml).toContain('<script src="/theme-init.js"></script>');
    expect(indexHtml).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(host.container).toBeDefined();
  });

  it("shares PricingCards (<= 350 LOC, zero hardcoded colors), drives Team seat stepper (2..200), and passes ?plan=team_yearly&seats=3", async () => {
    const cardsSrc = readFileSync(
      resolve(ROOT_DIR, "apps/web/src/landing/PricingCards.tsx"),
      "utf8",
    );
    const loc = cardsSrc.endsWith("\n")
      ? cardsSrc.split("\n").length - 1
      : cardsSrc.split("\n").length;
    expect(loc).toBeLessThanOrEqual(350);
    expect(cardsSrc).not.toMatch(
      /#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b|\b(?:rgba?|hsla?)\s*\(/,
    );
    expect(
      readFileSync(resolve(ROOT_DIR, "apps/web/src/landing/HomeBelowFold.tsx"), "utf8"),
    ).toContain("PricingCards");
    expect(
      readFileSync(resolve(ROOT_DIR, "apps/web/src/landing/SatellitePages.tsx"), "utf8"),
    ).toContain("PricingCards");

    for (const [locale, expectedTwo, expectedThree] of [
      ["en", "2 seats × $200/yr = $400/yr", "3 seats × $200/yr = $600/yr"],
      ["vi", "2 seat × $200/năm = $400/năm", "3 seat × $200/năm = $600/năm"],
      ["ja", "2シート × $200/年 = $400/年", "3シート × $200/年 = $600/年"],
    ] as const) {
      if (activeHost) {
        await act(async () => {
          activeHost?.root.unmount();
        });
      }
      const host = setupDom(locale, "/pricing");
      await renderView(
        <MemoryRouter initialEntries={["/pricing?ref=ally_3"]}>
          <I18nProvider>
            <Routes>
              <Route path="/pricing" element={<PricingPage />} />
              <Route path="*" element={<LocationProbe />} />
            </Routes>
          </I18nProvider>
        </MemoryRouter>,
      );

      expect(byTestId(host.container, "pricing-team-seat-count").text()).toBe("2");
      expect(byTestId(host.container, "pricing-team-seat-dec").attributes).toHaveProperty(
        "disabled",
      );
      expect(byTestId(host.container, "pricing-team-seat-total").text()).toBe(expectedTwo);

      await clickNode(host.container, byTestId(host.container, "pricing-team-seat-inc"));
      expect(byTestId(host.container, "pricing-team-seat-count").text()).toBe("3");
      expect(byTestId(host.container, "pricing-team-seat-dec").attributes).not.toHaveProperty(
        "disabled",
      );
      expect(byTestId(host.container, "pricing-team-seat-total").text()).toBe(expectedThree);

      await clickNode(host.container, byTestId(host.container, "pricing-cta-team"));
      expect(byTestId(host.container, "loc-probe").text()).toBe(
        "/app/signup?plan=team_yearly&seats=3&ref=ally_3",
      );
    }

    // HomeBelowFold shares the same stepper and passes seats=3 on monthly toggle + localizes sr-only status.
    if (activeHost) {
      await act(async () => {
        activeHost?.root.unmount();
      });
    }
    const jaHome = setupDom("ja", "/");
    await renderView(
      <MemoryRouter initialEntries={["/"]}>
        <I18nProvider>
          <Routes>
            <Route path="/" element={<HomeBelowFold />} />
            <Route path="*" element={<LocationProbe />} />
          </Routes>
        </I18nProvider>
      </MemoryRouter>,
    );
    const status = jaHome.container.all().find((n) => n.attributes.role === "status");
    expect(status?.text()).toContain("年払い");
    expect(status?.text()).toContain("$80/年");
    const monthlyBtn = jaHome.container
      .all()
      .find((n) => n.tagName === "button" && n.text().startsWith("月払い"))!;
    await clickNode(jaHome.container, monthlyBtn);
    await clickNode(jaHome.container, byTestId(jaHome.container, "pricing-team-seat-inc"));
    expect(byTestId(jaHome.container, "pricing-team-seat-total").text()).toBe(
      "3シート × $20/月 = $60/月",
    );
    await clickNode(jaHome.container, byTestId(jaHome.container, "pricing-cta-team"));
    expect(byTestId(jaHome.container, "loc-probe").text()).toBe(
      "/app/signup?plan=team_monthly&seats=3",
    );
  });

  it("checks GET /billing/plans on mount for PRICING_PUBLIC and fails gracefully on network errors", async () => {
    const cases: Array<{
      label: string;
      handler: () => Promise<Response>;
      expectPrivate: boolean;
    }> = [
      {
        label: "200 pricing_public=false",
        handler: async () =>
          new Response(JSON.stringify({ pricing_public: false, plans: [] }), { status: 200 }),
        expectPrivate: true,
      },
      {
        label: "403 PRICING_PRIVATE",
        handler: async () =>
          new Response(JSON.stringify({ code: "PRICING_PRIVATE" }), { status: 403 }),
        expectPrivate: true,
      },
      {
        label: "404 disabled feature code",
        handler: async () =>
          new Response(JSON.stringify({ error: { code: "FEATURE_DISABLED" } }), { status: 404 }),
        expectPrivate: true,
      },
      {
        label: "network failure",
        handler: async () => {
          throw new TypeError("Failed to fetch");
        },
        expectPrivate: false,
      },
    ];

    for (const c of cases) {
      if (activeHost) {
        await act(async () => {
          activeHost?.root.unmount();
        });
      }
      const host = setupDom("en", "/pricing");
      let capturedSignal: AbortSignal | undefined;
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return c.handler();
      });
      vi.stubGlobal("fetch", fetchMock);

      await renderView(
        <MemoryRouter initialEntries={["/pricing"]}>
          <I18nProvider>
            <PricingPage />
          </I18nProvider>
        </MemoryRouter>,
      );

      expect(fetchMock, c.label).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]?.[0]), c.label).toMatch(/\/billing\/plans$/);
      const notice = host.container
        .all()
        .find((n) => n.attributes["data-testid"] === "pricing-private-notice");
      const proCard = host.container
        .all()
        .find((n) => n.attributes["data-testid"] === "pricing-card-pro");
      if (c.expectPrivate) {
        expect(notice, c.label).toBeDefined();
        expect(notice?.text(), c.label).toContain("invitation");
        expect(proCard, c.label).toBeUndefined();
        byTestId(host.container, "pricing-contact-sales-btn");
      } else {
        expect(notice, c.label).toBeUndefined();
        expect(proCard, c.label).toBeDefined();
      }
      expect(capturedSignal?.aborted, c.label).toBe(false);
    }
  });
});
