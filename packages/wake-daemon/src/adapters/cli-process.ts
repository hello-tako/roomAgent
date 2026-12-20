import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import type { AgentRunnerInput } from "../dispatcher.js";
const exec = promisify(execFile);
export class CliProcessAdapter {
  constructor(
    private readonly options: {
      command: string;
      args?: string[];
      repoRoot: string;
      worktreeDir: string;
      timeoutMs?: number;
    },
  ) {}
  async run({ batch, prompt, client }: AgentRunnerInput) {
    const o = this.options;
    const task = String(batch.events.find((e) => e.data.task_id)?.data.task_id ?? batch.room_id);
    if (![task, batch.employee_id].every((x) => /^[\w-]+$/.test(x)))
      throw new Error("INVALID_BRANCH");
    const branch = "agent/" + batch.employee_id + "/" + task;
    const cwd = resolve(o.worktreeDir, batch.employee_id, task);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LANG: process.env.LANG,
    };
    const git = async (dir: string, ...args: string[]) =>
      (await exec("git", ["-C", dir, ...args], { env })).stdout.trim();
    if (!existsSync(cwd)) {
      await mkdir(dirname(cwd), { recursive: true });
      const reuse = await git(o.repoRoot, "branch", "--list", branch);
      await git(
        o.repoRoot,
        "worktree",
        "add",
        ...(reuse ? [cwd, branch] : ["-b", branch, cwd, "HEAD"]),
      );
    }
    if (
      (await git(cwd, "branch", "--show-current")) !== branch ||
      (await git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")) !==
        (await git(o.repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"))
    )
      throw new Error("WRONG_WORKTREE");
    const dir = await mkdtemp(resolve(tmpdir(), "kumiro-wake-"));
    try {
      const headers = client.headers();
      const args = [...(o.args ?? [])];
      if (o.command === "codex") {
        env.KUMIRO_WAKE_TOKEN = headers.authorization.slice(7);
        args.push(
          "-c",
          "mcp_servers.kumiro.url=" + JSON.stringify(client.endpoint),
          "-c",
          'mcp_servers.kumiro.bearer_token_env_var="KUMIRO_WAKE_TOKEN"',
          "-c",
          'mcp_servers.kumiro.http_headers={"x-employee-id"=' +
            JSON.stringify(batch.employee_id) +
            "}",
          "-",
        );
      } else {
        const gemini = o.command === "gemini";
        const path = resolve(dir, gemini ? ".gemini/settings.json" : "mcp.json");
        await mkdir(dirname(path), { recursive: true });
        await writeFile(
          path,
          JSON.stringify({
            mcpServers: {
              kumiro: gemini
                ? { httpUrl: client.endpoint, headers }
                : { type: "http", url: client.endpoint, headers },
            },
          }),
          { mode: 0o600 },
        );
        if (gemini) {
          env.GEMINI_CLI_HOME = dir;
          args.push("-p", "Follow the instructions on stdin.");
        } else args.push("--strict-mcp-config", "--mcp-config", path, "-p");
      }
      const child = spawn(o.command, args, {
        cwd,
        env,
        detached: true,
        stdio: ["pipe", "ignore", "ignore"],
      });
      let cancelled = false,
        kill: ReturnType<typeof setTimeout> | undefined;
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
      const timer = setTimeout(terminate, Math.min(o.timeoutMs ?? 300000, 14400000));
      const renew = setInterval(() => {
        void client.renew(batch.room_id).catch(terminate);
      }, 60000);
      try {
        await new Promise<void>((ok, fail) => {
          child.once("error", fail);
          child.once("close", (code) =>
            code === 0 && !cancelled ? ok() : fail(new Error("CLI_FAILED")),
          );
          child.stdin.on("error", terminate);
          child.stdin.end(prompt);
        });
      } finally {
        clearInterval(renew);
        clearTimeout(timer);
        clearTimeout(kill);
      }
      return {};
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
