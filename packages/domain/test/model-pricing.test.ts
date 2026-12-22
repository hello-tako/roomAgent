import { describe, expect, it } from "vitest";
import {
  CONSERVATIVE_UNKNOWN_MODEL_RATE,
  RUNNER_PRESETS,
  estimateModelCostCents,
  estimateMultilingualTokens,
  getRunnerPreset,
  usesMaxCompletionTokens,
} from "../src/model-pricing";

describe("model-pricing (V14-010)", () => {
  it("lists all 10 presets with Neo.FPT.ai first and includes xAI Grok", () => {
    expect(RUNNER_PRESETS).toHaveLength(10);
    expect(RUNNER_PRESETS[0]?.id).toBe("fpt_neo");
    expect(RUNNER_PRESETS[0]?.defaultBaseUrl).toBe("https://token-api.fpt.ai/v1");
    expect(getRunnerPreset("deepseek")?.defaultBaseUrl).toBe("https://api.deepseek.com/v1");
    expect(getRunnerPreset("xai_grok")?.defaultBaseUrl).toBe("https://api.x.ai/v1");
    expect(getRunnerPreset("custom_openai_compatible")?.requiresBaseUrl).toBe(true);
  });

  it("detects max_completion_tokens models accurately", () => {
    expect(usesMaxCompletionTokens("gpt-5")).toBe(true);
    expect(usesMaxCompletionTokens("gpt-5-mini")).toBe(true);
    expect(usesMaxCompletionTokens("openai/gpt-5-nano")).toBe(true);
    expect(usesMaxCompletionTokens("o1")).toBe(true);
    expect(usesMaxCompletionTokens("o3-mini")).toBe(true);
    expect(usesMaxCompletionTokens("o4-mini")).toBe(true);
    expect(usesMaxCompletionTokens("gpt-4o-mini")).toBe(false);
    expect(usesMaxCompletionTokens("claude-sonnet-4-20250514")).toBe(false);
    expect(usesMaxCompletionTokens("Qwen3-32B")).toBe(false);
  });

  it("prices known models accurately and marks unknown models with pricingUnknown=true", () => {
    const known = estimateModelCostCents("openai", "gpt-4o-mini", 1000, 1000);
    expect(known.pricingUnknown).toBe(false);
    expect(known.costCents).toBeCloseTo(0.075, 4);

    const fpt = estimateModelCostCents("openai_compatible", "VN:DeepSeek-V3", 1000, 1000);
    expect(fpt.pricingUnknown).toBe(false);
    expect(fpt.costCents).toBeCloseTo(0.137, 4);

    const unknown = estimateModelCostCents("openai_compatible", "custom-local-llm-99b", 1000, 1000);
    expect(unknown.pricingUnknown).toBe(true);
    expect(unknown.inputCentsPer1k).toBe(CONSERVATIVE_UNKNOWN_MODEL_RATE[0]);
    expect(unknown.outputCentsPer1k).toBe(CONSERVATIVE_UNKNOWN_MODEL_RATE[1]);
    // $0.50/1M in + $2.00/1M out => 0.05c + 0.20c = 0.25c per 1K/1K tokens
    expect(unknown.costCents).toBeCloseTo(0.25, 4);
  });

  it("estimates EN, VI, and JA token counts with script-aware weights", () => {
    const en = estimateMultilingualTokens("Hello world from Kumiro workspace.");
    const vi = estimateMultilingualTokens("Xin chào thế giới từ không gian làm việc Kumiro.");
    const ja = estimateMultilingualTokens(
      "クミロのワークスペースへようこそ。自律エージェントが稼働中です。",
    );
    expect(en).toBeGreaterThanOrEqual(8);
    expect(en).toBeLessThanOrEqual(12);
    expect(vi).toBeGreaterThan(en);
    expect(ja).toBeGreaterThanOrEqual(20);
    expect(estimateMultilingualTokens("")).toBe(0);
  });
});
