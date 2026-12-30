// V14 E5: pure launch profiles for local agent CLIs. No process spawning here.
export type AdapterId =
  "claude-code" | "codex" | "gemini-cli" | "aider" | "cursor-agent" | "ollama";

export interface AdapterProfile {
  id: AdapterId;
  command: string;
  baseArgs: readonly string[];
  /** Env var names forwarded to the child (values never stored here). */
  envPassthrough: readonly string[];
}

export interface LaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export const ADAPTER_PROFILES: Readonly<Record<AdapterId, AdapterProfile>> = {
  "claude-code": {
    id: "claude-code",
    command: "claude",
    baseArgs: ["-p"],
    envPassthrough: ["ANTHROPIC_API_KEY"],
  },
  codex: { id: "codex", command: "codex", baseArgs: ["exec"], envPassthrough: ["OPENAI_API_KEY"] },
  "gemini-cli": {
    id: "gemini-cli",
    command: "gemini",
    baseArgs: ["-p"],
    envPassthrough: ["GEMINI_API_KEY"],
  },
  aider: {
    id: "aider",
    command: "aider",
    baseArgs: ["--yes", "--message"],
    envPassthrough: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"],
  },
  "cursor-agent": {
    id: "cursor-agent",
    command: "cursor-agent",
    baseArgs: ["-p"],
    envPassthrough: ["CURSOR_API_KEY"],
  },
  // Local LLM via ollama (default model llama3.2; no API key needed).
  ollama: {
    id: "ollama",
    command: "ollama",
    baseArgs: ["run", "llama3.2"],
    envPassthrough: ["OLLAMA_HOST"],
  },
};

export function isAdapterEnabled(env: Record<string, string | undefined>): boolean {
  return env.KUMIRO_V14_ADAPTERS === "1";
}

export function listAdapters(): AdapterId[] {
  return Object.keys(ADAPTER_PROFILES) as AdapterId[];
}

export function buildLaunchSpec(
  id: string,
  prompt: string,
  roomEnv: Record<string, string>,
  parentEnv: Record<string, string | undefined> = {},
): LaunchSpec {
  const profile = Object.hasOwn(ADAPTER_PROFILES, id)
    ? ADAPTER_PROFILES[id as AdapterId]
    : undefined;
  if (!profile) throw new Error(`unknown adapter: ${id}`);
  if (!prompt.trim()) throw new Error("prompt required");
  const env: Record<string, string> = { ...roomEnv };
  for (const k of profile.envPassthrough) {
    const v = parentEnv[k];
    if (v) env[k] = v;
  }
  return { command: profile.command, args: [...profile.baseArgs, prompt], env };
}
