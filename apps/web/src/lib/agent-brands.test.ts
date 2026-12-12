import { describe, expect, it } from "vitest";
import { AGENT_BRAND_CATALOG, AGENT_BRAND_LIST, resolveAgentBrand } from "./agent-brands";

describe("canonical agent brand & runtime catalog", () => {
  it("contains all 10 coding, autonomous, and protocol agents mapped to valid backend runtime types", () => {
    expect(AGENT_BRAND_LIST).toHaveLength(10);
    const validRuntimes = new Set(["MUSE_BROWSER", "CUE", "A2A", "API", "BROWSER"]);
    const validAdapters = new Set(["browser", "muse", "cue", "a2a", "webhook"]);

    for (const brand of AGENT_BRAND_LIST) {
      expect(validRuntimes.has(brand.runtimeType)).toBe(true);
      expect(validAdapters.has(brand.adapterType)).toBe(true);
      expect(brand.capabilities.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("resolves explicit agent names and local fixture roster employees deterministically", () => {
    expect(resolveAgentBrand("Claude Code").id).toBe("claude");
    expect(resolveAgentBrand("Codex CLI").id).toBe("codex");
    expect(resolveAgentBrand("Gemini CLI").id).toBe("gemini");
    expect(resolveAgentBrand("Muse Browser Agent").id).toBe("muse");
    expect(resolveAgentBrand("CUE Orchestrator").id).toBe("cue");
    expect(resolveAgentBrand("Dots Mesh").id).toBe("dots");
    expect(resolveAgentBrand("GrokBot QA").id).toBe("grokbot");
    expect(resolveAgentBrand("Cursor Composer").id).toBe("cursor");
    expect(resolveAgentBrand("A2A Bridge").id).toBe("a2a");
    expect(resolveAgentBrand("Custom MCP").id).toBe("custom");

    // Local fixture roster mappings
    expect(resolveAgentBrand("Mina Cho").id).toBe("claude");
    expect(resolveAgentBrand("Wes Adler").id).toBe("codex");
    expect(resolveAgentBrand("Nia Patel").id).toBe("gemini");
    expect(resolveAgentBrand("Omar Shah").id).toBe("muse");
    expect(resolveAgentBrand("Quinn Blake").id).toBe("cue");
    expect(resolveAgentBrand("Sam Ibarra").id).toBe("grokbot");

    // Deterministic fallback for arbitrary employee IDs
    const a = resolveAgentBrand("Agent Alpha", "emp_12345");
    const b = resolveAgentBrand("Agent Alpha", "emp_12345");
    expect(a).toEqual(b);
    expect(AGENT_BRAND_CATALOG[a.id]).toBeDefined();
  });
});
