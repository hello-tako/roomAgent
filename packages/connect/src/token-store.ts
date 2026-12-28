import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * V14 E3: token storage with OS keychain preferred and owner-only file fallback.
 * Keychain use is gated by KUMIRO_V14_KEYCHAIN=1 (default off => file only).
 * Secrets are passed to the keychain tool through stdin, never argv.
 * Only Linux libsecret (`secret-tool`) is wired; other platforms use the file.
 */
export const KUMIRO_KEYCHAIN_FLAG = "KUMIRO_V14_KEYCHAIN";
const SERVICE = "kumiro-cli";

export type Exec = (
  cmd: string,
  args: string[],
  stdin?: string,
) => Promise<{ code: number; stdout: string }>;

export const defaultExec: Exec = (cmd, args, stdin) =>
  new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: 5000 }, (err, stdout) => {
      const code = err
        ? typeof (err as { code?: unknown }).code === "number"
          ? (err as { code: number }).code
          : 127
        : 0;
      resolve({ code, stdout: String(stdout ?? "") });
    });
    if (stdin !== undefined) child.stdin?.end(stdin);
    else child.stdin?.end();
  });

export interface TokenStore {
  kind: "keychain" | "file";
  get(): Promise<string | null>;
  set(value: string): Promise<void>;
  clear(): Promise<void>;
}

export function fileStore(path: string): TokenStore {
  return {
    kind: "file",
    async get() {
      try {
        return await readFile(path, "utf8");
      } catch {
        return null;
      }
    },
    async set(value) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, value, { mode: 0o600 });
      await chmod(path, 0o600);
    },
    async clear() {
      await rm(path, { force: true });
    },
  };
}

export function secretToolStore(account: string, exec: Exec = defaultExec): TokenStore {
  const attrs = ["service", SERVICE, "account", account];
  return {
    kind: "keychain",
    async get() {
      const r = await exec("secret-tool", ["lookup", ...attrs]);
      return r.code === 0 && r.stdout ? r.stdout : null;
    },
    async set(value) {
      const r = await exec("secret-tool", ["store", "--label=Kumiro CLI", ...attrs], value);
      if (r.code !== 0) throw new Error("keychain_store_failed");
    },
    async clear() {
      await exec("secret-tool", ["clear", ...attrs]);
    },
  };
}

export interface OpenStoreOptions {
  account: string;
  filePath: string;
  env?: Record<string, string | undefined>;
  platform?: string;
  exec?: Exec;
}

/** Picks keychain when flag on, platform supported and tool works; else file. */
export async function openTokenStore(opts: OpenStoreOptions): Promise<TokenStore> {
  const env = opts.env ?? process.env;
  const file = fileStore(opts.filePath);
  if (env[KUMIRO_KEYCHAIN_FLAG] !== "1") return file;
  if ((opts.platform ?? process.platform) !== "linux") return file;
  const exec = opts.exec ?? defaultExec;
  const probe = await exec("secret-tool", ["--version"]);
  if (probe.code !== 0) return file;
  const kc = secretToolStore(opts.account, exec);
  return {
    kind: "keychain",
    get: async () => (await kc.get()) ?? file.get(),
    async set(v) {
      try {
        await kc.set(v);
        await file.clear();
      } catch {
        await file.set(v);
      }
    },
    async clear() {
      await kc.clear();
      await file.clear();
    },
  };
}
