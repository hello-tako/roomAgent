import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fileStore, openTokenStore, type Exec } from "../src/token-store.ts";

const mem = (fail = false) => {
  const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
  let val: string | null = null;
  const exec: Exec = async (cmd, args, stdin) => {
    calls.push({ cmd, args, stdin });
    if (args[0] === "--version") return { code: 0, stdout: "x" };
    if (args[0] === "store") {
      if (fail) return { code: 1, stdout: "" };
      val = stdin ?? null;
      return { code: 0, stdout: "" };
    }
    if (args[0] === "lookup") return val ? { code: 0, stdout: val } : { code: 1, stdout: "" };
    val = null;
    return { code: 0, stdout: "" };
  };
  return { exec, calls };
};

describe("V14 E3 token store", () => {
  it("flag off => file store with 0600", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-"));
    const p = join(dir, "sub", "t.json");
    const s = await openTokenStore({ account: "a", filePath: p, env: {}, platform: "linux" });
    expect(s.kind).toBe("file");
    await s.set("secret");
    expect(await s.get()).toBe("secret");
    expect((await stat(p)).mode & 0o777).toBe(0o600);
  });
  it("flag on linux => keychain, secret via stdin not argv", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-"));
    const m = mem();
    const s = await openTokenStore({
      account: "a",
      filePath: join(dir, "t"),
      env: { KUMIRO_V14_KEYCHAIN: "1" },
      platform: "linux",
      exec: m.exec,
    });
    expect(s.kind).toBe("keychain");
    await s.set("tok123");
    expect(await s.get()).toBe("tok123");
    expect(m.calls.some((c) => c.args.join(" ").includes("tok123"))).toBe(false);
    await s.clear();
    expect(await s.get()).toBeNull();
  });
  it("keychain store failure falls back to file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-"));
    const f = join(dir, "t");
    const s = await openTokenStore({
      account: "a",
      filePath: f,
      env: { KUMIRO_V14_KEYCHAIN: "1" },
      platform: "linux",
      exec: mem(true).exec,
    });
    await s.set("x");
    expect(await fileStore(f).get()).toBe("x");
    expect(await s.get()).toBe("x");
  });
  it("non-linux or missing tool => file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-"));
    const a = await openTokenStore({
      account: "a",
      filePath: join(dir, "t"),
      env: { KUMIRO_V14_KEYCHAIN: "1" },
      platform: "darwin",
    });
    expect(a.kind).toBe("file");
    const none: Exec = async () => ({ code: 127, stdout: "" });
    const b = await openTokenStore({
      account: "a",
      filePath: join(dir, "t"),
      env: { KUMIRO_V14_KEYCHAIN: "1" },
      platform: "linux",
      exec: none,
    });
    expect(b.kind).toBe("file");
  });
});
