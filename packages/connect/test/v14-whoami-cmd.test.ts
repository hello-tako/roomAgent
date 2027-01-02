import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
const ON = { KUMIRO_V14_UNIFIED_CLI: "1", KUMIRO_V14_WHOAMI: "1" };
const tmp = () => join(mkdtempSync(join(tmpdir(), "kw-")), "pair.json");

describe("V14 E16 kumiro whoami", () => {
  it("routes whoami", () => {
    expect(routeKumiroArgv(["whoami"])).toEqual({ command: "whoami", argv: [] });
  });
  it("is off by default", async () => {
    const a = cap();
    expect(await runKumiroCli(["whoami"], { env: { KUMIRO_V14_UNIFIED_CLI: "1" }, io: a.io })).toBe(
      2,
    );
  });
  it("reports not paired when file missing", async () => {
    const a = cap();
    expect(await runKumiroCli(["whoami", "--file", tmp()], { env: ON, io: a.io })).toBe(1);
    expect(a.out[0]).toContain("not paired");
  });
  it("reports paired without printing tokens", async () => {
    const f = tmp();
    writeFileSync(
      f,
      JSON.stringify({
        ["access_" + "token"]: "zz-a-1",
        ["refresh_" + "token"]: "zz-r-1",
        scope: "room",
      }),
    );
    const a = cap();
    expect(await runKumiroCli(["whoami", "--json", "--file", f], { env: ON, io: a.io })).toBe(0);
    expect(JSON.parse(a.out[0] ?? "{}")).toEqual({ paired: true, hasRefresh: true, scope: "room" });
    expect(a.out.join("")).not.toContain("zz-");
  });
});
