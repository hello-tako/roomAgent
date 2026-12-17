import { isId, redactSecrets } from "@ai-company/domain";
import type { Context } from "hono";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity, type ApiApp } from "./room-access";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { isDeployedWorktreeEnv, registerV9CloudWorktreeRoutes } from "./v9-cloud-worktrees";
import { evaluateCloudWorktreeEntitlement } from "./v9-starter-agent";
import { w2RoomAccess } from "./w2-room-access";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

const MAX_COMMAND_LENGTH = 512;
const MAX_STDOUT_EXCERPT_CHARS = 2000;
const SHELL_METACHAR_RE = /[$;|&`<>\\*?[\]\r\n\0]/;
const SAFE_TEST_FLAGS = new Set(["--run", "--no-coverage", "--verbose", "-v", "-q"]);
const SAFE_REL_ARG_RE = /^[A-Za-z0-9_./:@-]+$/;
const ENV_ASSIGN_SECRET_RE =
  /\b([A-Z0-9_]*(?:SECRET|TOKEN|KEY|PASSWORD|AUTH)[A-Z0-9_]*)\s*=\s*([^\s]+)/gi;
const BANNED_TOKENS = new Set([
  "env",
  "printenv",
  "curl",
  "wget",
  "nc",
  "ncat",
  "ssh",
  "scp",
  "bash",
  "sh",
  "zsh",
  "eval",
  "exec",
  "rm",
  "chmod",
  "chown",
  "sudo",
]);

export class SandboxRuntimeUnconfiguredError extends Error {
  readonly code = "SANDBOX_RUNTIME_UNCONFIGURED" as const;
  readonly status = 503 as const;

  constructor(message: string) {
    super(message);
    this.name = "SandboxRuntimeUnconfiguredError";
  }
}

export interface CfSandboxBinding {
  exec(
    command: string,
    options?: { timeoutMs?: number; cwd?: string },
  ): Promise<{
    exitCode?: number;
    exit_code?: number;
    stdout?: string;
    stderr?: string;
    durationMs?: number;
  }>;
}

export interface SandboxExecInput {
  orgId: string;
  roomId: string;
  taskId?: string | null;
  employeeId: string;
  command: string;
  timeoutMs?: number;
}

export interface SandboxExecResult {
  adapter: "mock" | "cloudflare_sandbox";
  status: "completed" | "failed" | "denied";
  exit_code: number;
  stdout_excerpt: string;
  duration_ms: number;
}

export interface SandboxExecutionAdapter {
  readonly adapterName: "mock" | "cloudflare_sandbox";
  exec(input: SandboxExecInput): Promise<SandboxExecResult>;
}

interface SandboxRunRow {
  id: string;
  org_id: string;
  room_id: string;
  task_id: string | null;
  employee_id: string;
  adapter: "mock" | "cloudflare_sandbox";
  command: string;
  status: "completed" | "failed" | "denied";
  exit_code: number;
  stdout_excerpt: string;
  duration_ms: number;
  created_at: string;
}

function makeSandboxRunId(): string {
  return `sbx_${crypto.randomUUID().replaceAll("-", "")}`;
}

function jsonErr(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 503,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
) {
  return c.json(
    {
      error: { code, message, request_id: c.get("requestId") },
      ...(extra ?? {}),
    },
    status,
  );
}

function hasUnsafeTestArg(args: string[]): boolean {
  for (const raw of args) {
    const clean = raw.replace(/^['"]|['"]$/g, "");
    if (!clean) return true;
    if (clean.startsWith("/") || clean.includes("..") || clean.includes("=")) return true;
    if (clean.startsWith("-")) {
      if (!SAFE_TEST_FLAGS.has(clean)) return true;
    } else if (!SAFE_REL_ARG_RE.test(clean)) {
      return true;
    }
  }
  return false;
}

/** Redacts secret tokens and env-style secrets from sandbox command output. */
export function sanitizeSandboxExcerpt(raw: string, maxChars = MAX_STDOUT_EXCERPT_CHARS): string {
  const redacted = redactSecrets(raw).replace(ENV_ASSIGN_SECRET_RE, "$1=[REDACTED]");
  return redacted.slice(0, maxChars);
}

/**
 * Validates a command against a strict safe read/test allowlist and blocks
 * shell metacharacters, path traversal, and dangerous binaries.
 */
export function validateSandboxCommand(
  command: string,
): { allowed: true; normalized: string; tokens: string[] } | { allowed: false; reason: string } {
  if (typeof command !== "string") {
    return { allowed: false, reason: "Command must be a string." };
  }
  const normalized = command.trim();
  if (!normalized || normalized.length > MAX_COMMAND_LENGTH) {
    return { allowed: false, reason: "Command length is out of bounds." };
  }
  if (SHELL_METACHAR_RE.test(normalized)) {
    return { allowed: false, reason: "Shell metacharacters are forbidden." };
  }

  const tokens = normalized.split(/\s+/);
  for (const tok of tokens) {
    const cleanTok = tok.replace(/^['"]|['"]$/g, "").toLowerCase();
    if (BANNED_TOKENS.has(cleanTok) || tok.includes("..")) {
      return { allowed: false, reason: `Forbidden command token: ${tok}` };
    }
  }

  const head = tokens[0]!;
  if (head === "pwd" && tokens.length === 1) {
    return { allowed: true, normalized, tokens };
  }
  if (head === "echo") {
    if (hasUnsafeTestArg(tokens.slice(1))) {
      return { allowed: false, reason: "Unsafe arguments or paths are not allowed for echo." };
    }
    return { allowed: true, normalized, tokens };
  }
  if (head === "ls") {
    if (hasUnsafeTestArg(tokens.slice(1))) {
      return { allowed: false, reason: "Unsafe arguments or paths are not allowed for ls." };
    }
    return { allowed: true, normalized, tokens };
  }
  if (head === "pytest") {
    if (hasUnsafeTestArg(tokens.slice(1))) {
      return { allowed: false, reason: "Unsafe arguments or flags are not allowed for pytest." };
    }
    return { allowed: true, normalized, tokens };
  }
  if (head === "node" && tokens[1] === "--test") {
    if (hasUnsafeTestArg(tokens.slice(2))) {
      return { allowed: false, reason: "Unsafe flags or paths are not allowed for node --test." };
    }
    return { allowed: true, normalized, tokens };
  }
  if (head === "npm" && tokens[1] === "test") {
    if (hasUnsafeTestArg(tokens.slice(2))) {
      return { allowed: false, reason: "Unsafe flags or paths are not allowed for npm test." };
    }
    return { allowed: true, normalized, tokens };
  }
  if (
    head === "pnpm" &&
    (tokens[1] === "test" ||
      (tokens[1] === "--filter" && tokens.length >= 4 && tokens[3] === "test"))
  ) {
    const checkArgs = tokens[1] === "--filter" ? [tokens[2]!, ...tokens.slice(4)] : tokens.slice(2);
    if (hasUnsafeTestArg(checkArgs)) {
      return { allowed: false, reason: "Unsafe flags or paths are not allowed for pnpm test." };
    }
    return { allowed: true, normalized, tokens };
  }

  return { allowed: false, reason: "Command is not in the sandbox allowlist." };
}

function runMockCommand(
  tokens: string[],
  normalized: string,
): { exitCode: number; stdout: string } {
  const head = tokens[0]!;
  if (head === "pwd") {
    return { exitCode: 0, stdout: "/workspace" };
  }
  if (head === "ls") {
    return { exitCode: 0, stdout: "package.json\nsrc\ntest" };
  }
  if (head === "echo") {
    return { exitCode: 0, stdout: tokens.slice(1).join(" ") };
  }
  return { exitCode: 0, stdout: `[mock-sandbox] passed: ${normalized}` };
}

/** Creates a Cloudflare Sandbox adapter when CF_SANDBOX binding is present, else a strict mock runner. */
export function createSandboxAdapter(env: Env): SandboxExecutionAdapter {
  const binding = (env as Env & { CF_SANDBOX?: CfSandboxBinding }).CF_SANDBOX;
  if (binding && typeof binding.exec === "function") {
    return {
      adapterName: "cloudflare_sandbox",
      async exec(input: SandboxExecInput): Promise<SandboxExecResult> {
        const check = validateSandboxCommand(input.command);
        if (!check.allowed) {
          return {
            adapter: "cloudflare_sandbox",
            status: "denied",
            exit_code: 126,
            stdout_excerpt: sanitizeSandboxExcerpt(`DENIED: ${check.reason}`),
            duration_ms: 0,
          };
        }

        const startedAt = Date.now();
        try {
          const res = await binding.exec(check.normalized, {
            timeoutMs: input.timeoutMs ?? 15_000,
          });
          const exitCode = res.exitCode ?? res.exit_code ?? 0;
          const durationMs = Math.max(0, Math.floor(res.durationMs ?? Date.now() - startedAt));
          const combined = [res.stdout ?? "", res.stderr ?? ""].filter(Boolean).join("\n");
          return {
            adapter: "cloudflare_sandbox",
            status: exitCode === 0 ? "completed" : "failed",
            exit_code: exitCode,
            stdout_excerpt: sanitizeSandboxExcerpt(combined),
            duration_ms: durationMs,
          };
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return {
            adapter: "cloudflare_sandbox",
            status: "failed",
            exit_code: 1,
            stdout_excerpt: sanitizeSandboxExcerpt(msg),
            duration_ms: Math.max(0, Date.now() - startedAt),
          };
        }
      },
    };
  }

  if (isDeployedWorktreeEnv(env)) {
    throw new SandboxRuntimeUnconfiguredError(
      "Sandbox execution runtime requires CF_SANDBOX in deployed environments.",
    );
  }

  return {
    adapterName: "mock",
    async exec(input: SandboxExecInput): Promise<SandboxExecResult> {
      const check = validateSandboxCommand(input.command);
      if (!check.allowed) {
        return {
          adapter: "mock",
          status: "denied",
          exit_code: 126,
          stdout_excerpt: sanitizeSandboxExcerpt(`DENIED: ${check.reason}`),
          duration_ms: 0,
        };
      }
      const res = runMockCommand(check.tokens, check.normalized);
      return {
        adapter: "mock",
        status: res.exitCode === 0 ? "completed" : "failed",
        exit_code: res.exitCode,
        stdout_excerpt: sanitizeSandboxExcerpt(res.stdout),
        duration_ms: 1,
      };
    },
  };
}

/** Registers Wave W2 sandbox execution run routes under /orgs/:orgId/rooms/:roomId/sandbox/runs. */
export function registerW2SandboxRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("W2_CF_SANDBOX_ENABLED");
  app.use("/orgs/:orgId/rooms/:roomId/sandbox/*", flag);

  app.post("/orgs/:orgId/rooms/:roomId/sandbox/runs", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    let adapter: SandboxExecutionAdapter;
    try {
      adapter = createSandboxAdapter(c.env);
    } catch (err) {
      if (err instanceof SandboxRuntimeUnconfiguredError) {
        return jsonErr(c, 503, err.code, err.message);
      }
      throw err;
    }

    const body = await readJsonObj(c);
    const requestedCloudWorktree =
      body?.backend === "cloud_worktree" || body?.mode === "cloud_worktree";
    let cloudWorktreePlanTier: "free" | "pro" | "team" | null = null;
    if (requestedCloudWorktree && isUltraFlagEnabled(c.env, "V9_STARTER_AGENT_ENABLED")) {
      const worktreeEnt = await evaluateCloudWorktreeEntitlement(c.env.DB, actor.orgId);
      if (!worktreeEnt.allowed) {
        if (worktreeEnt.reason === "ORG_ABUSE_LOCKED") {
          return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
        }
        return c.json(
          {
            error: {
              code: "PLAN_UPGRADE_REQUIRED",
              message: "Cloud Worktree Containers require Pro ($8/mo) or Team ($20/seat/mo).",
              required_plans: ["pro", "team"],
              request_id: c.get("requestId"),
            },
            plan_tier: worktreeEnt.planTier,
            required_plans: ["pro", "team"],
          },
          402,
        );
      }
      cloudWorktreePlanTier = worktreeEnt.planTier;
    }

    const command = typeof body?.command === "string" ? body.command : "";
    const trimmedCommand = command.trim();
    if (trimmedCommand.length > MAX_COMMAND_LENGTH) {
      return jsonErr(
        c,
        400,
        "COMMAND_TOO_LONG",
        `command must be at most ${MAX_COMMAND_LENGTH} characters.`,
      );
    }

    const taskId = body?.task_id ?? null;
    const timeoutMs = body?.timeout_ms ?? 15_000;
    const employeeIdRaw = body?.employee_id === undefined ? actor.actorId : body.employee_id;

    if (
      !trimmedCommand ||
      (taskId !== null && (typeof taskId !== "string" || !isId(taskId, "task"))) ||
      typeof employeeIdRaw !== "string" ||
      !employeeIdRaw.trim() ||
      typeof timeoutMs !== "number" ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 100 ||
      timeoutMs > 60_000
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid sandbox run payload.");
    }

    if (actor.actorType === "employee" && employeeIdRaw !== actor.actorId) {
      return jsonErr(c, 403, "FORBIDDEN", "Agents can only execute sandbox runs as themselves.");
    }
    if (
      actor.actorType === "human" &&
      employeeIdRaw !== actor.actorId &&
      !isId(employeeIdRaw, "emp")
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "employee_id must be a valid emp_ ID.");
    }

    if (isId(employeeIdRaw, "emp")) {
      const memberEmp = await c.env.DB.prepare(
        `SELECT 1
         FROM room_memberships m
         JOIN employees e ON e.org_id = m.org_id AND e.id = m.employee_id
         WHERE m.org_id = ?
           AND m.room_id = ?
           AND m.employee_id = ?
           AND m.status = 'active'
           AND e.status = 'active'`,
      )
        .bind(actor.orgId, actor.roomId, employeeIdRaw)
        .first();
      if (!memberEmp) {
        return jsonErr(
          c,
          404,
          "NOT_FOUND",
          "Employee was not found as an active member of this room.",
        );
      }
    }

    if (taskId) {
      const task = await c.env.DB.prepare(
        `SELECT 1 FROM tasks WHERE org_id = ? AND room_id = ? AND id = ?`,
      )
        .bind(actor.orgId, actor.roomId, taskId)
        .first();
      if (!task) {
        return jsonErr(c, 404, "NOT_FOUND", "Task was not found in this room.");
      }
    }

    const execResult = await adapter.exec({
      orgId: actor.orgId,
      roomId: actor.roomId,
      taskId,
      employeeId: employeeIdRaw,
      command,
      timeoutMs,
    });

    const runId = makeSandboxRunId();
    const createdAt = new Date().toISOString();
    const storedCommand = sanitizeSandboxExcerpt(command.trim()).slice(0, MAX_COMMAND_LENGTH);

    const runRow: SandboxRunRow = {
      id: runId,
      org_id: actor.orgId,
      room_id: actor.roomId,
      task_id: taskId,
      employee_id: employeeIdRaw,
      adapter: execResult.adapter,
      command: storedCommand,
      status: execResult.status,
      exit_code: execResult.exit_code,
      stdout_excerpt: execResult.stdout_excerpt,
      duration_ms: execResult.duration_ms,
      created_at: createdAt,
    };

    await c.env.DB.prepare(
      `INSERT INTO sandbox_execution_runs (
         id, org_id, room_id, task_id, employee_id, adapter, command,
         status, exit_code, stdout_excerpt, duration_ms, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        runRow.id,
        runRow.org_id,
        runRow.room_id,
        runRow.task_id,
        runRow.employee_id,
        runRow.adapter,
        runRow.command,
        runRow.status,
        runRow.exit_code,
        runRow.stdout_excerpt,
        runRow.duration_ms,
        runRow.created_at,
      )
      .run();

    await recordRoomActivity(c.env.DB, actor, `sandbox.run.${runRow.status}`, runId);

    if (runRow.status === "denied") {
      return jsonErr(
        c,
        403,
        "SANDBOX_COMMAND_DENIED",
        "Sandbox command was denied by security policy.",
        { run: runRow },
      );
    }

    return c.json(
      cloudWorktreePlanTier
        ? { run: runRow, backend: "cloud_worktree", plan_tier: cloudWorktreePlanTier }
        : { run: runRow },
      201,
    );
  });

  app.get("/orgs/:orgId/rooms/:roomId/sandbox/runs", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const taskId = c.req.query("task_id");
    if (taskId !== undefined && !isId(taskId, "task")) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid task_id query parameter.");
    }

    const stmt = taskId
      ? c.env.DB.prepare(
          `SELECT * FROM sandbox_execution_runs
           WHERE org_id = ? AND room_id = ? AND task_id = ?
           ORDER BY created_at DESC LIMIT 100`,
        ).bind(actor.orgId, actor.roomId, taskId)
      : c.env.DB.prepare(
          `SELECT * FROM sandbox_execution_runs
           WHERE org_id = ? AND room_id = ?
           ORDER BY created_at DESC LIMIT 100`,
        ).bind(actor.orgId, actor.roomId);

    const { results } = await stmt.all<SandboxRunRow>();
    return c.json({ runs: results ?? [] });
  });

  registerV9CloudWorktreeRoutes(app);
}
