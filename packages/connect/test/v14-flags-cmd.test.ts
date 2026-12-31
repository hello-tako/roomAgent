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
const ON = { KUMIRO_V14_UNIFIED_CLI: "1" };

describe("V14 E15 kumiro flags", () => {
  it("routes flags", () => {
    expect(routeKumiroArgv(["flags", "--json"])).toEqual({ command: "flags", argv: ["--json"] });
  });
  it("prints all flags off by default", async () => {
    const a = cap();
    expect(await runKumiroCli(["flags"], { env: ON, io: a.io })).toBe(0);
    expect(a.out).toContain("KUMIRO_V14_HEARTBEAT=0");
    expect(a.out).toContain("KUMIRO_V14_UNIFIED_CLI=1");
  });
  it("json reflects enabled flags", async () => {
    const a = cap();
    await runKumiroCli(["flags", "--json"], { env: { ...ON, KUMIRO_V14_DOCTOR: "1" }, io: a.io });
    const rows = JSON.parse(a.out[0] ?? "[]") as { name: string; on: boolean }[];
    expect(rows.find((r) => r.name === "KUMIRO_V14_DOCTOR")?.on).toBe(true);
    expect(rows.find((r) => r.name === "KUMIRO_V14_ADAPTERS")?.on).toBe(false);
  });
});
