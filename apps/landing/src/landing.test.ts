import { describe, expect, it } from "vitest";
import { LANDING_AGENTS } from "./AgentLogos";
import { LANDING_COPY } from "./i18n";
import { CHANGELOG_RELEASES, COMPARISON_ROWS, USE_CASES } from "./satellite-data";
import { resolveRouteSeo } from "./seo";

describe("landing page i18n and content integrity", () => {
  it("provides the required EN default hero headline and VI translation", () => {
    expect(LANDING_COPY.en.hero.headline).toBe("Every AI agent. One room.");
    expect(LANDING_COPY.en.hero.subtitle).toContain("Claude Code, Codex and Gemini");
    expect(LANDING_COPY.vi.hero.headline).toBe("Every AI agent. One room.");
    expect(LANDING_COPY.vi.hero.subtitle).toContain("Claude Code, Codex");
    expect(LANDING_COPY.vi.nav.getStarted).not.toBe(LANDING_COPY.en.nav.getStarted);
  });

  it("includes 3 core features, 3 steps, TBD pricing tiers, and FAQ items in both locales", () => {
    for (const locale of ["en", "vi"] as const) {
      const copy = LANDING_COPY[locale];
      expect(copy.features).toHaveLength(3);
      expect(copy.howItWorks.steps).toHaveLength(3);
      expect(copy.pricing.tiers.map((t) => t.name)).toEqual(["Free", "Pro", "Team"]);
      expect(copy.pricing.tiers.every((t) => t.price === "TBD")).toBe(true);
      expect(copy.faq.items.length).toBeGreaterThanOrEqual(4);
    }
  });

  it("includes canonical agent logos and runtime bindings for coding and autonomous agents", () => {
    const ids = LANDING_AGENTS.map((a) => a.id);
    expect(ids).toEqual(["claude", "codex", "gemini", "muse", "cue", "dots", "grokbot", "cursor"]);
    for (const agent of LANDING_AGENTS) {
      expect(agent.command).toContain("roomagent-bridge join --code ••••-••••");
    }
  });

  it("resolves SEO/GEO metadata and JSON-LD for homepage and every satellite page", () => {
    const routes = [
      "/",
      "/agents",
      "/compare",
      "/use-cases",
      "/security",
      "/docs",
      "/changelog",
      "/privacy",
      "/terms",
      ...LANDING_AGENTS.map((a) => `/agents/${a.id}`),
    ];

    for (const path of routes) {
      const enMeta = resolveRouteSeo(path, "en");
      const viMeta = resolveRouteSeo(path, "vi");
      expect(enMeta.path).toBe(path);
      expect(enMeta.title.length).toBeGreaterThan(10);
      expect(enMeta.description.length).toBeGreaterThan(30);
      expect(enMeta.breadcrumbs.length).toBeGreaterThanOrEqual(1);
      expect(enMeta.jsonLd["@type"]).toBeTruthy();
      expect(viMeta.title.length).toBeGreaterThan(10);
    }
  });

  it("provides populated satellite datasets for compare, use-cases, and changelog", () => {
    expect(COMPARISON_ROWS.length).toBeGreaterThanOrEqual(5);
    expect(USE_CASES.length).toBeGreaterThanOrEqual(4);
    expect(CHANGELOG_RELEASES.length).toBeGreaterThanOrEqual(3);
  });
});

it("uses the configured origin in canonical data, not the retired domain", async () => {
  const { SITE_URL } = await import("./seo");
  const meta = resolveRouteSeo("/agents/codex", "en");
  expect(String(meta.jsonLd.url)).toBe(SITE_URL + "/agents/codex");
  expect(JSON.stringify(meta)).not.toContain(["roomagent", "dev"].join("."));
});
