import { describe, expect, it } from "vitest";
import type { CliIo } from "../src/cli.ts";
import { KUMIRO_UNIFIED_CLI_FLAG, routeKumiroArgv, runKumiroCli } from "../src/kumiro-cli.ts";

function capture(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (l) => out.push(l), stderr: (l) => err.push(l) }, out, err };
}
const BASE = { [KUMIRO_UNIFIED_CLI_FLAG]: "1" };
const ON = { ...BASE, KUMIRO_V14_HEARTBEAT: "1" };

describe("V14 E14 kumiro heartbeat plan", () => {
  it("routes", () => {
    expect(routeKumiroArgv(["heartbeat", "plan"])).toEqual({
      command: "heartbeat",
      argv: ["plan"],
    });
  });
  it("is off without the flag", async () => {
    const { io, err } = capture();
    expect(await runKumiroCli(["heartbeat", "plan"], { env: BASE, io })).toBe(2);
    expect(err.join("\n")).toContain("KUMIRO_V14_HEARTBEAT");
  });
  it("rejects unknown subcommand", async () => {
    const { io } = capture();
    expect(await runKumiroCli(["heartbeat", "x"], { env: ON, io })).toBe(1);
  });
  it("prints json plan with backoff growing", async () => {
    const a = capture();
    expect(
      await runKumiroCli(["heartbeat", "plan", "--json", "--agent", "a1"], { env: ON, io: a.io }),
    ).toBe(0);
    const p0 = JSON.parse(a.out[0]!);
    expect(p0.payload.agent).toBe("a1");
    expect(p0.payload.status).toBe("idle");
    expect(p0.delayMs).toBeGreaterThanOrEqual(24_000);
    expect(p0.delayMs).toBeLessThanOrEqual(36_000);
    const b = capture();
    await runKumiroCli(["heartbeat", "plan", "--json", "--failures", "10"], { env: ON, io: b.io });
    expect(JSON.parse(b.out[0]!).delayMs).toBeGreaterThan(200_000);
  });
  it("prints text", async () => {
    const a = capture();
    await runKumiroCli(["heartbeat", "plan"], { env: ON, io: a.io });
    expect(a.out[0]).toMatch(/^next heartbeat in \d+ms/);
  });
});
