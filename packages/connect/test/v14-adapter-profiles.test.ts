import { describe, expect, it } from "vitest";
import { buildLaunchSpec, isAdapterEnabled, listAdapters } from "../src/adapter-profiles.ts";

describe("adapter profiles", () => {
  it("flag defaults off", () => {
    expect(isAdapterEnabled({})).toBe(false);
    expect(isAdapterEnabled({ KUMIRO_V14_ADAPTERS: "1" })).toBe(true);
  });
  it("lists three adapters", () => {
    expect(listAdapters()).toEqual(["claude-code", "codex", "gemini-cli"]);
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
