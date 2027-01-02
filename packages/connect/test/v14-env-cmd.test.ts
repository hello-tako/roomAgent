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
const ON = {
  KUMIRO_V14_UNIFIED_CLI: "1",
  KUMIRO_V14_ENV_CMD: "1",
  KUMIRO_DEMO_VAR: "hidden-value-xyz",
  KUMIRO_EMPTY: "",
  OTHER: "x",
};

describe("V14 E19 kumiro env", () => {
  it("routes env", () => {
    expect(routeKumiroArgv(["env"])).toEqual({ command: "env", argv: [] });
  });
  it("is off by default", async () => {
    const a = cap();
    expect(await runKumiroCli(["env"], { env: { KUMIRO_V14_UNIFIED_CLI: "1" }, io: a.io })).toBe(2);
    expect(a.out).toEqual([]);
  });
  it("lists names only, never values", async () => {
    const a = cap();
    expect(await runKumiroCli(["env"], { env: ON, io: a.io })).toBe(0);
    expect(a.out).toEqual(["KUMIRO_DEMO_VAR", "KUMIRO_V14_ENV_CMD", "KUMIRO_V14_UNIFIED_CLI"]);
    expect(a.out.join("")).not.toContain("hidden-value");
  });
  it("prints json", async () => {
    const a = cap();
    expect(await runKumiroCli(["env", "--json"], { env: ON, io: a.io })).toBe(0);
    expect(JSON.parse(a.out[0] ?? "{}").set).toContain("KUMIRO_DEMO_VAR");
  });
});
