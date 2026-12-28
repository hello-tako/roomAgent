import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { KUMIRO_UNIFIED_CLI_FLAG, runKumiroCli } from "../src/kumiro-cli.ts";
import { pairDevice, PairError, saveTokensFile } from "../src/pair.ts";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const code = {
  device_code: "dc",
  user_code: "ABCD-EFGH",
  verification_uri: "https://x.test/app/device",
  expires_in: 600,
  interval: 5,
};

describe("V14 E2 pair", () => {
  it("polls through pending and slow_down then returns tokens", async () => {
    const seq = [
      json(200, code),
      json(400, { error: "authorization_pending" }),
      json(400, { error: "slow_down" }),
      json(200, { access_token: "placeholder-at", refresh_token: "placeholder-rt" }),
    ];
    const f = vi.fn(async () => seq.shift()!) as unknown as typeof fetch;
    const sleeps: number[] = [];
    const tokens = await pairDevice(
      { baseUrl: "https://x.test/" },
      { fetch: f, sleep: async (ms) => void sleeps.push(ms) },
    );
    expect(tokens.access_token).toBe("placeholder-at");
    expect(sleeps).toEqual([5000, 5000, 10000]);
  });

  it("fails on denied and on expiry", async () => {
    const f1 = vi
      .fn()
      .mockResolvedValueOnce(json(200, code))
      .mockResolvedValueOnce(json(400, { error: "access_denied", error_description: "no" }));
    await expect(
      pairDevice({ baseUrl: "https://x.test" }, { fetch: f1 as never, sleep: async () => {} }),
    ).rejects.toMatchObject({ code: "access_denied" });
    let t = 0;
    const f2 = vi.fn().mockResolvedValueOnce(json(200, { ...code, expires_in: 10 }));
    await expect(
      pairDevice(
        { baseUrl: "https://x.test" },
        { fetch: f2 as never, sleep: async () => {}, now: () => (t += 20000) },
      ),
    ).rejects.toBeInstanceOf(PairError);
  });

  it("saves tokens with mode 0600", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kpair-"));
    const p = join(dir, "sub", "pair.json");
    await saveTokensFile(p, { access_token: "placeholder-at" });
    expect(JSON.parse(await readFile(p, "utf8")).access_token).toBe("placeholder-at");
    expect((await stat(p)).mode & 0o777).toBe(0o600);
  });

  it("kumiro pair prints code, never the token, and needs a url", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l) };
    const env = { [KUMIRO_UNIFIED_CLI_FLAG]: "1" };
    expect(await runKumiroCli(["pair"], { env, io })).toBe(1);
    const seq = [json(200, code), json(200, { access_token: "placeholder-value" })];
    const save = vi.fn(async () => {});
    const rc = await runKumiroCli(["pair", "--url", "https://x.test", "--out", "/tmp/p.json"], {
      env,
      io,
      pair: { fetch: (async () => seq.shift()!) as never, sleep: async () => {} },
      saveTokens: save,
    });
    expect(rc).toBe(0);
    expect(out.join("\n")).toContain("ABCD-EFGH");
    expect(out.join("\n")).not.toContain("placeholder-value");
    expect(save).toHaveBeenCalledWith("/tmp/p.json", { access_token: "placeholder-value" });
  });
});
