import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as KumiroIcons from "../shared/kumiro-icons";

const ROOT_DIR = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));

const LEGACY_CREAM_HEX_RE = /#(?:faf8f4|fff4e6|f4f1eb|f1ede5|fffaf3|dfd9ce|dac6b2|ff6b4a)\b/i;

function parseHexToRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r8, g8, b8] = parseHexToRgb(hex);
  const toLinear = (c8: number): number => {
    const c = c8 / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r8) + 0.7152 * toLinear(g8) + 0.0722 * toLinear(b8);
}

describe("V9 Precision Optical brand & custom icon suite guarantees", () => {
  it("purges 100% of legacy cream/beige/coral-paper hex tokens from brand, HTML, manifest, offline, and OG assets", () => {
    const targets = [
      "packages/brand/src/tokens.css",
      "packages/brand/src/tokens.ts",
      "packages/brand/assets/icon.svg",
      "packages/brand/assets/lockup.svg",
      "packages/brand/assets/wordmark.svg",
      "packages/brand/assets/monochrome.svg",
      "apps/web/index.html",
      "apps/admin/index.html",
      "apps/web/public/offline.html",
      "apps/web/public/offline.css",
      "apps/web/public/manifest.webmanifest",
      "apps/web/public/favicon.svg",
      "apps/web/public/apple-touch-icon.svg",
      "apps/web/public/og-image.svg",
      "apps/web/public/og/og-home.svg",
      "apps/web/public/og/og-pricing.svg",
      "apps/web/public/og/og-docs.svg",
      "apps/web/public/og/og-security.svg",
      "apps/web/public/og/og-changelog.svg",
      "apps/web/src/v7/print.svg",
      "apps/web/src/v7/plane.svg",
    ];

    const violations: string[] = [];
    for (const rel of targets) {
      const abs = join(ROOT_DIR, rel);
      expect(existsSync(abs), `missing expected V9 asset ${rel}`).toBe(true);
      const text = readFileSync(abs, "utf8");
      const m = text.match(LEGACY_CREAM_HEX_RE);
      if (m) {
        violations.push(`${rel}: contains legacy warm-paper/cream hex ${m[0]}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("renders all primary brand SVG assets using pure geometric <path> vectors with zero <text> system-ui fallbacks", () => {
    for (const file of ["icon.svg", "monochrome.svg", "wordmark.svg", "lockup.svg"]) {
      const src = readFileSync(join(ROOT_DIR, "packages/brand/assets", file), "utf8");
      expect(src, `${file} must not use <text>`).not.toMatch(/<text\b/i);
      expect(src, `${file} must not reference system-ui`).not.toMatch(/system-ui/i);
      expect(src, `${file} must contain vector <path> geometry`).toMatch(/<path\b/i);
    }
  });

  it("maintains Optical Alabaster luminance (> 0.88) on primary light canvas and PWA metadata", () => {
    const tokensCss = readFileSync(join(ROOT_DIR, "packages/brand/src/tokens.css"), "utf8");
    const bgMatch = /--k-bg:\s*(#[0-9a-fA-F]{6})\s*;/.exec(tokensCss);
    expect(bgMatch).not.toBeNull();
    expect(relativeLuminance(bgMatch![1]!)).toBeGreaterThan(0.88);

    const manifest = JSON.parse(
      readFileSync(join(ROOT_DIR, "apps/web/public/manifest.webmanifest"), "utf8"),
    ) as { theme_color: string; background_color: string };
    expect(relativeLuminance(manifest.theme_color)).toBeGreaterThan(0.88);
    expect(relativeLuminance(manifest.background_color)).toBeGreaterThan(0.88);
  });

  it("exports the complete 24+ custom Kumiro vector icon suite with zero hardcoded color literals", () => {
    const requiredIcons = [
      "ConvergenceRoomIcon",
      "OrchestratorNodeIcon",
      "DeterministicLeaseIcon",
      "CrdtLiveStageIcon",
      "GlassBoxThoughtIcon",
      "ZeroTrustHitlIcon",
      "FinOpsBreakerIcon",
      "CloudWorktreeIcon",
      "MerkleAuditIcon",
      "SequenceStreamIcon",
      "ProtocolMcpIcon",
      "ProtocolA2aIcon",
      "ProtocolAcpIcon",
      "ProtocolWebhookIcon",
      "ProtocolCloudRunnerIcon",
      "ProtocolLocalBridgeIcon",
      "PackDevIcon",
      "PackCreatorIcon",
      "PackAgencyIcon",
      "PackCommerceIcon",
      "PackOpsIcon",
      "PackSupportIcon",
      "PackFinanceIcon",
      "PackResearchIcon",
      "PackIcon",
    ] as const;

    for (const name of requiredIcons) {
      expect(typeof KumiroIcons[name], `missing custom icon export ${name}`).toBe("function");
    }

    const iconSource = readFileSync(join(ROOT_DIR, "apps/web/src/shared/kumiro-icons.tsx"), "utf8");
    expect(iconSource).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\s*\(/);
  });

  it("includes V9 research and design system documentation under docs/v9", () => {
    expect(existsSync(join(ROOT_DIR, "docs/v9/brand-ui-research.md"))).toBe(true);
    expect(existsSync(join(ROOT_DIR, "docs/v9/design-system-v9.md"))).toBe(true);
  });
});
