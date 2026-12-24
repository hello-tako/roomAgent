import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile, mkdtemp, rm } from "node:fs/promises";
import { existsSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, join, parse } from "node:path";
import type { AgentRunnerInput } from "../dispatcher.js";
import { CliGlassBoxStreamer, type GlassBoxCliFormat } from "../glassbox.js";

const exec = promisify(execFile);
const gitLocks = new Map<string, Promise<void>>();

async function serializeGit<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = gitLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  gitLocks.set(key, current);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (gitLocks.get(key) === current) gitLocks.delete(key);
  }
}

function assertNoAncestorSymlink(path: string): void {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  let current = root;
  for (const part of absolute.slice(root.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current, part);
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) throw new Error("UNSAFE_WORKSPACE_PATH");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
      throw err;
    }
  }
}

export type CliWorkspaceMode = "git_worktree" | "workspace_dir" | "mcp_only";

export interface CliProcessAdapterOptions {
  command: string;
  executable?: string;
  args?: string[];
  workspaceMode?: CliWorkspaceMode;
  repoRoot?: string;
  worktreeDir?: string;
  workspaceDir?: string;
  streamGlassBox?: boolean;
  glassBoxFormat?: GlassBoxCliFormat;
  timeoutMs?: number;
}

function inferWorkspaceMode(o: CliProcessAdapterOptions): CliWorkspaceMode {
  if (o.workspaceMode) return o.workspaceMode;
  if (o.repoRoot || o.worktreeDir) return "git_worktree";
  if (o.workspaceDir) return "workspace_dir";
  return "mcp_only";
}

function inferGlassBoxFormat(command: string, explicit?: GlassBoxCliFormat): GlassBoxCliFormat {
  if (explicit && explicit !== "auto") return explicit;
  if (command === "claude") return "claude";
  if (command === "codex") return "codex";
  if (command === "gemini") return "gemini";
  if (command === "openclaw" || command === "hermes") return "acp";
  return "auto";
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.some((a) => a === flag || a.startsWith(`${flag}=`));
}

export class CliProcessAdapter {
  constructor(private readonly options: CliProcessAdapterOptions) {}

  async run({ batch, prompt, client }: AgentRunnerInput): Promise<{ tool_calls_count?: number }> {
    const o = this.options;
    const rawTaskId = batch.events.find((e) => e.data.task_id)?.data.task_id;
    const taskId = typeof rawTaskId === "string" && rawTaskId.trim() ? rawTaskId.trim() : undefined;
    const task = taskId ?? batch.room_id;
    const mode = inferWorkspaceMode(o);

    const dir = await mkdtemp(resolve(tmpdir(), "kumiro-wake-"));
    const childHome = resolve(dir, "home");
    await mkdir(childHome, { recursive: true, mode: 0o700 });
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
      ...(process.env.LC_ALL ? { LC_ALL: process.env.LC_ALL } : {}),
      ...(process.env.TERM ? { TERM: process.env.TERM } : {}),
      HOME: childHome,
      XDG_CONFIG_HOME: resolve(childHome, ".config"),
      XDG_DATA_HOME: resolve(childHome, ".local", "share"),
      XDG_CACHE_HOME: resolve(childHome, ".cache"),
      GIT_CONFIG_NOSYSTEM: "1",
    };
    await mkdir(env.XDG_CONFIG_HOME!, { recursive: true, mode: 0o700 });
    await mkdir(env.XDG_DATA_HOME!, { recursive: true, mode: 0o700 });
    await mkdir(env.XDG_CACHE_HOME!, { recursive: true, mode: 0o700 });
    try {
      let cwd: string;
      if (mode === "git_worktree") {
        if (!o.repoRoot || !o.worktreeDir) {
          throw new Error("WORKTREE_CONFIG_REQUIRED");
        }
        if (![task, batch.employee_id].every((x) => /^[\w-]+$/.test(x))) {
          throw new Error("INVALID_BRANCH");
        }
        const branch = `agent/${batch.employee_id}/${task}`;
        cwd = resolve(o.worktreeDir, batch.employee_id, task);
        const git = async (workDir: string, ...gitArgs: string[]) =>
          (await exec("git", ["-C", workDir, ...gitArgs], { env })).stdout.trim();
        assertNoAncestorSymlink(o.repoRoot);
        assertNoAncestorSymlink(o.worktreeDir);
        await serializeGit(
          `${resolve(o.repoRoot)}\0${resolve(o.worktreeDir)}\0${cwd}`,
          async () => {
            if (!existsSync(cwd)) {
              await mkdir(dirname(cwd), { recursive: true });
              const reuse = await git(o.repoRoot!, "branch", "--list", branch);
              await git(
                o.repoRoot!,
                "worktree",
                "add",
                ...(reuse ? [cwd, branch] : ["-b", branch, cwd, "HEAD"]),
              );
            }
          },
        );
        if (
          (await git(cwd, "branch", "--show-current")) !== branch ||
          (await git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")) !==
            (await git(o.repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"))
        ) {
          throw new Error("WRONG_WORKTREE");
        }
      } else if (mode === "workspace_dir") {
        if (!o.workspaceDir) {
          throw new Error("WORKSPACE_DIR_REQUIRED");
        }
        const base = resolve(o.workspaceDir);
        assertNoAncestorSymlink(base);
        cwd = resolve(base, batch.employee_id, task);
        assertNoAncestorSymlink(cwd);
        await mkdir(cwd, { recursive: true, mode: 0o700 });
      } else {
        cwd = resolve(dir, "workspace");
        await mkdir(cwd, { recursive: true, mode: 0o700 });
      }

      const bin = o.command === "custom" ? (o.executable ?? "") : (o.executable ?? o.command);
      if (!bin || /[\r\n\0]/.test(bin)) {
        throw new Error("INVALID_CLI_EXECUTABLE");
      }

      const headers = client.headers();
      const bearerToken = headers.authorization.startsWith("Bearer ")
        ? headers.authorization.slice(7)
        : headers.authorization;
      const args = [...(o.args ?? [])];
      const streamEnabled = o.streamGlassBox !== false;

      if (o.command === "codex") {
        env.KUMIRO_WAKE_TOKEN = bearerToken;
        if (streamEnabled && !hasFlag(args, "--json")) {
          if (args.length === 0) {
            args.push("exec", "--json");
          } else if (args[0] === "exec") {
            args.push("--json");
          }
        }
        args.push(
          "-c",
          `mcp_servers.kumiro.url=${JSON.stringify(client.endpoint)}`,
          "-c",
          'mcp_servers.kumiro.bearer_token_env_var="KUMIRO_WAKE_TOKEN"',
          "-c",
          `mcp_servers.kumiro.http_headers={"x-employee-id"=${JSON.stringify(batch.employee_id)}}`,
          "-",
        );
      } else if (o.command === "gemini") {
        const path = resolve(dir, ".gemini/settings.json");
        await mkdir(dirname(path), { recursive: true });
        await writeFile(
          path,
          JSON.stringify({
            mcpServers: {
              kumiro: { httpUrl: client.endpoint, headers },
            },
          }),
          { mode: 0o600 },
        );
        env.GEMINI_CLI_HOME = dir;
        if (streamEnabled && !hasFlag(args, "--output-format")) {
          args.push("--output-format", "stream-json");
        }
        args.push("-p", "Follow the instructions on stdin.");
      } else if (o.command === "claude") {
        const path = resolve(dir, "mcp.json");
        await writeFile(
          path,
          JSON.stringify({
            mcpServers: {
              kumiro: { type: "http", url: client.endpoint, headers },
            },
          }),
          { mode: 0o600 },
        );
        args.push("--strict-mcp-config", "--mcp-config", path);
        if (streamEnabled && !hasFlag(args, "--output-format")) {
          args.push("--output-format", "stream-json", "--verbose");
        }
        args.push("-p");
      } else if (o.command === "cursor") {
        const path = resolve(dir, "mcp.json");
        await writeFile(
          path,
          JSON.stringify({
            mcpServers: {
              kumiro: { type: "http", url: client.endpoint, headers },
            },
          }),
          { mode: 0o600 },
        );
        env.KUMIRO_MCP_CONFIG = path;
        env.KUMIRO_MCP_URL = client.endpoint;
        env.KUMIRO_WAKE_TOKEN = bearerToken;
        env.KUMIRO_EMPLOYEE_ID = batch.employee_id;
        env.KUMIRO_ROOM_ID = batch.room_id;
        if (!hasFlag(args, "--mcp-config")) {
          args.push("--mcp-config", path);
        }
        if (!hasFlag(args, "-p") && !hasFlag(args, "--print")) {
          args.push("-p");
        }
      } else if (o.command === "openclaw" || o.command === "hermes" || o.command === "custom") {
        const path = resolve(dir, "mcp.json");
        await writeFile(
          path,
          JSON.stringify({
            mcpServers: {
              kumiro: { type: "http", url: client.endpoint, headers },
            },
          }),
          { mode: 0o600 },
        );
        env.KUMIRO_MCP_CONFIG = path;
        env.KUMIRO_MCP_URL = client.endpoint;
        env.KUMIRO_WAKE_TOKEN = bearerToken;
        env.KUMIRO_EMPLOYEE_ID = batch.employee_id;
        env.KUMIRO_ROOM_ID = batch.room_id;
      } else {
        // Direct executable fallback (e.g. test harnesses invoking process.execPath)
        const path = resolve(dir, "mcp.json");
        await writeFile(
          path,
          JSON.stringify({
            mcpServers: {
              kumiro: { type: "http", url: client.endpoint, headers },
            },
          }),
          { mode: 0o600 },
        );
        env.KUMIRO_MCP_CONFIG = path;
        args.push("--strict-mcp-config", "--mcp-config", path, "-p");
      }

      const streamer = new CliGlassBoxStreamer({
        client,
        roomId: batch.room_id,
        taskId,
        format: inferGlassBoxFormat(o.command, o.glassBoxFormat),
        extraSecrets: bearerToken ? [bearerToken] : [],
        enabled: streamEnabled,
      });

      const child = spawn(bin, args, {
        cwd,
        env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      streamer.attach(child.stdout, child.stderr);

      let cancelled = false;
      let kill: ReturnType<typeof setTimeout> | undefined;
      function terminate() {
        if (!child.pid || cancelled || child.exitCode !== null) return;
        cancelled = true;
        const stop = (signal: NodeJS.Signals) => {
          try {
            process.kill(-child.pid!, signal);
          } catch {
            /* already exited */
          }
        };
        stop("SIGTERM");
        kill = setTimeout(() => stop("SIGKILL"), 5000);
      }
      const timer = setTimeout(terminate, Math.min(o.timeoutMs ?? 300_000, 14_400_000));
      const renew = setInterval(() => {
        void client.renew(batch.room_id).catch(terminate);
      }, 60_000);

      let runError: Error | undefined;
      try {
        await new Promise<void>((ok, fail) => {
          child.once("error", fail);
          child.once("close", (code) => {
            if (code === 0 && !cancelled) {
              ok();
            } else {
              fail(
                new Error(
                  cancelled
                    ? "CLI_FAILED: timeout or cancelled"
                    : `CLI_FAILED (exit ${String(code ?? "unknown")})`,
                ),
              );
            }
          });
          child.stdin.on("error", terminate);
          child.stdin.end(prompt);
        });
      } catch (err) {
        runError = err instanceof Error ? err : new Error(String(err));
      } finally {
        clearInterval(renew);
        clearTimeout(timer);
        clearTimeout(kill);
        await streamer.flush(runError ? runError.message : undefined);
      }

      if (runError) {
        const tail = streamer.redactedStderrTail;
        throw new Error(tail ? `${runError.message}: ${tail}` : runError.message);
      }
      return { tool_calls_count: streamer.emittedCount };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
