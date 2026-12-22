/**
 * Canonical LLM Provider Presets, Model Pricing Table, Token Estimator (EN/VI/JA),
 * and OpenAI max_completion_tokens compatibility helper (V14-010).
 */

export type HostedRunnerProviderKind = "openai" | "anthropic" | "gemini" | "openai_compatible";

export type RunnerPresetId =
  | "fpt_neo"
  | "openai"
  | "anthropic"
  | "gemini"
  | "deepseek"
  | "xai_grok"
  | "openrouter"
  | "groq"
  | "together"
  | "custom_openai_compatible";

export interface RunnerPresetDefinition {
  id: RunnerPresetId;
  label: string;
  provider: HostedRunnerProviderKind;
  defaultBaseUrl: string | null;
  requiresBaseUrl: boolean;
  defaultModel: string;
  suggestedModels: readonly string[];
  docsUrl: string;
  keyHintPrefix: string;
}

/**
 * 10 first-class Cloud Autopilot / BYOK runner presets.
 * `fpt_neo` (Neo.FPT.ai) is intentionally ordered first as Kumiro's primary Starter & regional preset.
 */
export const RUNNER_PRESETS: readonly RunnerPresetDefinition[] = [
  {
    id: "fpt_neo",
    label: "Neo.FPT.ai",
    provider: "openai_compatible",
    defaultBaseUrl: "https://token-api.fpt.ai/v1",
    requiresBaseUrl: true,
    defaultModel: "Qwen3-32B",
    suggestedModels: ["Qwen3-32B", "DeepSeek-V3", "Llama-3.3-70B-Instruct"],
    docsUrl: "https://neo.fpt.ai",
    keyHintPrefix: "fpt-",
  },
  {
    id: "openai",
    label: "OpenAI",
    provider: "openai",
    defaultBaseUrl: null,
    requiresBaseUrl: false,
    defaultModel: "gpt-4o-mini",
    suggestedModels: ["gpt-5", "gpt-5-mini", "gpt-4o", "gpt-4o-mini", "o4-mini", "o3-mini"],
    docsUrl: "https://platform.openai.com/api-keys",
    keyHintPrefix: "sk-",
  },
  {
    id: "anthropic",
    label: "Anthropic Claude",
    provider: "anthropic",
    defaultBaseUrl: null,
    requiresBaseUrl: false,
    defaultModel: "claude-sonnet-4-20250514",
    suggestedModels: [
      "claude-opus-4-1-20250805",
      "claude-sonnet-4-20250514",
      "claude-3-7-sonnet-20250219",
      "claude-3-5-haiku-20241022",
    ],
    docsUrl: "https://console.anthropic.com/settings/keys",
    keyHintPrefix: "sk-ant-",
  },
  {
    id: "gemini",
    label: "Google Gemini",
    provider: "gemini",
    defaultBaseUrl: null,
    requiresBaseUrl: false,
    defaultModel: "gemini-2.5-flash",
    suggestedModels: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.5-flash-lite"],
    docsUrl: "https://aistudio.google.com/apikey",
    keyHintPrefix: "AIza",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    provider: "openai_compatible",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    requiresBaseUrl: true,
    defaultModel: "deepseek-chat",
    suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
    docsUrl: "https://platform.deepseek.com/api_keys",
    keyHintPrefix: "sk-",
  },
  {
    id: "xai_grok",
    label: "xAI Grok",
    provider: "openai_compatible",
    defaultBaseUrl: "https://api.x.ai/v1",
    requiresBaseUrl: true,
    defaultModel: "grok-3-mini",
    suggestedModels: ["grok-3-mini", "grok-3"],
    docsUrl: "https://console.x.ai",
    keyHintPrefix: "xai-",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    provider: "openai_compatible",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    requiresBaseUrl: true,
    defaultModel: "openai/gpt-4o-mini",
    suggestedModels: [
      "openai/gpt-4o-mini",
      "anthropic/claude-sonnet-4",
      "google/gemini-2.5-flash",
      "deepseek/deepseek-chat",
    ],
    docsUrl: "https://openrouter.ai/keys",
    keyHintPrefix: "sk-or-",
  },
  {
    id: "groq",
    label: "Groq",
    provider: "openai_compatible",
    defaultBaseUrl: "https://api.groq.com/openai/v1",
    requiresBaseUrl: true,
    defaultModel: "llama-3.3-70b-versatile",
    suggestedModels: ["llama-3.3-70b-versatile", "qwen-qwq-32b", "llama-3.1-8b-instant"],
    docsUrl: "https://console.groq.com/keys",
    keyHintPrefix: "gsk_",
  },
  {
    id: "together",
    label: "Together AI",
    provider: "openai_compatible",
    defaultBaseUrl: "https://api.together.xyz/v1",
    requiresBaseUrl: true,
    defaultModel: "Qwen/Qwen3-235B-A22B-fp8-tput",
    suggestedModels: [
      "Qwen/Qwen3-235B-A22B-fp8-tput",
      "deepseek-ai/DeepSeek-V3",
      "meta-llama/Llama-3.3-70B-Instruct-Turbo",
    ],
    docsUrl: "https://api.together.xyz/settings/api-keys",
    keyHintPrefix: "tgp_",
  },
  {
    id: "custom_openai_compatible",
    label: "Custom OpenAI-Compatible",
    provider: "openai_compatible",
    defaultBaseUrl: null,
    requiresBaseUrl: true,
    defaultModel: "gpt-4o-mini",
    suggestedModels: [],
    docsUrl: "",
    keyHintPrefix: "sk-",
  },
] as const;

export function getRunnerPreset(id: string): RunnerPresetDefinition | undefined {
  return RUNNER_PRESETS.find((preset) => preset.id === id);
}

/**
 * Cents per 1,000 tokens: `[inputCentsPer1k, outputCentsPer1k]`.
 * Ordered by longest prefix specificity per provider/model family.
 */
export const MODEL_PRICING_TABLE: ReadonlyArray<readonly [string, readonly [number, number]]> = [
  // Anthropic
  ["anthropic:claude-opus-4", [1.5, 7.5]],
  ["anthropic:claude-sonnet-4", [0.3, 1.5]],
  ["anthropic:claude-3-7-sonnet", [0.3, 1.5]],
  ["anthropic:claude-3-5-sonnet", [0.3, 1.5]],
  ["anthropic:claude-3-5-haiku", [0.08, 0.4]],
  // OpenAI
  ["openai:gpt-5-mini", [0.025, 0.2]],
  ["openai:gpt-5-nano", [0.005, 0.04]],
  ["openai:gpt-5", [0.125, 1.0]],
  ["openai:gpt-4.1-mini", [0.04, 0.16]],
  ["openai:gpt-4.1-nano", [0.01, 0.04]],
  ["openai:gpt-4.1", [0.2, 0.8]],
  ["openai:gpt-4o-mini", [0.015, 0.06]],
  ["openai:gpt-4o", [0.25, 1.0]],
  ["openai:o4-mini", [0.11, 0.44]],
  ["openai:o3-mini", [0.11, 0.44]],
  ["openai:o3", [0.2, 0.8]],
  ["openai:o1-mini", [0.11, 0.44]],
  ["openai:o1", [1.5, 6.0]],
  // Gemini
  ["gemini:gemini-2.5-flash-lite", [0.01, 0.04]],
  ["gemini:gemini-2.5-flash", [0.03, 0.25]],
  ["gemini:gemini-2.5-pro", [0.125, 1.0]],
  // OpenAI-compatible well-known models (DeepSeek / Qwen / Llama / Grok / FPT Neo)
  ["openai_compatible:grok-3-mini", [0.03, 0.05]],
  ["openai_compatible:grok-3", [0.3, 1.5]],
  ["openai_compatible:deepseek-reasoner", [0.055, 0.219]],
  ["openai_compatible:deepseek-chat", [0.027, 0.11]],
  ["openai_compatible:deepseek-v3", [0.027, 0.11]],
  ["openai_compatible:qwen3-32b", [0.02, 0.06]],
  ["openai_compatible:qwen3-235b", [0.06, 0.24]],
  ["openai_compatible:llama-3.3-70b", [0.059, 0.079]],
  ["openai_compatible:llama-3.1-8b", [0.005, 0.008]],
  ["openai_compatible:gpt-5-mini", [0.025, 0.2]],
  ["openai_compatible:gpt-5", [0.125, 1.0]],
  ["openai_compatible:gpt-4o-mini", [0.015, 0.06]],
  ["openai_compatible:gpt-4o", [0.25, 1.0]],
  ["openai_compatible:claude-sonnet-4", [0.3, 1.5]],
  ["openai_compatible:gemini-2.5-flash", [0.03, 0.25]],
];

/**
 * Fallback rate (cents / 1K tokens = $0.50 input / $2.00 output per 1M tokens) used for
 * unknown custom/local models instead of Opus 4 pricing (`V14-01` & `V14-04`).
 */
export const CONSERVATIVE_UNKNOWN_MODEL_RATE: readonly [number, number] = [0.05, 0.2];

export interface ModelCostEstimate {
  costCents: number;
  pricingUnknown: boolean;
  inputCentsPer1k: number;
  outputCentsPer1k: number;
}

function normalizeModelForLookup(model: string): string {
  const lowered = model.trim().toLowerCase();
  // Strip optional vendor namespace prefix (e.g. "openai/gpt-5-mini", "vn:deepseek-v3")
  const slashIdx = lowered.lastIndexOf("/");
  const afterSlash = slashIdx >= 0 ? lowered.slice(slashIdx + 1) : lowered;
  const colonIdx = afterSlash.lastIndexOf(":");
  return colonIdx >= 0 ? afterSlash.slice(colonIdx + 1) : afterSlash;
}

/**
 * Returns true when an OpenAI or OpenAI-compatible reasoning/GPT-5 model requires
 * `max_completion_tokens` instead of legacy `max_tokens`.
 */
export function usesMaxCompletionTokens(model: string): boolean {
  const normalized = normalizeModelForLookup(model);
  return (
    normalized === "gpt-5" ||
    normalized.startsWith("gpt-5-") ||
    normalized.startsWith("gpt-5.") ||
    normalized === "o1" ||
    normalized.startsWith("o1-") ||
    normalized === "o3" ||
    normalized.startsWith("o3-") ||
    normalized === "o4" ||
    normalized.startsWith("o4-")
  );
}

/**
 * Estimates model invocation cost in US cents and flags whether pricing was matched from
 * the verified pricing table or fell back to the conservative reservation rate.
 */
export function estimateModelCostCents(
  provider: HostedRunnerProviderKind,
  model: string,
  promptTokens: number,
  completionTokens: number,
): ModelCostEstimate {
  const trimmedModel = model.trim().toLowerCase();
  const normalizedModel = normalizeModelForLookup(trimmedModel);
  const directKey = `${provider}:${trimmedModel}`;
  const normalizedKey = `${provider}:${normalizedModel}`;
  const match =
    MODEL_PRICING_TABLE.find(([prefix]) => directKey.startsWith(prefix)) ??
    MODEL_PRICING_TABLE.find(([prefix]) => normalizedKey.startsWith(prefix));
  const pricingUnknown = !match;
  const rates = match?.[1] ?? CONSERVATIVE_UNKNOWN_MODEL_RATE;
  const raw =
    (Math.max(0, promptTokens) * rates[0] + Math.max(0, completionTokens) * rates[1]) / 1000;
  return {
    costCents: Number(Math.max(0.01, raw).toFixed(4)),
    pricingUnknown,
    inputCentsPer1k: rates[0],
    outputCentsPer1k: rates[1],
  };
}

/**
 * Script-aware token estimator tuned for English/ASCII, Vietnamese diacritics, and Japanese/CJK.
 * Replaces naive UTF-8 byte-length / 4 heuristics that mis-estimate VI/JA prompts by 2-3x.
 */
export function estimateMultilingualTokens(text: string): number {
  if (!text) return 0;
  let tokenUnits = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      // Hiragana, Katakana, CJK Unified Ideographs, CJK Symbols/Punctuation, Half/Fullwidth forms
      (cp >= 0x3000 && cp <= 0x30ff) ||
      (cp >= 0x3400 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xff00 && cp <= 0xffef)
    ) {
      // CJK/Japanese averages ~0.65 - 0.85 tokens per character
      tokenUnits += 0.75;
    } else if (
      // Latin Extended-A/B & Latin Extended Additional (Vietnamese diacritics)
      (cp >= 0x00c0 && cp <= 0x024f) ||
      (cp >= 0x1e00 && cp <= 0x1eff)
    ) {
      // Vietnamese accented letters average ~0.45 tokens per character
      tokenUnits += 0.45;
    } else if (cp > 0xffff) {
      // Emoji / surrogate pair symbols typically take 1.5-2 tokens
      tokenUnits += 1.5;
    } else if (cp <= 0x7f) {
      // ASCII/English averages ~0.25 tokens per character (4 chars/token)
      tokenUnits += 0.25;
    } else {
      // Other non-ASCII scripts
      tokenUnits += 0.5;
    }
  }
  return Math.max(1, Math.ceil(tokenUnits));
}
