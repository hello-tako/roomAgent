import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  resolveLandingRoutes,
  rewriteRouteCanonical,
  stampDiscoveryHtml,
} from "../../../landing/vite.config";

const ROOT_DIR = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));

const ALLOWED_COLOR_LITERAL_FILES = new Set([
  "packages/brand/src/tokens.css",
  "packages/brand/src/tokens.ts",
  // Self-contained stylesheet extracted from offline.html (precached standalone by sw.js).
  "apps/web/public/offline.css",
]);

const IGNORED_DIRS = new Set([
  ".git",
  ".wrangler",
  "artifacts",
  "dist",
  "docs",
  "e2e",
  "handoff",
  "migrations",
  "node_modules",
  "test",
  "test-results",
]);

function normalizeRel(absPath: string): string {
  return relative(ROOT_DIR, absPath).split(sep).join("/");
}

function collectFiles(
  dir: string,
  predicate: (relPath: string) => boolean,
  out: string[] = [],
): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const abs = join(dir, entry.name);
    const rel = normalizeRel(abs);
    if (entry.isDirectory()) {
      collectFiles(abs, predicate, out);
    } else if (predicate(rel)) {
      out.push(abs);
    }
  }
  return out;
}

function collectHtmlFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".wrangler") continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectHtmlFiles(abs, out);
    } else if (entry.name.endsWith(".html")) {
      out.push(abs);
    }
  }
  return out;
}

function stripComments(source: string, ext: string): string {
  if (ext === ".css") {
    return source.replace(/\/\*[\s\S]*?\*\//g, "");
  }
  // Strip block comments cleanly and line comments that are not inside URLs (`http://`, `https://`).
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

function parseHexToRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3 || clean.length === 4) {
    const r = Number.parseInt(clean[0]! + clean[0]!, 16);
    const g = Number.parseInt(clean[1]! + clean[1]!, 16);
    const b = Number.parseInt(clean[2]! + clean[2]!, 16);
    return [r, g, b];
  }
  if (clean.length === 6 || clean.length === 8) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    return [r, g, b];
  }
  throw new Error(`Unsupported hex color format: ${hex}`);
}

function relativeLuminance(hex: string): number {
  const [r8, g8, b8] = parseHexToRgb(hex);
  const toLinear = (channel: number): number => {
    const c = channel / 255;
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

function parseRootCssTokens(cssSource: string): {
  colorScheme: string | null;
  vars: Map<string, string>;
} {
  const cleaned = stripComments(cssSource, ".css");
  const vars = new Map<string, string>();
  let colorScheme: string | null = null;

  const rootBlockRegex = /(^|\})\s*:root\s*\{([^}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = rootBlockRegex.exec(cleaned)) !== null) {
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

describe("R15 unified light theme guarantees", () => {
  it("R15-a: scans repo and forbids hardcoded color literals or dark prefers-color-scheme outside brand tokens", () => {
    const sourceFiles = [
      ...collectFiles(join(ROOT_DIR, "apps"), (rel) => {
        if (!/\.(?:ts|tsx|css)$/.test(rel)) return false;
        if (rel.endsWith(".d.ts")) return false;
        if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel)) return false;
        return true;
      }),
      ...collectFiles(join(ROOT_DIR, "packages"), (rel) => {
        if (!/\.(?:ts|tsx|css)$/.test(rel)) return false;
        if (rel.endsWith(".d.ts")) return false;
        if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel)) return false;
        return true;
      }),
      join(ROOT_DIR, "scripts/generate-brand-assets.mjs"),
    ].filter((abs) => existsSync(abs));

    const colorLiteralRe =
      /#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b|\b(?:rgba?|hsla?)\s*\(/g;
    const darkMediaRe = /prefers-color-scheme\s*:\s*dark/i;

    const violations: string[] = [];

    for (const absPath of sourceFiles) {
      const rel = normalizeRel(absPath);
      const ext = extname(absPath);
      const stripped = stripComments(readFileSync(absPath, "utf8"), ext);

      if (darkMediaRe.test(stripped)) {
        violations.push(`${rel}: contains forbidden prefers-color-scheme: dark`);
      }

      if (ALLOWED_COLOR_LITERAL_FILES.has(rel)) {
        continue;
      }

      const matches = stripped.match(colorLiteralRe);
      if (matches && matches.length > 0) {
        violations.push(
          `${rel}: ${matches.length} hardcoded color(s) (${matches.slice(0, 4).join(", ")})`,
        );
      }
    }

    // Also verify SVG brand/OG assets under apps/web/public do not use dark #07080c backdrops.
    const publicSvgs = collectFiles(join(ROOT_DIR, "apps/web/public"), (rel) =>
      rel.endsWith(".svg"),
    );
    for (const svgPath of publicSvgs) {
      const svgText = readFileSync(svgPath, "utf8");
      if (/#07080c|#090b11|#111522|#14192a/i.test(svgText)) {
        violations.push(`${normalizeRel(svgPath)}: contains legacy dark backdrop hex`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("R15-b: verifies source and built index.html files across landing, console, and admin plus manifest use light theme-color and color-scheme light", () => {
    const existingSourceHtml = [
      join(ROOT_DIR, "apps/web/index.html"),
      join(ROOT_DIR, "apps/admin/index.html"),
    ];

    const builtGroups: Array<{ label: string; dir: string; minCount: number }> = [
      { label: "landing", dir: join(ROOT_DIR, "apps/landing/dist"), minCount: 5 },
      { label: "console", dir: join(ROOT_DIR, "apps/web/dist"), minCount: 1 },
      { label: "admin", dir: join(ROOT_DIR, "apps/admin/dist"), minCount: 1 },
    ];

    const htmlFilesToInspect = [...existingSourceHtml];
    const offlineHtml = join(ROOT_DIR, "apps/web/public/offline.html");
    if (existsSync(offlineHtml)) {
      htmlFilesToInspect.push(offlineHtml);
    }
    for (const group of builtGroups) {
      if (existsSync(group.dir)) {
        const found = collectHtmlFiles(group.dir);
        expect(
          found.length,
          `expected >= ${group.minCount} built html file(s) in ${normalizeRel(group.dir)}`,
        ).toBeGreaterThanOrEqual(group.minCount);
        htmlFilesToInspect.push(...found);
      }
    }

    for (const htmlPath of htmlFilesToInspect) {
      const rel = normalizeRel(htmlPath);
      const html = readFileSync(htmlPath, "utf8");

      expect(html, `${rel} must not set class="dark"`).not.toMatch(
        /<html\b[^>]*\bclass=["'][^"']*\bdark\b/i,
      );
      expect(html, `${rel} must not use dark bg-[#07080c]`).not.toContain("#07080c");

      const themeColorMatch =
        /<meta\b[^>]*\bname=["']theme-color["'][^>]*\bcontent=["']([^"']+)["'][^>]*>/i.exec(html) ??
        /<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\bname=["']theme-color["'][^>]*>/i.exec(html);
      expect(themeColorMatch, `${rel} missing <meta name="theme-color">`).not.toBeNull();
      const themeHex = themeColorMatch![1]!.trim();
      expect(
        relativeLuminance(themeHex),
        `${rel} theme-color ${themeHex} must be light`,
      ).toBeGreaterThan(0.75);

      const colorSchemeMatch =
        /<meta\b[^>]*\bname=["']color-scheme["'][^>]*\bcontent=["']([^"']+)["'][^>]*>/i.exec(
          html,
        ) ??
        /<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\bname=["']color-scheme["'][^>]*>/i.exec(html);
      expect(colorSchemeMatch, `${rel} missing <meta name="color-scheme">`).not.toBeNull();
      expect(
        colorSchemeMatch![1]!.trim().toLowerCase(),
        `${rel} color-scheme must be strictly "light"`,
      ).toBe("light");
    }

    expect(existsSync(offlineHtml), "missing apps/web/public/offline.html").toBe(true);

    // Deterministically verify every prerendered landing route HTML generated by apps/landing/vite.config.ts,
    // even when vitest runs prior to `vite build` on clean CI runners.
    const rawWebIndexHtml = readFileSync(join(ROOT_DIR, "apps/web/index.html"), "utf8");
    const stampedLandingHtml = stampDiscoveryHtml(rawWebIndexHtml, "https://kumiro.dev");
    const landingRoutes = resolveLandingRoutes({
      VITE_W6_PERSONA_LANDING_ENABLED: "true",
      VITE_W8_PUBLIC_STATUS_ENABLED: "true",
    });
    expect(landingRoutes.length).toBeGreaterThanOrEqual(17);
    for (const routePath of landingRoutes) {
      const prerendered =
        routePath === "/"
          ? stampedLandingHtml
          : rewriteRouteCanonical(stampedLandingHtml, `https://kumiro.dev${routePath}`);
      expect(prerendered).not.toMatch(/<html\b[^>]*\bclass=["'][^"']*\bdark\b/i);
      const tc =
        /<meta\b[^>]*\bname=["']theme-color["'][^>]*\bcontent=["']([^"']+)["'][^>]*>/i.exec(
          prerendered,
        );
      expect(tc).not.toBeNull();
      expect(relativeLuminance(tc![1]!)).toBeGreaterThan(0.75);
      const cs =
        /<meta\b[^>]*\bname=["']color-scheme["'][^>]*\bcontent=["']([^"']+)["'][^>]*>/i.exec(
          prerendered,
        );
      expect(cs?.[1]?.trim().toLowerCase()).toBe("light");
    }

    const manifestPath = join(ROOT_DIR, "apps/web/public/manifest.webmanifest");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      theme_color: string;
      background_color: string;
    };
    expect(relativeLuminance(manifest.theme_color)).toBeGreaterThan(0.75);
    expect(relativeLuminance(manifest.background_color)).toBeGreaterThan(0.75);
  });

  it("R15-c: verifies canonical brand tokens in packages/brand/src/tokens.css satisfy WCAG 2.1 AA contrast", () => {
    const tokensCssPath = join(ROOT_DIR, "packages/brand/src/tokens.css");
    const css = readFileSync(tokensCssPath, "utf8");
    const { colorScheme, vars } = parseRootCssTokens(css);

    expect(colorScheme).toBe("light");

    const requiredTokens = [
      "--k-bg",
      "--k-surface",
      "--k-bg-elevated",
      "--k-border",
      "--k-border-strong",
      "--k-text",
      "--k-text-secondary",
      "--k-text-muted",
      "--k-accent",
      "--k-accent-fg",
      "--k-success",
      "--k-success-soft",
      "--k-warning",
      "--k-warning-soft",
      "--k-danger",
      "--k-danger-soft",
      "--k-focus-ring",
      "--k-radius",
      "--k-shadow",
      "--k-space",
      "--k-font-display",
      "--k-font-sans",
      "--k-font-mono",
    ];
    for (const tokenName of requiredTokens) {
      expect(vars.has(tokenName), `missing token ${tokenName} in tokens.css`).toBe(true);
    }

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

    for (const [fgName, bgName] of normalTextPairs) {
      const fg = vars.get(fgName)!;
      const bg = vars.get(bgName)!;
      const ratio = contrastRatio(fg, bg);
      expect(
        ratio,
        `WCAG AA normal text failed for ${fgName} (${fg}) on ${bgName} (${bg}): ${ratio.toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }

    const nonTextControlPairs: Array<[string, string]> = [
      ["--k-border-strong", "--k-bg"],
      ["--k-border-strong", "--k-surface"],
      ["--k-border-strong", "--k-bg-elevated"],
      ["--k-focus-ring", "--k-bg"],
      ["--k-focus-ring", "--k-surface"],
    ];

    for (const [fgName, bgName] of nonTextControlPairs) {
      const fg = vars.get(fgName)!;
      const bg = vars.get(bgName)!;
      const ratio = contrastRatio(fg, bg);
      expect(
        ratio,
        `WCAG AA non-text 3:1 contrast failed for ${fgName} (${fg}) on ${bgName} (${bg}): ${ratio.toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(3.0);
    }
  });
});
