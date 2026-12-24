import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createRedactingTransform, redactSecrets } from "./redact.js";

/**
 * Splits a command template string into argv tokens without invoking a shell.
 */
export function tokenizeCommandTemplate(template: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (const ch of template) {
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (escaping) {
    current += "\\";
  }
  if (quote) {
    throw new Error("Unterminated quote in agent command template.");
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Builds spawn(cmd, args, { shell: false }) arguments from a configured template
 * and a prompt file path. Never interpolates task titles or objectives.
 */
export function buildAgentArgv(
  template: string | readonly string[],
  promptFilePath: string,
): { command: string; args: string[]; useStdin: boolean } {
  const rawTokens =
    typeof template === "string" ? tokenizeCommandTemplate(template) : [...template];
  if (rawTokens.length === 0) {
    throw new Error("Agent command template cannot be empty.");
  }

  let replaced = false;
  const resolved = rawTokens.map((token) => {
    if (token.includes("{prompt_file}")) {
      replaced = true;
      return token.replaceAll("{prompt_file}", promptFilePath);
    }
    return token;
  });

  const command = resolved[0];
  if (!command) {
    throw new Error("Agent command executable cannot be empty.");
  }

  return {
    command,
    args: resolved.slice(1),
    useStdin: !replaced,
  };
}

const MANDATORY_DENY_ENV_PATTERNS: readonly RegExp[] = [
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^CF_ACCESS_/i,
  /^ROOMAGENT_/i,
];

/**
 * Environment variables required for a child CLI to start without exposing the
 * bridge host's credentials or unrelated configuration. Keep this list narrow:
 * agent-specific credentials must be supplied through the agent's own login or
 * another explicit, non-environment mechanism.
 */
const CHILD_ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "LANG",
  "LANGUAGE",
  "LC_*",
  "TMPDIR",
  "TMP",
  "TEMP",
];

function matchesEnvPattern(key: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) {
    return false;
  }
  if (trimmed.endsWith("*")) {
    const prefix = trimmed.slice(0, -1).toUpperCase();
    return key.toUpperCase().startsWith(prefix);
  }
  return key.toUpperCase() === trimmed.toUpperCase();
}

export interface BuildAgentEnvOptions {
  denylist?: readonly string[];
  allowlist?: readonly string[];
}

/**
 * Builds a sanitized environment for the child agent process:
 * - Always strips GITHUB_TOKEN, GH_TOKEN, CF_ACCESS_*, and ROOMAGENT_*
 * - Keeps only the fixed child startup allowlist, then applies any narrower
 *   caller allowlist and denylist (exact names or prefix* globs)
 */
export function buildAgentEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  options: BuildAgentEnvOptions = {},
): NodeJS.ProcessEnv {
  const denylist = options.denylist ?? [];
  const allowlist = options.allowlist ?? [];
  const hasAllowlist = options.allowlist !== undefined;
  const result: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) {
      continue;
    }
    if (MANDATORY_DENY_ENV_PATTERNS.some((re) => re.test(key))) {
      continue;
    }
    if (!isChildEnvVariableAllowed(key)) {
      continue;
    }
    if (denylist.some((pattern) => matchesEnvPattern(key, pattern))) {
      continue;
    }
    if (hasAllowlist && !allowlist.some((pattern) => matchesEnvPattern(key, pattern))) {
      continue;
    }
    result[key] = value;
  }

  return result;
}

function isChildEnvVariableAllowed(key: string): boolean {
  return CHILD_ENV_ALLOWLIST.some((pattern) => matchesEnvPattern(key, pattern));
}

export interface RunAgentOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
  logFilePath: string;
  stdinContent?: string;
  /** Optionally retain a bounded prefix of redacted stdout separately from the local log. */
  stdoutLimit?: number;
  extraSecrets?: readonly string[];
  renewIntervalMs?: number;
  onRenewLease?: () => Promise<void>;
  abortSignal?: AbortSignal;
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  envDenylist?: readonly string[];
  envAllowlist?: readonly string[];
}

export interface RunAgentResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  logFilePath: string;
  stdout?: string;
  hasStderr?: boolean;
}

export async function runAgentProcess(options: RunAgentOptions): Promise<RunAgentResult> {
  mkdirSync(dirname(options.logFilePath), { recursive: true });
  const logStream = createWriteStream(options.logFilePath, { flags: "a", mode: 0o600 });
  const secrets = options.extraSecrets ?? [];

  const writeHeader = (line: string) => {
    logStream.write(redactSecrets(line, secrets) + "\n");
  };
  writeHeader(`[bridge] starting agent: ${options.command} ${options.args.join(" ")}`);

  // Never pass the host environment through implicitly. The configured
  // allowlist remains accepted for compatibility, but can only select from the
  // fixed non-sensitive startup variables above.
  const requestedAllowlist = options.envAllowlist ?? [];
  const childAllowlist = CHILD_ENV_ALLOWLIST.filter(
    (key) =>
      requestedAllowlist.length === 0 || requestedAllowlist.some((p) => matchesEnvPattern(key, p)),
  );
  const childEnv = buildAgentEnv(options.env ?? process.env, {
    ...(options.envDenylist ? { denylist: options.envDenylist } : {}),
    allowlist: childAllowlist.filter(isChildEnvVariableAllowed),
  });

  const hasStdin = options.stdinContent !== undefined;
  const child = spawn(options.command, [...options.args], {
    cwd: options.cwd,
    shell: false,
    stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
    env: childEnv,
  });
  if (hasStdin && child.stdin) {
    child.stdin.end(options.stdinContent);
  }

  const stdoutRedactor = createRedactingTransform(secrets);
  const stderrRedactor = createRedactingTransform(secrets);
  const stdoutLimit = options.stdoutLimit ?? 0;
  let stdout = "";
  let hasStderr = false;
  if (stdoutLimit > 0) {
    // Keep the streams distinct for chat. Only the local log receives both streams.
    child.stdout?.setEncoding("utf8");
    stdoutRedactor.on("data", (chunk: Buffer) => {
      if (stdout.length < stdoutLimit) {
        stdout += chunk.toString("utf8").slice(0, stdoutLimit - stdout.length);
      }
    });
    stderrRedactor.on("data", (chunk: Buffer) => {
      if (!hasStderr && chunk.toString("utf8").trim()) hasStderr = true;
    });
  }
  child.stdout?.pipe(stdoutRedactor).pipe(logStream, { end: false });
  child.stderr?.pipe(stderrRedactor).pipe(logStream, { end: false });

  let timedOut = false;
  let aborted = false;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  const killGraceMs = options.killGraceMs ?? 5_000;

  const terminateChild = (reason: "timeout" | "abort") => {
    if (reason === "timeout") {
      timedOut = true;
    } else {
      aborted = true;
    }
    writeHeader(`[bridge] terminating agent (${reason})`);
    try {
      child.kill("SIGTERM");
    } catch {
      // Already exited.
    }
    if (!killTimer) {
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }, killGraceMs);
    }
  };

  const timeoutHandle = setTimeout(() => {
    terminateChild("timeout");
  }, options.timeoutMs);

  const onAbort = () => {
    terminateChild("abort");
  };
  if (options.abortSignal) {
    if (options.abortSignal.aborted) {
      terminateChild("abort");
    } else {
      options.abortSignal.addEventListener("abort", onAbort, { once: true });
    }
  }

  let renewHandle: ReturnType<typeof setInterval> | null = null;
  if (options.onRenewLease && options.renewIntervalMs && options.renewIntervalMs > 0) {
    renewHandle = setInterval(() => {
      void options.onRenewLease?.().catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        writeHeader(`[bridge] lease renew failed: ${msg}`);
      });
    }, options.renewIntervalMs);
  }

  return await new Promise<RunAgentResult>((resolvePromise, rejectPromise) => {
    const cleanup = () => {
      clearTimeout(timeoutHandle);
      if (killTimer) clearTimeout(killTimer);
      if (renewHandle) clearInterval(renewHandle);
      options.abortSignal?.removeEventListener("abort", onAbort);
    };

    child.on("error", (err) => {
      cleanup();
      writeHeader(`[bridge] spawn error: ${err.message}`);
      logStream.end(() => rejectPromise(err));
    });

    child.on("close", (exitCode, signal) => {
      cleanup();
      writeHeader(`[bridge] agent exited code=${String(exitCode)} signal=${String(signal)}`);
      logStream.end(() => {
        resolvePromise({
          exitCode,
          signal,
          timedOut,
          aborted,
          logFilePath: options.logFilePath,
          ...(stdoutLimit > 0 ? { stdout, hasStderr } : {}),
        });
      });
    });
  });
}
