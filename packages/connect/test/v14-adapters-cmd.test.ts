import { describe, expect, it } from "vitest";
import type { CliIo } from "../src/cli.ts";
import { KUMIRO_UNIFIED_CLI_FLAG, routeKumiroArgv, runKumiroCli } from "../src/kumiro-cli.ts";

function capture(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (l) => out.push(l), stderr: (l) => err.push(l) }, out, err };
}
const ON = { [KUMIRO_UNIFIED_CLI_FLAG]: "1", KUMIRO_V14_ADAPTERS: "1" };

describe("V14 E7 kumiro adapters", () => {
  it("routes", () => {
    expect(routeKumiroArgv(["adapters", "--json"])).toEqual({
      command: "adapters",
      argv: ["--json"],
    });
  });
  it("is off without KUMIRO_V14_ADAPTERS", async () => {
    const { io, err } = capture();
    const code = await runKumiroCli(["adapters"], { env: { [KUMIRO_UNIFIED_CLI_FLAG]: "1" }, io });
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("KUMIRO_V14_ADAPTERS");
  });
  it("lists adapters with injected PATH detection", async () => {
    const { io, out } = capture();
    const code = await runKumiroCli(["adapters"], {
      env: ON,
      io,
      commandExists: (c) => c === "codex",
    });
    expect(code).toBe(0);
    expect(out).toContain("codex\tcodex\tfound");
    expect(out).toContain("claude-code\tclaude\tmissing");
  });
  it("prints json", async () => {
    const { io, out } = capture();
    await runKumiroCli(["adapters", "--json"], { env: ON, io, commandExists: () => true });
    const rows = JSON.parse(out[0]!);
    expect(rows.map((r: { id: string }) => r.id)).toEqual([
      "claude-code",
      "codex",
      "gemini-cli",
      "aider",
      "cursor-agent",
      "ollama",
    ]);
    expect(rows.every((r: { installed: boolean }) => r.installed)).toBe(true);
  });
});
