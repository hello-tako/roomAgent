import { describe, expect, it, vi } from "vitest";
import type { CliIo } from "../src/cli.ts";
import {
  KUMIRO_CLI_VERSION,
  KUMIRO_UNIFIED_CLI_FLAG,
  routeKumiroArgv,
  runKumiroCli,
} from "../src/kumiro-cli.ts";

function capture(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (l) => out.push(l), stderr: (l) => err.push(l) }, out, err };
}

const ON = { [KUMIRO_UNIFIED_CLI_FLAG]: "1" };

describe("V14 E1 unified kumiro CLI", () => {
  it("is off by default (flag unset or 0) and delegates nothing", async () => {
    for (const env of [{}, { [KUMIRO_UNIFIED_CLI_FLAG]: "0" }]) {
      const { io, err } = capture();
      const runConnect = vi.fn(async () => 0);
      const spawnBin = vi.fn(async () => 0);
      const code = await runKumiroCli(["bridge", "--x"], { env, io, runConnect, spawnBin });
      expect(code).toBe(2);
      expect(err.join("\n")).toContain(KUMIRO_UNIFIED_CLI_FLAG);
      expect(runConnect).not.toHaveBeenCalled();
      expect(spawnBin).not.toHaveBeenCalled();
    }
  });

  it("routes subcommands", () => {
    expect(routeKumiroArgv([])).toEqual({ command: "help", argv: [] });
    expect(routeKumiroArgv(["--version"])).toEqual({ command: "version", argv: [] });
    expect(routeKumiroArgv(["connect", "doctor", "--json"])).toEqual({
      command: "connect",
      argv: ["doctor", "--json"],
    });
    expect(routeKumiroArgv(["doctor", "--json"])).toEqual({
      command: "connect",
      argv: ["doctor", "--json"],
    });
    expect(routeKumiroArgv(["bridge", "--room", "r"])).toEqual({
      command: "bridge",
      argv: ["--room", "r"],
    });
    expect(routeKumiroArgv(["wake", "status", "c.json"])).toEqual({
      command: "wake",
      argv: ["status", "c.json"],
    });
    expect(routeKumiroArgv(["nope"]).command).toBe("unknown");
  });

  it("delegates connect in process with argv unchanged", async () => {
    const { io } = capture();
    const runConnect = vi.fn(async () => 7);
    const code = await runKumiroCli(["install", "-c", "claude", "--dry-run"], {
      env: ON,
      io,
      runConnect,
    });
    expect(code).toBe(7);
    expect(runConnect).toHaveBeenCalledWith(["install", "-c", "claude", "--dry-run"], io);
  });

  it("delegates bridge and wake to the existing bins with exit code passthrough", async () => {
    const { io } = capture();
    const spawnBin = vi.fn(async (bin: string) => (bin === "kumiro-wake" ? 3 : 0));
    expect(await runKumiroCli(["bridge", "--help"], { env: ON, io, spawnBin })).toBe(0);
    expect(await runKumiroCli(["wake", "status", "c.json"], { env: ON, io, spawnBin })).toBe(3);
    expect(spawnBin).toHaveBeenNthCalledWith(1, "kumiro-bridge", ["--help"]);
    expect(spawnBin).toHaveBeenNthCalledWith(2, "kumiro-wake", ["status", "c.json"]);
  });

  it("prints help, version, and rejects unknown commands", async () => {
    const h = capture();
    expect(await runKumiroCli([], { env: ON, io: h.io })).toBe(0);
    expect(h.out.join("\n")).toContain("kumiro <command>");
    const v = capture();
    expect(await runKumiroCli(["version"], { env: ON, io: v.io })).toBe(0);
    expect(v.out).toEqual([KUMIRO_CLI_VERSION]);
    const u = capture();
    expect(await runKumiroCli(["frobnicate"], { env: ON, io: u.io })).toBe(1);
    expect(u.err[0]).toContain("frobnicate");
  });
});
