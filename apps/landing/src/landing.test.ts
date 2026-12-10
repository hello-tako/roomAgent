import { describe, expect, it } from "vitest";
import { LANDING_COPY } from "./i18n";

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
});
