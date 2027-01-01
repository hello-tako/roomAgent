import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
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
const ON = { KUMIRO_V14_UNIFIED_CLI: "1", KUMIRO_V14_LOGOUT: "1" };
const tmp = () => join(mkdtempSync(join(tmpdir(), "kl-")), "pair.json");

describe("V14 E17 kumiro logout", () => {
  it("routes logout", () => {
    expect(routeKumiroArgv(["logout"])).toEqual({ command: "logout", argv: [] });
  });
  it("is off by default and keeps the file", async () => {
    const f = tmp();
    writeFileSync(f, "{}");
    const a = cap();
    const env = { KUMIRO_V14_UNIFIED_CLI: "1" };
    expect(await runKumiroCli(["logout", "--file", f], { env, io: a.io })).toBe(2);
    expect(existsSync(f)).toBe(true);
  });
  it("removes the saved file", async () => {
    const f = tmp();
    writeFileSync(f, "{}");
    const a = cap();
    expect(await runKumiroCli(["logout", "--file", f], { env: ON, io: a.io })).toBe(0);
    expect(existsSync(f)).toBe(false);
    expect(a.out[0]).toContain("logged out");
  });
  it("is idempotent when nothing is saved", async () => {
    const a = cap();
    expect(await runKumiroCli(["logout", "--file", tmp()], { env: ON, io: a.io })).toBe(0);
    expect(a.out[0]).toContain("already logged out");
  });
});
