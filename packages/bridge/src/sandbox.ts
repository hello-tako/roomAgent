import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export interface SandboxWrapOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  enabled?: boolean;
  hasBinary?: (name: string) => boolean;
}

export interface SandboxWrapResult {
  command: string;
  args: string[];
  sandboxed: boolean;
  engine: "sandbox-exec" | "bwrap" | "none";
}

function defaultHasBinary(binPath: string): boolean {
  return existsSync(binPath);
}

function escapeSeatbeltString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function buildSeatbeltProfile(homeDir: string): string {
  const roomagentCfg = escapeSeatbeltString(resolve(homeDir, ".config", "roomagent"));
  const sshDir = escapeSeatbeltString(resolve(homeDir, ".ssh"));
  const awsDir = escapeSeatbeltString(resolve(homeDir, ".aws"));
  return [
    "(version 1)",
    "(allow default)",
    `(deny file-read* file-write* (subpath "${roomagentCfg}"))`,
    `(deny file-read* file-write* (subpath "${sshDir}"))`,
    `(deny file-read* file-write* (subpath "${awsDir}"))`,
    `(deny file-write* (regex #"/\\.git/hooks(/|$)"))`,
  ].join("\n");
}

export function wrapWithSandbox(options: SandboxWrapOptions): SandboxWrapResult {
  if (options.enabled === false) {
    return {
      command: options.command,
      args: [...options.args],
      sandboxed: false,
      engine: "none",
    };
  }

  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  const hasBinary = options.hasBinary ?? defaultHasBinary;

  if (platform === "darwin" && hasBinary("/usr/bin/sandbox-exec")) {
    const profile = buildSeatbeltProfile(home);
    return {
      command: "/usr/bin/sandbox-exec",
      args: ["-p", profile, options.command, ...options.args],
      sandboxed: true,
      engine: "sandbox-exec",
    };
  }

  if (platform === "linux" && hasBinary("/usr/bin/bwrap")) {
    const roomagentCfg = resolve(home, ".config", "roomagent");
    const sshDir = resolve(home, ".ssh");
    const awsDir = resolve(home, ".aws");
    const bwrapArgs: string[] = [
      "--ro-bind",
      "/",
      "/",
      "--bind",
      options.cwd,
      options.cwd,
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/tmp",
      "--tmpfs",
      roomagentCfg,
      "--tmpfs",
      sshDir,
      "--tmpfs",
      awsDir,
      "--",
      options.command,
      ...options.args,
    ];
    return {
      command: "/usr/bin/bwrap",
      args: bwrapArgs,
      sandboxed: true,
      engine: "bwrap",
    };
  }

  return {
    command: options.command,
    args: [...options.args],
    sandboxed: false,
    engine: "none",
  };
}
