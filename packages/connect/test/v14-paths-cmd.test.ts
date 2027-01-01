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
const ON = { KUMIRO_V14_UNIFIED_CLI: "1", KUMIRO_V14_PATHS_CMD: "1", HOME: "/home/x" };

describe("V14 E18 kumiro paths", () => {
  it("routes paths", () => {
    expect(routeKumiroArgv(["paths"])).toEqual({ command: "paths", argv: [] });
  });
  it("is off by default", async () => {
    const a = cap();
    expect(await runKumiroCli(["paths"], { env: { KUMIRO_V14_UNIFIED_CLI: "1" }, io: a.io })).toBe(
      2,
    );
    expect(a.out).toEqual([]);
  });
  it("prints both paths", async () => {
    const a = cap();
    expect(await runKumiroCli(["paths"], { env: ON, io: a.io })).toBe(0);
    expect(a.out[0]).toMatch(/^credentials: /);
    expect(a.out[1]).toMatch(/outbound-queue\.jsonl$/);
  });
  it("prints json", async () => {
    const a = cap();
    expect(await runKumiroCli(["paths", "--json"], { env: ON, io: a.io })).toBe(0);
    const j = JSON.parse(a.out[0] ?? "{}");
    expect(Object.keys(j)).toEqual(["credentials", "queue"]);
  });
});
