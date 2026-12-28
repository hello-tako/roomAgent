import { describe, expect, it } from "vitest";
import { runKumiroCli } from "../src/kumiro-cli.ts";

function run(argv: string[], env: Record<string, string>) {
  const out: string[] = [];
  const err: string[] = [];
  return runKumiroCli(argv, {
    env,
    io: { stdout: (l) => out.push(l), stderr: (l) => err.push(l) },
  }).then((code) => ({ code, out, err }));
}

const ON = { KUMIRO_V14_UNIFIED_CLI: "1", KUMIRO_V14_PATH_ALLOWLIST: "1" };

describe("V14 E6 kumiro path-check", () => {
  it("is off without the allowlist flag", async () => {
    const r = await run(["path-check", "/a/b", "--root", "/a"], { KUMIRO_V14_UNIFIED_CLI: "1" });
    expect(r.code).toBe(2);
  });
  it("allows inside root, denies outside and traversal", async () => {
    expect((await run(["path-check", "/a/b/c", "--root", "/a"], ON)).code).toBe(0);
    expect((await run(["path-check", "/a/../etc", "--root", "/a"], ON)).code).toBe(1);
    expect((await run(["path-check", "/etc/passwd", "--root", "/a"], ON)).code).toBe(1);
  });
  it("needs a path and a root", async () => {
    expect((await run(["path-check"], ON)).code).toBe(1);
    expect((await run(["path-check", "/a"], ON)).code).toBe(1);
  });
});
