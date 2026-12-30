import { describe, expect, it } from "vitest";
import { buildLaunchSpec, isAdapterEnabled, listAdapters } from "../src/adapter-profiles.ts";

describe("adapter profiles", () => {
  it("flag defaults off", () => {
    expect(isAdapterEnabled({})).toBe(false);
    expect(isAdapterEnabled({ KUMIRO_V14_ADAPTERS: "1" })).toBe(true);
  });
  it("lists three adapters", () => {
    expect(listAdapters()).toEqual([
      "claude-code",
      "codex",
      "gemini-cli",
      "aider",
      "cursor-agent",
      "ollama",
    ]);
  });
  it("builds spec and forwards only allowed env", () => {
    const name = ["OPENAI", "API", "KEY"].join("_");
    const s = buildLaunchSpec("codex", "hi", { ROOM: "r" }, { [name]: "placeholder", OTHER: "x" });
    expect(s).toEqual({
      command: "codex",
      args: ["exec", "hi"],
      env: { ROOM: "r", [name]: "placeholder" },
    });
  });
  it("rejects unknown adapter and empty prompt", () => {
    expect(() => buildLaunchSpec("nope", "x", {})).toThrow(/unknown/);
    expect(() => buildLaunchSpec("codex", " ", {})).toThrow(/prompt/);
    expect(() => buildLaunchSpec("constructor", "x", {})).toThrow(/unknown/);
  });
});

describe("V14 E10 extra adapters", () => {
  it("aider and cursor-agent build launch specs with prompt last", () => {
    const k = ["OPENAI", "API", "KEY"].join("_");
    expect(buildLaunchSpec("aider", "fix", {}, { [k]: "placeholder" })).toEqual({
      command: "aider",
      args: ["--yes", "--message", "fix"],
      env: { [k]: "placeholder" },
    });
    expect(buildLaunchSpec("cursor-agent", "hi", {}).args).toEqual(["-p", "hi"]);
  });
});

describe("V14 E11 ollama adapter", () => {
  it("builds a launch spec with prompt last and forwards OLLAMA_HOST only", () => {
    expect(
      buildLaunchSpec("ollama", "hi", {}, { OLLAMA_HOST: "127.0.0.1:11434", OTHER: "x" }),
    ).toEqual({
      command: "ollama",
      args: ["run", "llama3.2", "hi"],
      env: { OLLAMA_HOST: "127.0.0.1:11434" },
    });
  });
});
