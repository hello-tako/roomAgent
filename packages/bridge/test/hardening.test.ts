import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_AGENTS } from "../src/config.js";
import { buildAgentArgv, runAgentProcess } from "../src/runner.js";
import { buildSeatbeltProfile, wrapWithSandbox } from "../src/sandbox.js";
import { getChangedFiles, runGit } from "../src/worktree.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 3B Bridge Hardening", () => {
  it("delivers prompts via stdin for safe readonly DEFAULT_AGENTS and preserves {prompt_file} for custom templates", () => {
    const gemini = buildAgentArgv(DEFAULT_AGENTS.gemini!, "/tmp/prompt.md");
    expect(gemini.command).toBe("gemini");
    expect(gemini.args).toEqual(["--approval-mode", "plan", "-p", "-"]);
    expect(gemini.useStdin).toBe(true);

    const claude = buildAgentArgv(DEFAULT_AGENTS.claude!, "/tmp/prompt.md");
    expect(claude.command).toBe("claude");
    expect(claude.args).toEqual(["--print", "--permission-mode", "plan"]);
    expect(claude.useStdin).toBe(true);

    const codex = buildAgentArgv(DEFAULT_AGENTS.codex!, "/tmp/prompt.md");
    expect(codex.command).toBe("codex");
    expect(codex.args).toEqual(["exec", "--sandbox", "read-only", "-"]);
    expect(codex.useStdin).toBe(true);

    const custom = buildAgentArgv("node worker.js --file {prompt_file}", "/tmp/prompt.md");
    expect(custom.useStdin).toBe(false);
    expect(custom.args).toEqual(["worker.js", "--file", "/tmp/prompt.md"]);
  });

  it("pipes stdinContent cleanly into runAgentProcess", async () => {
    const dir = makeTempDir("bridge-stdin-");
    const logPath = join(dir, "agent.log");
    const res = await runAgentProcess({
      command: process.execPath,
      args: [
        "-e",
        "let data=''; process.stdin.on('data', c => data += c); process.stdin.on('end', () => console.log('GOT:' + data.trim()));",
      ],
      cwd: dir,
      timeoutMs: 5_000,
      logFilePath: logPath,
      stdinContent: "hello-from-stdin\n",
    });
    expect(res.exitCode).toBe(0);
    const log = readFileSync(logPath, "utf8");
    expect(log).toContain("GOT:hello-from-stdin");
  });

  it("wraps commands with sandbox-exec on darwin and bwrap on linux blocking secrets and .git/hooks", () => {
    const profile = buildSeatbeltProfile("/Users/alice");
    expect(profile).toContain("/Users/alice/.config/roomagent");
    expect(profile).toContain("/Users/alice/.ssh");
    expect(profile).toContain("/Users/alice/.aws");
    expect(profile).toContain(".git/hooks");

    const mac = wrapWithSandbox({
      command: "claude",
      args: ["--print"],
      cwd: "/tmp/wt",
      homeDir: "/Users/alice",
      platform: "darwin",
      hasBinary: (b) => b === "/usr/bin/sandbox-exec",
    });
    expect(mac.sandboxed).toBe(true);
    expect(mac.engine).toBe("sandbox-exec");
    expect(mac.command).toBe("/usr/bin/sandbox-exec");

    const linux = wrapWithSandbox({
      command: "claude",
      args: ["--print"],
      cwd: "/tmp/wt",
      homeDir: "/home/alice",
      platform: "linux",
      hasBinary: (b) => b === "/usr/bin/bwrap",
    });
    expect(linux.sandboxed).toBe(true);
    expect(linux.engine).toBe("bwrap");
    expect(linux.args).toContain("/home/alice/.config/roomagent");
  });

  it("handles Next.js bracket paths and rejects committed or uncommitted symlinks", async () => {
    const repo = makeTempDir("bridge-wt-");
    await runGit(["init"], repo);
    await runGit(["config", "user.email", "test@example.com"], repo);
    await runGit(["config", "user.name", "Test"], repo);

    writeFileSync(join(repo, "README.md"), "init\n");
    await runGit(["add", "."], repo);
    await runGit(["commit", "-m", "init"], repo);
    const baseSha = await runGit(["rev-parse", "HEAD"], repo);

    mkdirSync(join(repo, "apps/web/[id]"), { recursive: true });
    writeFileSync(join(repo, "apps/web/[id]/page.tsx"), "export default () => null;\n");
    await runGit(["add", "."], repo);
    await runGit(["commit", "-m", "add dynamic route"], repo);

    const changed = await getChangedFiles({ worktreePath: repo, baseSha });
    expect(changed.files).toEqual(["apps/web/[id]/page.tsx"]);

    // Uncommitted symlink must be rejected
    symlinkSync("/etc/passwd", join(repo, "apps/web/[id]/evil-link"));
    await expect(getChangedFiles({ worktreePath: repo, baseSha })).rejects.toThrow(
      /SYMLINK_NOT_ALLOWED/,
    );

    // Committed symlink (git mode 120000) must also be rejected
    await runGit(["add", "apps/web/[id]/evil-link"], repo);
    await runGit(["commit", "-m", "commit symlink"], repo);
    await expect(getChangedFiles({ worktreePath: repo, baseSha })).rejects.toThrow(
      /SYMLINK_NOT_ALLOWED/,
    );
  });
});
