import { describe, expect, it } from "vitest";
import type { CliIo } from "../src/cli.ts";
import { KUMIRO_UNIFIED_CLI_FLAG, routeKumiroArgv, runKumiroCli } from "../src/kumiro-cli.ts";

function capture(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (l) => out.push(l), stderr: (l) => err.push(l) }, out, err };
}
const ON = { [KUMIRO_UNIFIED_CLI_FLAG]: "1", KUMIRO_V14_SANDBOX_CMD: "1" };

describe("V14 E9 kumiro sandbox", () => {
  it("routes", () => {
    expect(routeKumiroArgv(["sandbox", "codex"]).command).toBe("sandbox");
  });
  it("is off without flag", async () => {
    const { io, err } = capture();
    const code = await runKumiroCli(["sandbox", "codex"], {
      env: { [KUMIRO_UNIFIED_CLI_FLAG]: "1" },
      io,
    });
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("KUMIRO_V14_SANDBOX_CMD");
  });
  it("dry-run prints spec, env keys only, never spawns", async () => {
    const { io, out } = capture();
    let spawned = false;
    const code = await runKumiroCli(["sandbox", "codex", "--prompt", "hi", "--root", "/tmp/w"], {
      env: { ...ON, OPENAI_API_KEY: "placeholder-v1" },
      io,
      spawnCmd: async () => ((spawned = true), 0),
    });
    expect(code).toBe(0);
    expect(spawned).toBe(false);
    expect(out[0]).toBe('dry-run: codex "exec" "hi"');
    expect(out[2]).toBe("env: OPENAI_API_KEY");
    expect(out.join("\n")).not.toContain("placeholder-v1");
  });
  it("denies cwd outside roots", async () => {
    const { io, err } = capture();
    const code = await runKumiroCli(
      ["sandbox", "codex", "--prompt", "hi", "--root", "/tmp/w", "--cwd", "/etc"],
      { env: ON, io },
    );
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("denied");
  });
  it("rejects unknown adapter and missing args", async () => {
    const a = capture();
    expect(
      await runKumiroCli(["sandbox", "nope", "--prompt", "x", "--root", "/tmp/w"], {
        env: ON,
        io: a.io,
      }),
    ).toBe(1);
    const b = capture();
    expect(await runKumiroCli(["sandbox", "codex"], { env: ON, io: b.io })).toBe(1);
  });
  it("--run spawns with guarded cwd and filtered env", async () => {
    const { io } = capture();
    let got: { command: string; cwd: string; env: Record<string, string> } | undefined;
    const code = await runKumiroCli(
      ["sandbox", "codex", "--prompt", "hi", "--root", "/tmp/w", "--run"],
      {
        env: { ...ON, OPENAI_API_KEY: "placeholder-v2", PATH: "/bin", UNRELATED: "x" },
        io,
        spawnCmd: async (command, _a, o) => ((got = { command, ...o }), 7),
      },
    );
    expect(code).toBe(7);
    expect(got?.command).toBe("codex");
    expect(got?.cwd).toBe("/tmp/w");
    expect(got?.env.UNRELATED).toBeUndefined();
    expect(got?.env.OPENAI_API_KEY).toBe("placeholder-v2");
  });
});
