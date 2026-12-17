import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { act, useEffect, type ComponentProps } from "react";
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, saveSession } from "../api/session";
import type { UltraUiFlagKey } from "../shared/constants";
import { I18nProvider, useI18n, type Locale } from "../shared/i18n";
import { ThemeProvider } from "../shared/theme";
import { ToastProvider } from "../shared/ui";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

const layoutCounters = { mounts: 0, unmounts: 0 };

vi.mock("../console/ConsoleLayout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../console/ConsoleLayout")>();
  const TrackedConsoleLayout = (props: ComponentProps<typeof actual.ConsoleLayout>) => {
    useEffect(() => {
      layoutCounters.mounts += 1;
      return () => {
        layoutCounters.unmounts += 1;
      };
    }, []);
    return <actual.ConsoleLayout {...props} />;
  };
  return { ...actual, ConsoleLayout: TrackedConsoleLayout };
});

vi.mock("../console/OverviewPage", () => ({
  OverviewPage: () => <h1>Overview Stub</h1>,
}));
vi.mock("../console/TasksAndAgentsPages", () => ({
  TasksPage: () => <h1>Tasks Stub</h1>,
  AgentsPage: () => <h1>Agents Stub</h1>,
}));
vi.mock("../console/BillingAndSettingsPages", () => ({
  BillingPage: () => <h1>Billing Stub</h1>,
  SettingsPage: () => <h1>Settings Stub</h1>,
}));

import { ConsoleLayout } from "../console/ConsoleLayout";
import ConsoleRoutes from "../console/ConsoleRoutes";

const ROOT_DIR = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const ORG_ID = "org_v12_shell_ux";

let host: ReturnType<typeof mountHost>;
let latestNavigate: NavigateFunction | null = null;
let latestSetLocale: ((next: Locale) => void) | null = null;

function RouterBridge() {
  latestNavigate = useNavigate();
  latestSetLocale = useI18n().setLocale;
  return null;
}

function setUltraFlags(flags?: Partial<Record<UltraUiFlagKey, boolean>>) {
  const target = globalThis as {
    __KUMIRO_ULTRA_FLAGS__?: Partial<Record<UltraUiFlagKey, boolean>>;
  };
  if (flags) target.__KUMIRO_ULTRA_FLAGS__ = flags;
  else delete target.__KUMIRO_ULTRA_FLAGS__;
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flushUi(ticks = 8) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function patchEnv(reducedMotion = true) {
  const storage = new Map<string, string>();
  const proto = Host.prototype as unknown as {
    querySelector?: (sel: string) => Host | null;
    querySelectorAll?: (sel: string) => Host[];
    focus?: () => void;
    scrollIntoView?: () => void;
  };
  if (!proto.querySelector) {
    proto.querySelector = function (this: Host, selector: string) {
      const tag = selector.toLowerCase();
      return this.all().find((node) => node.tagName.toLowerCase() === tag) ?? null;
    };
  }
  if (!proto.querySelectorAll) {
    proto.querySelectorAll = function (this: Host, selector: string) {
      const parts = selector
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      return this.all().filter((node) => parts.some((p) => node.tagName.toLowerCase() === p));
    };
  }
  if (!proto.focus) proto.focus = () => undefined;
  if (!proto.scrollIntoView) proto.scrollIntoView = () => undefined;

  vi.stubGlobal("Element", Host);
  vi.stubGlobal("HTMLElement", Host);
  vi.stubGlobal("SVGElement", Host);
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));

  const attrs = new Map<string, string>([["data-theme", "light"]]);
  Object.assign(document.documentElement, {
    setAttribute: vi.fn((k: string, v: string) => {
      attrs.set(k, v);
    }),
    getAttribute: vi.fn((k: string) => attrs.get(k) ?? null),
    classList: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() },
  });
  Object.assign(document, {
    getElementById: () => null,
    activeElement: null,
    querySelector: () => null,
    head: { appendChild: vi.fn() },
  });

  const media = Object.assign(new EventTarget(), {
    matches: reducedMotion,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  const localStorageMock = {
    getItem: vi.fn((key: string) => storage.get(key) ?? null),
    setItem: vi.fn((key: string, val: string) => {
      storage.set(key, String(val));
    }),
    removeItem: vi.fn((key: string) => {
      storage.delete(key);
    }),
  };
  vi.stubGlobal("localStorage", localStorageMock);
  Object.assign(window, {
    location: {
      protocol: "https:",
      hostname: "console.kumiro.example",
      origin: "https://console.kumiro.example",
      pathname: "/app/overview",
      search: "",
      hash: "",
      href: "https://console.kumiro.example/app/overview",
      assign: vi.fn(),
      replace: vi.fn(),
    },
    matchMedia: vi.fn(() => media),
    localStorage: localStorageMock,
    scrollTo: vi.fn(),
    clearTimeout,
    setTimeout,
  });
}

function getMobileHubLinks(container: Host): Array<{ href: string; label: string }> {
  const nav = container
    .all()
    .find((n) => n.tagName === "nav" && n.attributes["aria-label"] === "Mobile hub navigation");
  expect(nav, "missing mobile hub navigation").toBeDefined();
  return nav!
    .all()
    .filter((n) => n.tagName === "a")
    .map((a) => ({ href: a.attributes.href ?? "", label: a.text() }));
}

describe("V12 M0 T007/T008 shell, CSP, and layout architecture", () => {
  beforeEach(() => {
    layoutCounters.mounts = 0;
    layoutCounters.unmounts = 0;
    latestNavigate = null;
    latestSetLocale = null;
    setUltraFlags(undefined);
    host = mountHost();
    patchEnv(true);
    saveSession({
      orgId: ORG_ID,
      token: "tok_placeholder_shell_ux",
      expiresAt: "2027-01-01T00:00:00Z",
      user: {
        id: "usr_v12_01",
        display_name: "Demo Operator",
        email: "operator@kumiro.example",
        provider: "github",
      },
      workspaces: [
        {
          id: ORG_ID,
          name: "Kumiro Core",
          slug: "kumiro-core",
          status: "active",
          role: "owner",
        },
      ],
    });
  });

  afterEach(async () => {
    setUltraFlags(undefined);
    clearSession();
    await act(async () => {
      host.root.unmount();
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps ConsoleLayout mounted across route switches inside ConsoleRoutes", async () => {
    let roomsFetches = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const pathname = new URL(typeof input === "string" ? input : input.toString()).pathname;
        if (pathname.endsWith("/rooms")) {
          roomsFetches += 1;
          return makeJsonResponse({ items: [] });
        }
        return makeJsonResponse({ items: [], notifications: [] });
      }),
    );

    await act(async () => {
      host.root.render(
        <MemoryRouter initialEntries={["/app/overview"]}>
          <ThemeProvider>
            <I18nProvider>
              <ToastProvider>
                <RouterBridge />
                <Routes>
                  <Route path="/app/*" element={<ConsoleRoutes />} />
                </Routes>
              </ToastProvider>
            </I18nProvider>
          </ThemeProvider>
        </MemoryRouter>,
      );
    });
    await flushUi(12);

    expect(host.container.text()).toContain("Overview Stub");
    expect(layoutCounters.mounts).toBe(1);
    expect(layoutCounters.unmounts).toBe(0);
    expect(roomsFetches).toBe(1);

    for (const [path, expectedHeading] of [
      ["/app/agents", "Agents Stub"],
      ["/app/billing", "Billing Stub"],
      ["/app/settings", "Settings Stub"],
      ["/app/overview", "Overview Stub"],
    ] as const) {
      await act(async () => {
        await latestNavigate!(path);
      });
      await flushUi(12);
      expect(host.container.text()).toContain(expectedHeading);
      expect(layoutCounters.mounts).toBe(1);
      expect(layoutCounters.unmounts).toBe(0);
    }

    expect(roomsFetches).toBe(1);
  });

  it("points mobileBottomHubs tab 5 to /app/settings when w4PacksEnabled is true and updates on locale changes", async () => {
    setUltraFlags({ W4_PACKS_ENGINE_ENABLED: true, W5_MARKETPLACE_ENABLED: false });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => makeJsonResponse({ items: [], notifications: [] })),
    );

    await act(async () => {
      host.root.render(
        <MemoryRouter initialEntries={["/app/overview"]}>
          <ThemeProvider>
            <I18nProvider>
              <ToastProvider>
                <RouterBridge />
                <Routes>
                  <Route path="/app/*" element={<ConsoleLayout />}>
                    <Route path="overview" element={<div>Overview</div>} />
                  </Route>
                </Routes>
              </ToastProvider>
            </I18nProvider>
          </ThemeProvider>
        </MemoryRouter>,
      );
    });
    await flushUi(10);

    const enLinks = getMobileHubLinks(host.container);
    expect(enLinks).toHaveLength(5);
    expect(enLinks[3]?.href).toBe("/app/packs");
    expect(enLinks[4]).toEqual({ href: "/app/settings", label: "Workspace" });

    await act(async () => {
      latestSetLocale!("vi");
    });
    await flushUi(6);
    const viLinks = getMobileHubLinks(host.container);
    expect(viLinks[0]?.label).toBe("Hộp thư");
    expect(viLinks[3]?.label).toBe("Gói ngành");
    expect(viLinks[4]).toEqual({ href: "/app/settings", label: "Không gian" });

    await act(async () => {
      latestSetLocale!("ja");
    });
    await flushUi(6);
    const jaLinks = getMobileHubLinks(host.container);
    expect(jaLinks[0]?.label).toBe("受信箱");
    expect(jaLinks[3]?.label).toBe("パック");
    expect(jaLinks[4]).toEqual({ href: "/app/settings", label: "設定" });

    const layoutSrc = readFileSync(
      join(ROOT_DIR, "apps/web/src/console/ConsoleLayout.tsx"),
      "utf8",
    );
    const memoTail = layoutSrc.slice(
      layoutSrc.indexOf("const mobileBottomHubs = useMemo("),
      layoutSrc.indexOf("const paletteItems = useMemo("),
    );
    const depArray = memoTail.slice(memoTail.lastIndexOf("}, ["));
    expect(depArray).toMatch(/\blocale\b/);
    expect(memoTail).not.toMatch(/id:\s*"workspace"[\s\S]*?to:\s*`\$\{CONSOLE_URL\}\/tasks`/);
  });

  it("removes inline scripts from web and admin index.html, loads /theme-init.js synchronously, and sets admin notranslate/title", () => {
    const htmlChecks = [
      { htmlPath: "apps/web/index.html", scriptPath: "apps/web/public/theme-init.js" },
      { htmlPath: "apps/admin/index.html", scriptPath: "apps/admin/public/theme-init.js" },
    ] as const;

    for (const { htmlPath, scriptPath } of htmlChecks) {
      const html = readFileSync(join(ROOT_DIR, htmlPath), "utf8");
      const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
      expect(scripts.length, `${htmlPath} should include script tags`).toBeGreaterThanOrEqual(2);
      for (const [, rawAttrs = "", body = ""] of scripts) {
        expect(rawAttrs, `${htmlPath} has inline <script> without src`).toMatch(
          /\bsrc=["'][^"']+["']/i,
        );
        expect(body.trim(), `${htmlPath} has non-empty <script> body`).toBe("");
      }
      expect(html, `${htmlPath} should not use inline onload=`).not.toMatch(/\bonload\s*=/i);

      const head = html.slice(0, html.indexOf("</head>"));
      const themeTag = head.match(/<script\b[^>]*\bsrc=["']\/theme-init\.js["'][^>]*>/i)?.[0];
      expect(themeTag, `${htmlPath} missing synchronous /theme-init.js in <head>`).toBeDefined();
      expect(themeTag).not.toMatch(/\b(?:async|defer|type=["']module["'])\b/i);

      const scriptSrc = readFileSync(join(ROOT_DIR, scriptPath), "utf8");
      expect(scriptSrc).toContain("kumiro:theme");
      expect(scriptSrc).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

      const rootAttrs = new Map<string, string>();
      let colorScheme = "light";
      runInNewContext(scriptSrc, {
        localStorage: { getItem: (k: string) => (k === "kumiro:theme" ? "dark" : null) },
        document: {
          documentElement: { setAttribute: (k: string, v: string) => rootAttrs.set(k, v) },
          querySelector: (sel: string) =>
            sel === 'meta[name="color-scheme"]'
              ? { setAttribute: (_k: string, v: string) => (colorScheme = v) }
              : null,
        },
      });
      expect(rootAttrs.get("data-theme")).toBe("dark");
      expect(colorScheme).toBe("dark");
    }

    const adminHtml = readFileSync(join(ROOT_DIR, "apps/admin/index.html"), "utf8");
    const htmlTag = adminHtml.match(/<html\b[^>]*>/i)?.[0] ?? "";
    expect(htmlTag).toContain('lang="en"');
    expect(htmlTag).toContain('translate="no"');
    expect(htmlTag).toMatch(/class="[^"]*\bnotranslate\b/);
    expect(adminHtml).toContain('<meta name="google" content="notranslate" />');
    expect(adminHtml).toContain("<title>Kumiro — Internal operations</title>");
    expect(adminHtml).not.toContain("·");
  });

  it("uses overflow-x-clip on ConsoleLayout, opacity-only k-page-enter, animated .k-skeleton, and dark cursor-black inversion", () => {
    const layoutSrc = readFileSync(
      join(ROOT_DIR, "apps/web/src/console/ConsoleLayout.tsx"),
      "utf8",
    );
    expect(layoutSrc).toContain("overflow-x-clip");
    expect(layoutSrc).not.toContain("overflow-x-hidden");

    const motionCss = readFileSync(join(ROOT_DIR, "apps/web/src/shared/motion/motion.css"), "utf8");
    const pageRule = motionCss.match(/\.v8-page\s*\{[^}]*\}/)?.[0] ?? "";
    expect(pageRule).toContain("k-page-enter");
    expect(pageRule).not.toMatch(/\bboth\b/);
    const pageKeyframes = motionCss.match(/@keyframes\s+k-page-enter\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
    expect(pageKeyframes).not.toContain("transform");
    const skeletonRule = motionCss.match(/^\.k-skeleton\s*\{[^}]*\}/m)?.[0] ?? "";
    expect(skeletonRule).toContain("k-skeleton");
    expect(skeletonRule).not.toContain("animation: none");
    expect(motionCss).toMatch(/\[data-reduced-motion="true"\]\s+\.k-skeleton/);

    const studioCss = readFileSync(join(ROOT_DIR, "apps/web/src/v7/studio.css"), "utf8");
    expect(studioCss).toContain('img[src*="cursor-black"]');
    expect(studioCss).toContain('img[src*="openai-black"]');
  });
});
