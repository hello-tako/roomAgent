import { describe, expect, it } from "vitest";
import { routeKumiroArgv, runKumiroCli } from "../src/kumiro-cli.ts";

function cap() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s) },
  };
}
const ON = { KUMIRO_V14_UNIFIED_CLI: "1", KUMIRO_V14_COMPLETION: "1" };

describe("V14 E20 kumiro completion", () => {
  it("routes completion", () => {
    expect(routeKumiroArgv(["completion", "bash"])).toEqual({
      command: "completion",
      argv: ["bash"],
    });
  });
  it("is off by default", async () => {
    const a = cap();
    const env = { KUMIRO_V14_UNIFIED_CLI: "1" };
    expect(await runKumiroCli(["completion", "bash"], { env, io: a.io })).toBe(2);
    expect(a.out).toEqual([]);
  });
  it("prints bash script", async () => {
    const a = cap();
    expect(await runKumiroCli(["completion", "bash"], { env: ON, io: a.io })).toBe(0);
    expect(a.out[0]).toContain("complete -W");
    expect(a.out[0]).toContain("whoami");
  });
  it("prints zsh script", async () => {
    const a = cap();
    expect(await runKumiroCli(["completion", "zsh"], { env: ON, io: a.io })).toBe(0);
    expect(a.out[0]).toBe("#compdef kumiro");
  });
  it("rejects unknown shell", async () => {
    const a = cap();
    expect(await runKumiroCli(["completion", "fish"], { env: ON, io: a.io })).toBe(1);
    expect(a.err.length).toBe(1);
  });
});
