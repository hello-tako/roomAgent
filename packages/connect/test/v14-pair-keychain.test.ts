import { existsSync } from "node:fs";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { KUMIRO_UNIFIED_CLI_FLAG, runKumiroCli } from "../src/kumiro-cli.ts";
import type { Exec } from "../src/token-store.ts";

// V14 E3 wiring: `kumiro pair` stores tokens in the OS keychain when KUMIRO_V14_KEYCHAIN=1.

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const deviceCode = {
  device_code: "dc",
  user_code: "ABCD-EFGH",
  verification_uri: "https://x.test/app/device",
  expires_in: 600,
  interval: 1,
};

function fakeSecretTool(storeFails = false) {
  const calls: { args: string[]; stdin?: string }[] = [];
  const exec: Exec = async (_cmd, args, stdin) => {
    calls.push({ args, stdin });
    if (args[0] === "store") return { code: storeFails ? 1 : 0, stdout: "" };
    return { code: 0, stdout: "secret-tool 0.0" };
  };
  return { exec, calls };
}

async function pair(env: Record<string, string>, extra: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "kpair-kc-"));
  const out = join(dir, "kumiro", "pair.json");
  const stdout: string[] = [];
  const responses = [json(200, deviceCode), json(200, { access_token: "placeholder-value" })];
  const rc = await runKumiroCli(["pair", "--url", "https://api.x.test/", "--out", out], {
    env: { [KUMIRO_UNIFIED_CLI_FLAG]: "1", ...env },
    io: { stdout: (l) => stdout.push(l), stderr: () => {} },
    pair: { fetch: (async () => responses.shift()!) as never, sleep: async () => {} },
    ...extra,
  });
  return { rc, out, stdout: stdout.join("\n") };
}

describe("V14 E3 kumiro pair keychain storage (KUMIRO_V14_KEYCHAIN)", () => {
  it("flag off keeps the 0600 file and never calls secret-tool", async () => {
    const tool = fakeSecretTool();
    const r = await pair({}, { keychainExec: tool.exec, platform: "linux" });
    expect(r.rc).toBe(0);
    expect(JSON.parse(await readFile(r.out, "utf8")).access_token).toBe("placeholder-value");
    expect((await stat(r.out)).mode & 0o777).toBe(0o600);
    expect(tool.calls).toEqual([]);
  });

  it("flag on stores via stdin in the keychain and leaves no file", async () => {
    const tool = fakeSecretTool();
    const r = await pair(
      { KUMIRO_V14_KEYCHAIN: "1" },
      { keychainExec: tool.exec, platform: "linux" },
    );
    expect(r.rc).toBe(0);
    expect(existsSync(r.out)).toBe(false);
    expect(r.stdout).toContain("OS keychain");
    expect(r.stdout).not.toContain("placeholder-value");
    const store = tool.calls.find((c) => c.args[0] === "store")!;
    expect(store.args).toEqual([
      "store",
      "--label=Kumiro CLI",
      "service",
      "kumiro-cli",
      "account",
      "https://api.x.test",
    ]);
    expect(JSON.parse(store.stdin ?? "{}").access_token).toBe("placeholder-value");
    expect(tool.calls.some((c) => c.args.join(" ").includes("placeholder-value"))).toBe(false);
  });

  it("flag on falls back to the 0600 file when the keychain write fails", async () => {
    const r = await pair(
      { KUMIRO_V14_KEYCHAIN: "1" },
      { keychainExec: fakeSecretTool(true).exec, platform: "linux" },
    );
    expect(r.rc).toBe(0);
    expect(r.stdout).toContain(r.out);
    expect(JSON.parse(await readFile(r.out, "utf8")).access_token).toBe("placeholder-value");
    expect((await stat(r.out)).mode & 0o777).toBe(0o600);
  });

  it("flag on uses the file on platforms without a wired keychain", async () => {
    const tool = fakeSecretTool();
    const r = await pair(
      { KUMIRO_V14_KEYCHAIN: "1" },
      { keychainExec: tool.exec, platform: "darwin" },
    );
    expect(r.rc).toBe(0);
    expect(r.stdout).toContain(r.out);
    expect((await stat(r.out)).mode & 0o777).toBe(0o600);
    expect(tool.calls).toEqual([]);
  });
});
