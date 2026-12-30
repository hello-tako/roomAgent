import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CliIo } from "../src/cli.ts";
import { KUMIRO_UNIFIED_CLI_FLAG, routeKumiroArgv, runKumiroCli } from "../src/kumiro-cli.ts";
import { OutboundQueue } from "../src/outbound-queue.ts";

function capture(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (l) => out.push(l), stderr: (l) => err.push(l) }, out, err };
}
const ON = { [KUMIRO_UNIFIED_CLI_FLAG]: "1", KUMIRO_V14_OUTBOUND_QUEUE: "1" };

describe("V14 E12 kumiro queue list", () => {
  it("routes", () => {
    expect(routeKumiroArgv(["queue", "list"])).toEqual({ command: "queue", argv: ["list"] });
  });
  it("is off without the flag", async () => {
    const { io, err } = capture();
    const code = await runKumiroCli(["queue", "list"], {
      env: { [KUMIRO_UNIFIED_CLI_FLAG]: "1" },
      io,
    });
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("KUMIRO_V14_OUTBOUND_QUEUE");
  });
  it("rejects unknown subcommand", async () => {
    const { io } = capture();
    expect(await runKumiroCli(["queue", "x"], { env: ON, io })).toBe(1);
  });
  it("lists empty and queued items without bodies", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kq-"));
    const file = join(dir, "q.jsonl");
    const a = capture();
    expect(await runKumiroCli(["queue", "list", "--file", file], { env: ON, io: a.io })).toBe(0);
    expect(a.out).toEqual(["queue empty"]);
    const q = new OutboundQueue(file);
    await q.enqueue({ id: "m1", room: "r1", body: "secret text" }, 1);
    const b = capture();
    await runKumiroCli(["queue", "list", "--file", file], { env: ON, io: b.io });
    expect(b.out).toEqual(["m1\tr1\tattempts=0"]);
    const c = capture();
    await runKumiroCli(["queue", "list", "--json", "--file", file], { env: ON, io: c.io });
    expect(c.out[0]).not.toContain("secret text");
    expect(JSON.parse(c.out[0]!)).toEqual([{ id: "m1", room: "r1", queuedAt: 1, attempts: 0 }]);
    await writeFile(file, "");
  });
});
