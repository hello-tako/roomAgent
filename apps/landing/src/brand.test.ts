import { resolveSiteUrl } from "./site-url";
import { origins } from "../../../packages/domain/src/brand";
import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { themes, tokens } from "../../../packages/brand/src/tokens";
const luminance = (hex: string) => {
  const rgb = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!;
};
describe("Kumiro brand", () => {
  it("meets WCAG AA text contrast in each theme", () => {
    for (const theme of Object.values(themes))
      for (const key of ["info", "danger", "warning", "success", "text"] as const) {
        const [hi, lo] = [luminance(theme.bg), luminance(theme[key])].sort((a, b) => b - a);
        expect((hi! + 0.05) / (lo! + 0.05)).toBeGreaterThanOrEqual(4.5);
      }
  });
  it("keeps the CSS palette synchronized and has complete shade scales", () => {
    const css = readFileSync(
      new URL("../../../packages/brand/src/tokens.css", import.meta.url),
      "utf8",
    )
      .toLowerCase()
      .replaceAll(/\s/g, "");
    for (const [k, v] of Object.entries(tokens))
      expect(css).toContain("--k-" + k + ":" + v.toLowerCase().replaceAll(/\s/g, ""));
    expect(Object.keys(tokens).filter((k) => k.startsWith("indigo-"))).toHaveLength(11);
    expect(Object.keys(tokens)).toMatchSnapshot();
  });
});
it("does not show legacy product names in landing or Console copy", async () => {
  const files = import.meta.glob(["./**/*.tsx", "./i18n.ts", "../../web/src/**/*.tsx"], {
    query: "?raw",
    import: "default",
  });
  for (const load of Object.values(files)) {
    const contents = String(await load())
      .replaceAll("hello-tako/roomAgent", "repository")
      .replaceAll("roomagent-theme", "storage-key");
    expect(contents).not.toMatch(/\broomagent\b|AI Company OS/i);
  }
});

it("resolves every environment in build/runtime SEO from a single origin registry", () => {
  for (const [key, urls] of Object.entries(origins))
    expect(resolveSiteUrl(undefined, key)).toBe(urls.SITE_URL);
  expect(() => resolveSiteUrl(undefined, "unrecognized")).toThrow();
  expect(resolveSiteUrl(undefined, undefined, true)).toBe(origins.local.SITE_URL);
});
it("keeps current documentation display names branded without renaming compatibility identifiers", () => {
  for (const name of ["README.md", "docs/quickstart-mcp.md", "docs/bridge.md"]) {
    const text = readFileSync(new URL("../../../" + name, import.meta.url), "utf8");
    const prose = text
      .replace(/`[^`]+`/g, "")
      .replace(/https?:\/\/\S+/g, "")
      .replace(/roomagent[-_][\w-]+|roomagent(?=\s+http)|~\/\.config\/roomagent|\.roomagent/gi, "");
    expect(prose).not.toMatch(/\broomagent\b|ai company os/i);
  }
});
