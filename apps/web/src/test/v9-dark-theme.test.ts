import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement as h } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { themes } from "../../../../packages/brand/src/tokens";
import { I18nProvider } from "../shared/i18n";
import {
  THEME_STORAGE_KEY,
  ThemeProvider,
  ThemeToggle,
  readStoredTheme,
  resolveThemeColor,
  useTheme,
} from "../shared/theme";
import { mountHost } from "./react-host";

const ROOT_DIR = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "");
}

function parseHexToRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3 || clean.length === 4) {
    return [
      Number.parseInt(clean[0]! + clean[0]!, 16),
      Number.parseInt(clean[1]! + clean[1]!, 16),
      Number.parseInt(clean[2]! + clean[2]!, 16),
    ];
  }
  if (clean.length === 6 || clean.length === 8) {
    return [
      Number.parseInt(clean.slice(0, 2), 16),
      Number.parseInt(clean.slice(2, 4), 16),
      Number.parseInt(clean.slice(4, 6), 16),
    ];
  }
  throw new Error(`Unsupported hex color format: ${hex}`);
}

function relativeLuminance(hex: string): number {
  const [r8, g8, b8] = parseHexToRgb(hex);
  const toLinear = (c8: number): number => {
    const c = c8 / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r8) + 0.7152 * toLinear(g8) + 0.0722 * toLinear(b8);
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseDarkCssTokens(cssSource: string): {
  colorScheme: string | null;
  vars: Map<string, string>;
} {
  const cleaned = stripCssComments(cssSource);
  const vars = new Map<string, string>();
  let colorScheme: string | null = null;

  const darkBlockRegex = /(^|\})\s*:root\[data-theme=["']dark["']\]\s*\{([^}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = darkBlockRegex.exec(cleaned)) !== null) {
    const body = match[2] ?? "";
    for (const rawDecl of body.split(";")) {
      const idx = rawDecl.indexOf(":");
      if (idx === -1) continue;
      const prop = rawDecl.slice(0, idx).trim();
      const val = rawDecl.slice(idx + 1).trim();
      if (!prop || !val) continue;
      if (prop === "color-scheme") {
        colorScheme = val;
      } else if (prop.startsWith("--")) {
        vars.set(prop, val);
      }
    }
  }

  const resolveVar = (value: string, depth = 0): string => {
    if (depth > 10) return value;
    const varMatch = /^var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([^)]+))?\)$/.exec(value.trim());
    if (!varMatch) return value.trim();
    const refName = varMatch[1]!;
    const fallback = varMatch[2]?.trim();
    const target = vars.get(refName) ?? fallback;
    return target ? resolveVar(target, depth + 1) : value.trim();
  };

  const resolved = new Map<string, string>();
  for (const [key, val] of vars.entries()) {
    resolved.set(key, resolveVar(val));
  }
  return { colorScheme, vars: resolved };
}

function createMockBrowserDom(initialStored: string | null = null) {
  const store = new Map<string, string>();
  if (initialStored !== null) store.set(THEME_STORAGE_KEY, initialStored);

  const rootAttrs = new Map<string, string>([["data-theme", "light"]]);
  const rootClasses = new Set<string>();
  const metaMap = new Map<string, Map<string, string>>([
    ["color-scheme", new Map([["content", "light"]])],
    ["theme-color", new Map([["content", themes.light.bg]])],
  ]);

  const makeMetaNode = (name: string) => ({
    getAttribute: (k: string) => metaMap.get(name)?.get(k) ?? null,
    setAttribute: (k: string, v: string) => {
      metaMap.get(name)?.set(k, String(v));
    },
  });

  const win = Object.assign(new EventTarget(), {
    localStorage: {
      getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    },
    location: { search: "", href: "https://kumiro.example/" },
  });

  const doc = {
    documentElement: {
      lang: "en",
      getAttribute: (k: string) => rootAttrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => {
        rootAttrs.set(k, String(v));
      },
      classList: {
        add: (c: string) => rootClasses.add(c),
        remove: (c: string) => rootClasses.delete(c),
        contains: (c: string) => rootClasses.has(c),
      },
    },
    querySelector: (selector: string) => {
      if (selector === 'meta[name="color-scheme"]') return makeMetaNode("color-scheme");
      if (selector === 'meta[name="theme-color"]') return makeMetaNode("theme-color");
      return null;
    },
  };

  return { store, rootAttrs, rootClasses, metaMap, win, doc };
}

describe("V9 Optical Obsidian Dark Theme & Dual-Theme Switching", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("verifies all 19 text/status pairs (>= 4.5:1), all 5 border/focus pairs (>= 3.0:1), and all 7 agent pairs in :root[data-theme='dark']", () => {
    const tokensCssPath = join(ROOT_DIR, "packages/brand/src/tokens.css");
    const css = readFileSync(tokensCssPath, "utf8");
    const { colorScheme, vars } = parseDarkCssTokens(css);

    expect(colorScheme).toBe("dark");
    expect(vars.get("--k-bg")?.toLowerCase()).toBe(themes.dark.bg.toLowerCase());
    expect(relativeLuminance(vars.get("--k-bg")!)).toBeLessThan(0.05);

    const requiredDarkTokens = [
      "--k-bg",
      "--k-bg-rail",
      "--k-bg-warm",
      "--k-bg-tonal",
      "--k-surface",
      "--k-surface-warm",
      "--k-bg-elevated",
      "--k-surface-glass",
      "--k-header-bg",
      "--k-specular-top",
      "--k-border",
      "--k-border-subtle",
      "--k-border-strong",
      "--k-focus-ring",
      "--k-text",
      "--k-text-secondary",
      "--k-text-muted",
      "--k-accent",
      "--k-accent-hover",
      "--k-accent-fg",
      "--k-accent-soft",
      "--k-accent-border",
      "--k-cyan",
      "--k-cyan-text",
      "--k-cyan-soft",
      "--k-cyan-border",
      "--k-violet",
      "--k-violet-soft",
      "--k-violet-border",
      "--k-success",
      "--k-success-soft",
      "--k-success-border",
      "--k-warning",
      "--k-warning-soft",
      "--k-warning-border",
      "--k-danger",
      "--k-danger-soft",
      "--k-danger-border",
      "--k-info",
      "--k-info-soft",
      "--k-info-border",
      "--k-agent-claude",
      "--k-agent-claude-soft",
      "--k-agent-codex",
      "--k-agent-codex-soft",
      "--k-agent-gemini",
      "--k-agent-gemini-soft",
      "--k-agent-cursor",
      "--k-agent-cursor-soft",
      "--k-agent-grok",
      "--k-agent-grok-soft",
      "--k-agent-kimi",
      "--k-agent-kimi-soft",
      "--k-agent-custom",
      "--k-agent-custom-soft",
    ];
    for (const tokenName of requiredDarkTokens) {
      expect(vars.has(tokenName), `missing dark token ${tokenName}`).toBe(true);
    }

    // 19 canonical WCAG 2.1 AA normal text & status pairs (matching R15-c rubric)
    const normalTextPairs: Array<[string, string]> = [
      ["--k-text", "--k-bg"],
      ["--k-text", "--k-surface"],
      ["--k-text", "--k-bg-elevated"],
      ["--k-text-secondary", "--k-bg"],
      ["--k-text-secondary", "--k-surface"],
      ["--k-text-secondary", "--k-bg-elevated"],
      ["--k-text-muted", "--k-bg"],
      ["--k-text-muted", "--k-surface"],
      ["--k-text-muted", "--k-bg-elevated"],
      ["--k-accent", "--k-bg"],
      ["--k-accent", "--k-surface"],
      ["--k-accent-fg", "--k-accent"],
      ["--k-success", "--k-surface"],
      ["--k-success", "--k-success-soft"],
      ["--k-warning", "--k-surface"],
      ["--k-warning", "--k-warning-soft"],
      ["--k-danger", "--k-surface"],
      ["--k-danger", "--k-danger-soft"],
      ["--k-accent-fg", "--k-danger"],
    ];

    expect(normalTextPairs.length).toBe(19);
    for (const [fgName, bgName] of normalTextPairs) {
      const fg = vars.get(fgName)!;
      const bg = vars.get(bgName)!;
      const ratio = contrastRatio(fg, bg);
      expect(
        ratio,
        `Dark WCAG AA normal text failed for ${fgName} (${fg}) on ${bgName} (${bg}): ${ratio.toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }

    // Additional semantic & 7 vendor agent dark-mode identity pairs (>= 4.5:1)
    const extendedPairs: Array<[string, string]> = [
      ["--k-accent", "--k-accent-soft"],
      ["--k-accent-fg", "--k-accent-hover"],
      ["--k-cyan-text", "--k-surface"],
      ["--k-cyan-text", "--k-cyan-soft"],
      ["--k-violet", "--k-surface"],
      ["--k-violet", "--k-violet-soft"],
      ["--k-info", "--k-surface"],
      ["--k-info", "--k-info-soft"],
      ["--k-agent-claude", "--k-agent-claude-soft"],
      ["--k-agent-codex", "--k-agent-codex-soft"],
      ["--k-agent-gemini", "--k-agent-gemini-soft"],
      ["--k-agent-cursor", "--k-agent-cursor-soft"],
      ["--k-agent-grok", "--k-agent-grok-soft"],
      ["--k-agent-kimi", "--k-agent-kimi-soft"],
      ["--k-agent-custom", "--k-agent-custom-soft"],
    ];
    for (const [fgName, bgName] of extendedPairs) {
      const fg = vars.get(fgName)!;
      const bg = vars.get(bgName)!;
      const ratio = contrastRatio(fg, bg);
      expect(
        ratio,
        `Dark extended contrast failed for ${fgName} (${fg}) on ${bgName} (${bg}): ${ratio.toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }

    // 5 canonical non-text UI control border & focus pairs (>= 3.0:1)
    const nonTextControlPairs: Array<[string, string]> = [
      ["--k-border-strong", "--k-bg"],
      ["--k-border-strong", "--k-surface"],
      ["--k-border-strong", "--k-bg-elevated"],
      ["--k-focus-ring", "--k-bg"],
      ["--k-focus-ring", "--k-surface"],
    ];
    expect(nonTextControlPairs.length).toBe(5);
    for (const [fgName, bgName] of nonTextControlPairs) {
      const fg = vars.get(fgName)!;
      const bg = vars.get(bgName)!;
      const ratio = contrastRatio(fg, bg);
      expect(
        ratio,
        `Dark WCAG AA non-text 3:1 failed for ${fgName} (${fg}) on ${bgName} (${bg}): ${ratio.toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(3.0);
    }
  });

  it("loads zero-hex Zero-FOUC theme bootstrap scripts in web, admin, and offline HTML files without CSP-breaking inline scripts in app shells", () => {
    const externalEntries: ReadonlyArray<readonly [string, string]> = [
      ["apps/web/index.html", "apps/web/public/theme-init.js"],
      ["apps/admin/index.html", "apps/admin/public/theme-init.js"],
    ];
    for (const [htmlRel, scriptRel] of externalEntries) {
      const html = readFileSync(join(ROOT_DIR, htmlRel), "utf8");
      expect(html, `${htmlRel} missing external /theme-init.js script`).toContain(
        '<script src="/theme-init.js"></script>',
      );
      const nonEmptyInline = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].filter(
        (m) => (m[1] ?? "").trim().length > 0,
      );
      expect(nonEmptyInline, `${htmlRel} must not contain inline scripts`).toHaveLength(0);
      const bootstrapScript = readFileSync(join(ROOT_DIR, scriptRel), "utf8");
      expect(bootstrapScript).toContain(THEME_STORAGE_KEY);
      expect(bootstrapScript).toContain('setAttribute("data-theme", "dark")');
      expect(bootstrapScript).toContain('meta[name="color-scheme"]');
      expect(bootstrapScript).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    }

    const offlineHtml = readFileSync(join(ROOT_DIR, "apps/web/public/offline.html"), "utf8");
    const offlineInline = [...offlineHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
      .map((m) => m[1] ?? "")
      .find((body) => body.includes(THEME_STORAGE_KEY));
    expect(offlineInline, "apps/web/public/offline.html missing kumiro:theme script").toBeDefined();
    expect(offlineInline).toContain('setAttribute("data-theme", "dark")');
    expect(offlineInline).toContain('meta[name="color-scheme"]');
    expect(offlineInline).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it("switches light <-> dark via ThemeToggle, persists kumiro:theme, syncs document meta, storage events, and Alt+Shift+T", async () => {
    const host = mountHost();
    const { store, rootAttrs, rootClasses, metaMap, win, doc } = createMockBrowserDom(null);

    Object.assign(document, doc);
    Object.assign(window, win);
    // Keep EventTarget dispatch working on the mounted window host
    const listeners = new Map<string, Set<EventListener>>();
    Object.assign(window, {
      addEventListener: (type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent: (ev: Event) => {
        for (const fn of listeners.get(ev.type) ?? []) {
          fn(ev);
        }
        return true;
      },
    });
    vi.stubGlobal("navigator", { languages: ["en-US"], language: "en-US" });

    function Probe() {
      const { theme, setTheme } = useTheme();
      return h(
        "div",
        null,
        h("span", { "data-testid": "mode" }, theme),
        h(ThemeToggle, null),
        h("button", { type: "button", onClick: () => setTheme("dark") }, "Force Dark"),
        h("button", { type: "button", onClick: () => setTheme("light") }, "Force Light"),
      );
    }

    await act(async () => {
      host.root.render(h(ThemeProvider, null, h(I18nProvider, null, h(Probe, null))));
    });

    // Initial default is strictly light
    expect(readStoredTheme()).toBe("light");
    expect(rootAttrs.get("data-theme")).toBe("light");
    expect(rootClasses.has("dark")).toBe(false);
    expect(metaMap.get("color-scheme")?.get("content")).toBe("light");
    expect(metaMap.get("theme-color")?.get("content")).toBe(resolveThemeColor("light"));

    const findToggle = () =>
      host.container.all().find((n) => n.attributes["data-testid"] === "theme-toggle");
    const toggle0 = findToggle();
    expect(toggle0).toBeDefined();
    expect(toggle0?.attributes.translate).toBe("no");
    expect(toggle0?.attributes.class).toContain("notranslate");
    expect(toggle0?.attributes["aria-pressed"]).toBe("false");
    expect(toggle0?.attributes["aria-label"]).toBe("Switch to dark mode");

    // Click toggle -> Dark Mode
    await act(async () => {
      const ev = new Event("click", { bubbles: true });
      Object.defineProperty(ev, "target", { value: toggle0 });
      host.container.dispatchEvent(ev);
    });

    expect(store.get(THEME_STORAGE_KEY)).toBe("dark");
    expect(readStoredTheme()).toBe("dark");
    expect(rootAttrs.get("data-theme")).toBe("dark");
    expect(rootClasses.has("dark")).toBe(false);
    expect(metaMap.get("color-scheme")?.get("content")).toBe("dark");
    expect(metaMap.get("theme-color")?.get("content")).toBe(themes.dark.bg);
    expect(findToggle()?.attributes["aria-pressed"]).toBe("true");
    expect(findToggle()?.attributes["aria-label"]).toBe("Switch to light mode");

    // Click toggle again -> Light Mode
    await act(async () => {
      const ev = new Event("click", { bubbles: true });
      Object.defineProperty(ev, "target", { value: findToggle() });
      host.container.dispatchEvent(ev);
    });

    expect(store.get(THEME_STORAGE_KEY)).toBe("light");
    expect(rootAttrs.get("data-theme")).toBe("light");
    expect(metaMap.get("color-scheme")?.get("content")).toBe("light");
    expect(metaMap.get("theme-color")?.get("content")).toBe(themes.light.bg);
    expect(findToggle()?.attributes["aria-pressed"]).toBe("false");

    // Keyboard shortcut Alt+Shift+T toggles to dark
    await act(async () => {
      const keyEv = new Event("keydown", { bubbles: true, cancelable: true });
      Object.assign(keyEv, {
        altKey: true,
        shiftKey: true,
        ctrlKey: false,
        metaKey: false,
        code: "KeyT",
        key: "T",
      });
      Object.defineProperty(keyEv, "target", { value: { tagName: "DIV" } });
      window.dispatchEvent(keyEv);
    });
    expect(store.get(THEME_STORAGE_KEY)).toBe("dark");
    expect(rootAttrs.get("data-theme")).toBe("dark");

    // Alt+Shift+T inside an <INPUT> does NOT hijack typing
    await act(async () => {
      const inputKeyEv = new Event("keydown", { bubbles: true, cancelable: true });
      Object.assign(inputKeyEv, {
        altKey: true,
        shiftKey: true,
        ctrlKey: false,
        metaKey: false,
        code: "KeyT",
        key: "T",
      });
      Object.defineProperty(inputKeyEv, "target", { value: { tagName: "INPUT" } });
      window.dispatchEvent(inputKeyEv);
    });
    expect(store.get(THEME_STORAGE_KEY)).toBe("dark");
    expect(rootAttrs.get("data-theme")).toBe("dark");

    // Held key-repeat Alt+Shift+T does NOT rapidly flash themes
    await act(async () => {
      const repeatKeyEv = new Event("keydown", { bubbles: true, cancelable: true });
      Object.assign(repeatKeyEv, {
        altKey: true,
        shiftKey: true,
        ctrlKey: false,
        metaKey: false,
        repeat: true,
        code: "KeyT",
        key: "T",
      });
      Object.defineProperty(repeatKeyEv, "target", { value: { tagName: "DIV" } });
      window.dispatchEvent(repeatKeyEv);
    });
    expect(store.get(THEME_STORAGE_KEY)).toBe("dark");
    expect(rootAttrs.get("data-theme")).toBe("dark");

    // Cross-tab storage sync flips back to light
    await act(async () => {
      const storageEv = new Event("storage");
      Object.assign(storageEv, { key: THEME_STORAGE_KEY, newValue: "light" });
      window.dispatchEvent(storageEv);
    });
    expect(rootAttrs.get("data-theme")).toBe("light");
    expect(metaMap.get("color-scheme")?.get("content")).toBe("light");
    expect(metaMap.get("theme-color")?.get("content")).toBe(themes.light.bg);

    // Cross-tab dark sync followed by localStorage.clear() (key === null) resets to light
    await act(async () => {
      const darkEv = new Event("storage");
      Object.assign(darkEv, { key: THEME_STORAGE_KEY, newValue: "dark" });
      window.dispatchEvent(darkEv);
    });
    expect(rootAttrs.get("data-theme")).toBe("dark");

    await act(async () => {
      const clearEv = new Event("storage");
      Object.assign(clearEv, { key: null, newValue: null });
      window.dispatchEvent(clearEv);
    });
    expect(rootAttrs.get("data-theme")).toBe("light");
    expect(metaMap.get("color-scheme")?.get("content")).toBe("light");
    expect(metaMap.get("theme-color")?.get("content")).toBe(themes.light.bg);

    await act(async () => {
      host.root.unmount();
    });
  });

  it("hydrates directly in dark mode when localStorage has kumiro:theme='dark' and localizes ThemeToggle for vi and ja", async () => {
    for (const [lang, expectedToLight] of [
      ["vi", "Chuyển sang giao diện sáng"],
      ["ja", "ライトモードに切り替え"],
    ] as const) {
      const host = mountHost();
      const { rootAttrs, metaMap, win, doc } = createMockBrowserDom("dark");
      Object.assign(document, doc);
      Object.assign(window, win, {
        location: { search: `?lang=${lang}`, href: `https://kumiro.example/?lang=${lang}` },
      });
      vi.stubGlobal("navigator", { languages: [lang], language: lang });

      await act(async () => {
        host.root.render(h(ThemeProvider, null, h(I18nProvider, null, h(ThemeToggle, null))));
      });

      const toggle = host.container
        .all()
        .find((n) => n.attributes["data-testid"] === "theme-toggle");
      expect(rootAttrs.get("data-theme")).toBe("dark");
      expect(metaMap.get("color-scheme")?.get("content")).toBe("dark");
      expect(metaMap.get("theme-color")?.get("content")).toBe(themes.dark.bg);
      expect(toggle?.attributes["aria-pressed"]).toBe("true");
      expect(toggle?.attributes["aria-label"]).toBe(expectedToLight);

      await act(async () => {
        host.root.unmount();
      });
    }
  });
});
