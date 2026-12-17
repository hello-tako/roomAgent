import { isChangedPath, isId, isRepoSlug, normalizeRepoSlug, sha256Hex } from "@ai-company/domain";
import type { Context } from "hono";
import { applyD1BookmarkHeader, openReadDbSession } from "./d1-session";
import { isTestHarness } from "./events/test-seam";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity, type ApiApp, type RoomActor } from "./room-access";
import { requireUltraFlag } from "./ultra-flags";
import { evaluateCloudWorktreeEntitlement } from "./v9-starter-agent";
import { w2RoomAccess } from "./w2-room-access";
import {
  sanitizeSandboxExcerpt,
  validateSandboxCommand,
  type CfSandboxBinding,
} from "./w2-sandbox-adapter";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

const MAX_COMMAND_LENGTH = 512;
const MAX_WORKTREE_STDOUT_CHARS = 8000;
const MAX_TARGET_PATHS = 50;
const BRANCH_NAME_RE = /^[A-Za-z0-9._/-]{1,120}$/;
const SHA1_HEX_RE = /^[0-9a-fA-F]{40}$/;
const WORKTREE_ID_RE = /^wkt_[0-9a-f]{32}$/;

const LOCAL_WORKTREE_ENVS = new Set(["local", "test", "development", "dev", "vitest"]);

export class WorktreeRuntimeUnconfiguredError extends Error {
  readonly code = "WORKTREE_RUNTIME_UNCONFIGURED" as const;
  readonly status = 503 as const;

  constructor(message: string) {
    super(message);
    this.name = "WorktreeRuntimeUnconfiguredError";
  }
}

export function isDeployedWorktreeEnv(env: Env): boolean {
  const envObj = (env ?? {}) as Env & {
    ENV?: unknown;
    ENVIRONMENT?: unknown;
    TEST_MIGRATIONS?: unknown;
    BOOTSTRAP_LOCAL_HARNESS?: unknown;
    STAGING_RUNTIME?: unknown;
  };
  const hasEnv = "ENV" in envObj && envObj.ENV !== undefined;
  const hasEnvironment = "ENVIRONMENT" in envObj && envObj.ENVIRONMENT !== undefined;
  const rawEnv = typeof envObj.ENV === "string" ? envObj.ENV.trim().toLowerCase() : "";
  const rawEnvironment =
    typeof envObj.ENVIRONMENT === "string" ? envObj.ENVIRONMENT.trim().toLowerCase() : "";

  if (hasEnv) {
    if (!LOCAL_WORKTREE_ENVS.has(rawEnv)) return true;
    if (hasEnvironment && rawEnvironment.length > 0 && !LOCAL_WORKTREE_ENVS.has(rawEnvironment)) {
      return true;
    }
    return false;
  }

  if (hasEnvironment) {
    return !LOCAL_WORKTREE_ENVS.has(rawEnvironment);
  }

  // Fail closed when ENV/ENVIRONMENT are unset or blank in deployed runtimes.
  // Only the untouched Vitest harness (which omits ENV for legacy webhook test compatibility
  // and is rejected from all Wrangler configs by bootstrap checks) may use the mock adapter.
  const isUntouchedVitestHarness =
    isTestHarness(envObj) &&
    envObj.TEST_MIGRATIONS !== undefined &&
    envObj.BOOTSTRAP_LOCAL_HARNESS === "vitest" &&
    envObj.STAGING_RUNTIME !== "cloudflare" &&
    !("ENV" in envObj) &&
    !("ENVIRONMENT" in envObj);
  return !isUntouchedVitestHarness;
}

export type CloudWorktreeAdapterName = "cloudflare_container" | "cloudflare_sandbox" | "mock";
export type CloudWorktreeLeaseStatus = "verified" | "not_required" | "conflict";
export type CloudWorktreeRunStatus = "completed" | "failed" | "denied";

export interface CfWorktreeContainerBinding {
  exec(
    command: string,
    options?: {
      cwd?: string;
      timeoutMs?: number;
      enableInternet?: false;
      networkPolicy?: "isolated_no_internet";
      repoSlug?: string;
      branchName?: string;
      baseSha?: string | null;
    },
  ): Promise<{
    exitCode?: number;
    exit_code?: number;
    stdout?: string;
    stderr?: string;
    durationMs?: number;
  }>;
}

export interface CloudWorktreeExecInput {
  orgId: string;
  roomId: string;
  taskId: string | null;
  employeeId: string;
  repoSlug: string;
  branchName: string;
  baseSha: string | null;
  command: string;
  timeoutMs: number;
}

export interface CloudWorktreeExecResult {
  adapter: CloudWorktreeAdapterName;
  status: CloudWorktreeRunStatus;
  exit_code: number;
  stdout_log: string;
  duration_ms: number;
}

interface CloudWorktreeRow {
  id: string;
  org_id: string;
  room_id: string;
  task_id: string | null;
  artifact_id: string | null;
  employee_id: string;
  repo_slug: string;
  branch_name: string;
  base_sha: string | null;
  target_paths_json: string;
  command: string;
  network_policy: "isolated_no_internet";
  adapter: CloudWorktreeAdapterName;
  plan_tier: "pro" | "team";
  lease_status: CloudWorktreeLeaseStatus;
  status: CloudWorktreeRunStatus;
  exit_code: number;
  stdout_log: string;
  duration_ms: number;
  verified_receipt_sha256: string | null;
  parent_worktree_id: string | null;
  triggered_by_type: "human" | "employee";
  triggered_by_id: string;
  created_at: string;
}

export interface SerializedCloudWorktree extends CloudWorktreeRow {
  target_paths: string[];
  sandbox_verified: boolean;
}

function makeWorktreeId(): string {
  return `wkt_${crypto.randomUUID().replaceAll("-", "")}`;
}

function jsonErr(
  c: Ctx,
  status: 400 | 401 | 402 | 403 | 404 | 409 | 503,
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

function planUpgradeRequiredResponse(c: Ctx) {
  return c.json(
    {
      error: {
        code: "PLAN_UPGRADE_REQUIRED",
        message: "Cloud Worktree Containers require Pro ($8/mo) or Team ($20/seat/mo).",
        required_plans: ["pro", "team"],
        request_id: c.get("requestId"),
      },
      plan_tier: "free",
      required_plans: ["pro", "team"],
    },
    402,
  );
}

function parseTargetPathsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string");
    }
  } catch {
    // ignore malformed legacy JSON
  }
  return [];
}

function serializeWorktreeRow(row: CloudWorktreeRow): SerializedCloudWorktree {
  return {
    ...row,
    target_paths: parseTargetPathsJson(row.target_paths_json),
    sandbox_verified: Boolean(row.verified_receipt_sha256),
  };
}

function isValidBranchName(branch: string): boolean {
  if (!BRANCH_NAME_RE.test(branch)) return false;
  if (branch.startsWith("-") || branch.includes("..")) return false;
  if (branch.startsWith("/") || branch.endsWith("/") || branch.includes("//")) return false;
  return true;
}

function parseStrictPositiveLimit(raw: string | undefined, defaultLimit = 50): number | null {
  if (raw === undefined) return defaultLimit;
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) return null;
  return parsed;
}

function runMockWorktreeCommand(
  tokens: string[],
  normalized: string,
  repoSlug: string,
  branchName: string,
): { exitCode: number; stdout: string } {
  const head = tokens[0]!;
  if (head === "pwd") {
    return { exitCode: 0, stdout: "/worktree" };
  }
  if (head === "ls") {
    return { exitCode: 0, stdout: "package.json\nsrc\ntest" };
  }
  if (head === "echo") {
    return { exitCode: 0, stdout: tokens.slice(1).join(" ") };
  }
  return {
    exitCode: 0,
    stdout: `[mock-worktree:${repoSlug}@${branchName}] passed: ${normalized}`,
  };
}

/**
 * Resolves the network-isolated Cloud Worktree Container execution adapter:
 * 1. `CF_WORKTREE_CONTAINER` (`enableInternet: false`, `networkPolicy: "isolated_no_internet"`)
 * 2. `CF_SANDBOX` (`enableInternet: false`)
 * 3. Deterministic `mock` worktree runner for local/test harnesses.
 */
export function createCloudWorktreeAdapter(env: Env): {
  readonly adapterName: CloudWorktreeAdapterName;
  exec(input: CloudWorktreeExecInput): Promise<CloudWorktreeExecResult>;
} {
  const envWithContainers = env as Env & {
    CF_WORKTREE_CONTAINER?: CfWorktreeContainerBinding;
    CF_SANDBOX?: CfSandboxBinding & {
      exec(
        command: string,
        options?: {
          timeoutMs?: number;
          cwd?: string;
          enableInternet?: false;
          networkPolicy?: "isolated_no_internet";
        },
      ): Promise<{
        exitCode?: number;
        exit_code?: number;
        stdout?: string;
        stderr?: string;
        durationMs?: number;
      }>;
    };
  };

  const containerBinding = envWithContainers.CF_WORKTREE_CONTAINER;
  if (containerBinding && typeof containerBinding.exec === "function") {
    return {
      adapterName: "cloudflare_container",
      async exec(input: CloudWorktreeExecInput): Promise<CloudWorktreeExecResult> {
        const check = validateSandboxCommand(input.command);
        if (!check.allowed) {
          return {
            adapter: "cloudflare_container",
            status: "denied",
            exit_code: 126,
            stdout_log: sanitizeSandboxExcerpt(
              `DENIED: ${check.reason}`,
              MAX_WORKTREE_STDOUT_CHARS,
            ),
            duration_ms: 0,
          };
        }

        const startedAt = Date.now();
        try {
          const res = await containerBinding.exec(check.normalized, {
            cwd: "/worktree",
            timeoutMs: input.timeoutMs,
            enableInternet: false,
            networkPolicy: "isolated_no_internet",
            repoSlug: input.repoSlug,
            branchName: input.branchName,
            baseSha: input.baseSha,
          });
          const exitCode = res.exitCode ?? res.exit_code ?? 0;
          const durationMs = Math.max(0, Math.floor(res.durationMs ?? Date.now() - startedAt));
          const combined = [res.stdout ?? "", res.stderr ?? ""].filter(Boolean).join("\n");
          return {
            adapter: "cloudflare_container",
            status: exitCode === 0 ? "completed" : "failed",
            exit_code: exitCode,
            stdout_log: sanitizeSandboxExcerpt(combined, MAX_WORKTREE_STDOUT_CHARS),
            duration_ms: durationMs,
          };
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return {
            adapter: "cloudflare_container",
            status: "failed",
            exit_code: 1,
            stdout_log: sanitizeSandboxExcerpt(msg, MAX_WORKTREE_STDOUT_CHARS),
            duration_ms: Math.max(0, Date.now() - startedAt),
          };
        }
      },
    };
  }

  const sandboxBinding = envWithContainers.CF_SANDBOX;
  if (sandboxBinding && typeof sandboxBinding.exec === "function") {
    return {
      adapterName: "cloudflare_sandbox",
      async exec(input: CloudWorktreeExecInput): Promise<CloudWorktreeExecResult> {
        const check = validateSandboxCommand(input.command);
        if (!check.allowed) {
          return {
            adapter: "cloudflare_sandbox",
            status: "denied",
            exit_code: 126,
            stdout_log: sanitizeSandboxExcerpt(
              `DENIED: ${check.reason}`,
              MAX_WORKTREE_STDOUT_CHARS,
            ),
            duration_ms: 0,
          };
        }

        const startedAt = Date.now();
        try {
          const res = await sandboxBinding.exec(check.normalized, {
            cwd: "/worktree",
            timeoutMs: input.timeoutMs,
            enableInternet: false,
            networkPolicy: "isolated_no_internet",
          });
          const exitCode = res.exitCode ?? res.exit_code ?? 0;
          const durationMs = Math.max(0, Math.floor(res.durationMs ?? Date.now() - startedAt));
          const combined = [res.stdout ?? "", res.stderr ?? ""].filter(Boolean).join("\n");
          return {
            adapter: "cloudflare_sandbox",
            status: exitCode === 0 ? "completed" : "failed",
            exit_code: exitCode,
            stdout_log: sanitizeSandboxExcerpt(combined, MAX_WORKTREE_STDOUT_CHARS),
            duration_ms: durationMs,
          };
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return {
            adapter: "cloudflare_sandbox",
            status: "failed",
            exit_code: 1,
            stdout_log: sanitizeSandboxExcerpt(msg, MAX_WORKTREE_STDOUT_CHARS),
            duration_ms: Math.max(0, Date.now() - startedAt),
          };
        }
      },
    };
  }

  if (isDeployedWorktreeEnv(env)) {
    throw new WorktreeRuntimeUnconfiguredError(
      "Cloud Worktree runtime requires CF_WORKTREE_CONTAINER or CF_SANDBOX in deployed environments.",
    );
  }

  return {
    adapterName: "mock",
    async exec(input: CloudWorktreeExecInput): Promise<CloudWorktreeExecResult> {
      const check = validateSandboxCommand(input.command);
      if (!check.allowed) {
        return {
          adapter: "mock",
          status: "denied",
          exit_code: 126,
          stdout_log: sanitizeSandboxExcerpt(`DENIED: ${check.reason}`, MAX_WORKTREE_STDOUT_CHARS),
          duration_ms: 0,
        };
      }
      const res = runMockWorktreeCommand(
        check.tokens,
        check.normalized,
        input.repoSlug,
        input.branchName,
      );
      return {
        adapter: "mock",
        status: res.exitCode === 0 ? "completed" : "failed",
        exit_code: res.exitCode,
        stdout_log: sanitizeSandboxExcerpt(res.stdout, MAX_WORKTREE_STDOUT_CHARS),
        duration_ms: 1,
      };
    },
  };
}

function ensureWorktreeRuntimeConfigured(c: Ctx): Response | null {
  try {
    createCloudWorktreeAdapter(c.env);
    return null;
  } catch (err) {
    if (err instanceof WorktreeRuntimeUnconfiguredError) {
      return jsonErr(c, 503, err.code, err.message);
    }
    throw err;
  }
}

async function enforceWorktreePlanEntitlement(
  c: Ctx,
  orgId: string,
): Promise<Response | { planTier: "pro" | "team" }> {
  const ent = await evaluateCloudWorktreeEntitlement(c.env.DB, orgId);
  if (!ent.allowed) {
    if (ent.reason === "ORG_ABUSE_LOCKED") {
      return jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }
    return planUpgradeRequiredResponse(c);
  }
  return { planTier: ent.planTier === "team" ? "team" : "pro" };
}

async function mintSandboxVerifiedReceipt(input: {
  adapter: CloudWorktreeAdapterName;
  baseSha: string | null;
  branchName: string;
  storedCommand: string;
  employeeId: string;
  leaseStatus: CloudWorktreeLeaseStatus;
  orgId: string;
  normalizedRepo: string;
  roomId: string;
  stdoutLog: string;
  sortedPaths: string[];
  taskId: string | null;
}): Promise<string> {
  const stdoutSha256 = await sha256Hex(input.stdoutLog);
  return sha256Hex(
    JSON.stringify({
      adapter: input.adapter,
      base_sha: input.baseSha,
      branch_name: input.branchName,
      command: input.storedCommand,
      employee_id: input.employeeId,
      exit_code: 0,
      lease_status: input.leaseStatus,
      network_policy: "isolated_no_internet",
      org_id: input.orgId,
      repo_slug: input.normalizedRepo,
      room_id: input.roomId,
      stdout_sha256: stdoutSha256,
      target_paths: input.sortedPaths,
      task_id: input.taskId,
    }),
  );
}

async function persistWorktreeRow(db: D1Database, row: CloudWorktreeRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO v9_cloud_worktrees (
         id, org_id, room_id, task_id, artifact_id, employee_id,
         repo_slug, branch_name, base_sha, target_paths_json, command,
         network_policy, adapter, plan_tier, lease_status, status,
         exit_code, stdout_log, duration_ms, verified_receipt_sha256,
         parent_worktree_id, triggered_by_type, triggered_by_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.id,
      row.org_id,
      row.room_id,
      row.task_id,
      row.artifact_id,
      row.employee_id,
      row.repo_slug,
      row.branch_name,
      row.base_sha,
      row.target_paths_json,
      row.command,
      row.network_policy,
      row.adapter,
      row.plan_tier,
      row.lease_status,
      row.status,
      row.exit_code,
      row.stdout_log,
      row.duration_ms,
      row.verified_receipt_sha256,
      row.parent_worktree_id,
      row.triggered_by_type,
      row.triggered_by_id,
      row.created_at,
    )
    .run();
}

async function executeAndPersistWorktreeRun(
  c: Ctx,
  actor: RoomActor,
  params: {
    planTier: "pro" | "team";
    employeeId: string;
    normalizedRepo: string;
    branchName: string;
    baseSha: string | null;
    taskId: string | null;
    artifactId: string | null;
    sortedPaths: string[];
    rawCommand: string;
    timeoutMs: number;
    parentWorktreeId: string | null;
  },
): Promise<Response> {
  let adapter: ReturnType<typeof createCloudWorktreeAdapter>;
  try {
    adapter = createCloudWorktreeAdapter(c.env);
  } catch (err) {
    if (err instanceof WorktreeRuntimeUnconfiguredError) {
      return jsonErr(c, 503, err.code, err.message);
    }
    throw err;
  }
  const trimmedCommand = params.rawCommand.trim();
  const targetPathsJson = JSON.stringify(params.sortedPaths);
  const worktreeId = makeWorktreeId();
  const createdAt = new Date().toISOString();

  // MED-3: Verify org_repos ownership joined with non-revoked github_installations when CF_WORKTREE_CONTAINER is bound.
  if (adapter.adapterName === "cloudflare_container") {
    const linkedRepo = await c.env.DB.prepare(
      `SELECT 1 AS ok
       FROM org_repos r
       JOIN github_installations i
         ON i.org_id = r.org_id AND i.installation_id = r.installation_id
       WHERE r.org_id = ? AND LOWER(r.repo_full_name) = ? AND i.revoked_at IS NULL
       LIMIT 1`,
    )
      .bind(actor.orgId, params.normalizedRepo)
      .first<{ ok: number }>();
    if (!linkedRepo?.ok) {
      return jsonErr(
        c,
        403,
        "REPO_NOT_LINKED",
        "Repository is not linked to an active GitHub installation for this organization.",
      );
    }
  }

  // MED-3: Pre-validate sandbox command and reject secret-containing commands before storage.
  const commandCheck = validateSandboxCommand(trimmedCommand);
  const sanitizedCommand = sanitizeSandboxExcerpt(trimmedCommand, MAX_COMMAND_LENGTH);
  const hasRawSecret = sanitizedCommand !== trimmedCommand;
  if (!commandCheck.allowed || hasRawSecret) {
    const denialReason = !commandCheck.allowed
      ? hasRawSecret
        ? "Commands containing raw secrets or credentials are forbidden."
        : commandCheck.reason
      : "Commands containing raw secrets or credentials are forbidden.";
    const deniedPreview: CloudWorktreeRow = {
      id: worktreeId,
      org_id: actor.orgId,
      room_id: actor.roomId,
      task_id: params.taskId,
      artifact_id: params.artifactId,
      employee_id: params.employeeId,
      repo_slug: params.normalizedRepo,
      branch_name: params.branchName,
      base_sha: params.baseSha,
      target_paths_json: targetPathsJson,
      command: sanitizedCommand.slice(0, MAX_COMMAND_LENGTH),
      network_policy: "isolated_no_internet",
      adapter: adapter.adapterName,
      plan_tier: params.planTier,
      lease_status: "not_required",
      status: "denied",
      exit_code: 126,
      stdout_log: sanitizeSandboxExcerpt(`DENIED: ${denialReason}`, MAX_WORKTREE_STDOUT_CHARS),
      duration_ms: 0,
      verified_receipt_sha256: null,
      parent_worktree_id: params.parentWorktreeId,
      triggered_by_type: actor.actorType,
      triggered_by_id: actor.actorId,
      created_at: createdAt,
    };
    await recordRoomActivity(c.env.DB, actor, "worktree.run.denied", worktreeId);
    return jsonErr(
      c,
      403,
      "SANDBOX_COMMAND_DENIED",
      hasRawSecret
        ? "Sandbox command contains secrets or credentials and was denied."
        : "Sandbox command was denied by security policy.",
      {
        worktree: serializeWorktreeRow(deniedPreview),
        sandbox_verified: false,
      },
    );
  }

  const storedCommand = trimmedCommand.slice(0, MAX_COMMAND_LENGTH);

  // HIGH-6 & MED-3: Enforce org-wide strictly active file lease guard before running container commands.
  const leaseCheck = await c.env.TASK.getByName(`tasks:${actor.orgId}`).checkActiveWorktreeLease({
    orgId: actor.orgId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    employeeId: params.employeeId,
    taskId: params.taskId,
    repo: params.normalizedRepo,
    targetPaths: params.sortedPaths,
  });

  if (leaseCheck.decision !== "ALLOW") {
    if (leaseCheck.reason === "TARGET_PATHS_REQUIRED") {
      return jsonErr(
        c,
        400,
        "TARGET_PATHS_REQUIRED_FOR_TASK",
        "target_paths must contain at least one relative path when executing a task-scoped agent worktree.",
      );
    }

    const conflictRow: CloudWorktreeRow = {
      id: worktreeId,
      org_id: actor.orgId,
      room_id: actor.roomId,
      task_id: params.taskId,
      artifact_id: params.artifactId,
      employee_id: params.employeeId,
      repo_slug: params.normalizedRepo,
      branch_name: params.branchName,
      base_sha: params.baseSha,
      target_paths_json: targetPathsJson,
      command: storedCommand,
      network_policy: "isolated_no_internet",
      adapter: adapter.adapterName,
      plan_tier: params.planTier,
      lease_status: "conflict",
      status: "denied",
      exit_code: 126,
      stdout_log: sanitizeSandboxExcerpt(
        `DENIED: Active file lease conflict for paths (${leaseCheck.uncoveredPaths.join(", ") || params.sortedPaths.join(", ") || "*"}).`,
        MAX_WORKTREE_STDOUT_CHARS,
      ),
      duration_ms: 0,
      verified_receipt_sha256: null,
      parent_worktree_id: params.parentWorktreeId,
      triggered_by_type: actor.actorType,
      triggered_by_id: actor.actorId,
      created_at: createdAt,
    };
    await persistWorktreeRow(c.env.DB, conflictRow);
    await recordRoomActivity(c.env.DB, actor, "worktree.run.denied", worktreeId);

    return jsonErr(
      c,
      409,
      "WORKTREE_LEASE_CONFLICT",
      leaseCheck.reason === "LEASE_REQUIRED"
        ? "Target paths are not covered by an active file lease for this agent and task."
        : "Target paths conflict with an active file lease held by another agent.",
      {
        uncovered_paths: leaseCheck.uncoveredPaths,
        holders: leaseCheck.holders,
        worktree: serializeWorktreeRow(conflictRow),
      },
    );
  }

  const leaseStatus: CloudWorktreeLeaseStatus = leaseCheck.leaseStatus;

  const execResult = await adapter.exec({
    orgId: actor.orgId,
    roomId: actor.roomId,
    taskId: params.taskId,
    employeeId: params.employeeId,
    repoSlug: params.normalizedRepo,
    branchName: params.branchName,
    baseSha: params.baseSha,
    command: storedCommand,
    timeoutMs: params.timeoutMs,
  });

  const verifiedReceiptSha256 =
    execResult.status === "completed" && execResult.exit_code === 0
      ? await mintSandboxVerifiedReceipt({
          adapter: execResult.adapter,
          baseSha: params.baseSha,
          branchName: params.branchName,
          storedCommand,
          employeeId: params.employeeId,
          leaseStatus,
          orgId: actor.orgId,
          normalizedRepo: params.normalizedRepo,
          roomId: actor.roomId,
          stdoutLog: execResult.stdout_log,
          sortedPaths: params.sortedPaths,
          taskId: params.taskId,
        })
      : null;

  const row: CloudWorktreeRow = {
    id: worktreeId,
    org_id: actor.orgId,
    room_id: actor.roomId,
    task_id: params.taskId,
    artifact_id: params.artifactId,
    employee_id: params.employeeId,
    repo_slug: params.normalizedRepo,
    branch_name: params.branchName,
    base_sha: params.baseSha,
    target_paths_json: targetPathsJson,
    command: storedCommand,
    network_policy: "isolated_no_internet",
    adapter: execResult.adapter,
    plan_tier: params.planTier,
    lease_status: leaseStatus,
    status: execResult.status,
    exit_code: execResult.exit_code,
    stdout_log: execResult.stdout_log,
    duration_ms: execResult.duration_ms,
    verified_receipt_sha256: verifiedReceiptSha256,
    parent_worktree_id: params.parentWorktreeId,
    triggered_by_type: actor.actorType,
    triggered_by_id: actor.actorId,
    created_at: createdAt,
  };

  await persistWorktreeRow(c.env.DB, row);
  await recordRoomActivity(c.env.DB, actor, `worktree.run.${row.status}`, worktreeId);

  const serialized = serializeWorktreeRow(row);
  if (row.status === "denied") {
    return jsonErr(
      c,
      403,
      "SANDBOX_COMMAND_DENIED",
      "Sandbox command was denied by security policy.",
      {
        worktree: serialized,
        sandbox_verified: false,
      },
    );
  }

  return c.json(
    params.parentWorktreeId
      ? {
          worktree: serialized,
          sandbox_verified: Boolean(verifiedReceiptSha256),
          parent_worktree_id: params.parentWorktreeId,
        }
      : {
          worktree: serialized,
          sandbox_verified: Boolean(verifiedReceiptSha256),
        },
    201,
  );
}

/** Registers Wave N3 Kumiro Cloud Worktree routes under /orgs/:orgId/rooms/:roomId/worktrees*. */
export function registerV9CloudWorktreeRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("V9_CLOUD_WORKTREES_ENABLED");
  app.use("/orgs/:orgId/rooms/:roomId/worktrees", flag);
  app.use("/orgs/:orgId/rooms/:roomId/worktrees/*", flag);

  app.post("/orgs/:orgId/rooms/:roomId/worktrees", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const runtimeErr = ensureWorktreeRuntimeConfigured(c);
    if (runtimeErr) return runtimeErr;

    const entitlement = await enforceWorktreePlanEntitlement(c, actor.orgId);
    if (entitlement instanceof Response) return entitlement;

    const body = await readJsonObj(c);
    if (!body) {
      return jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
    }

    const command = typeof body.command === "string" ? body.command : "";
    const trimmedCommand = command.trim();
    if (trimmedCommand.length > MAX_COMMAND_LENGTH) {
      return jsonErr(
        c,
        400,
        "COMMAND_TOO_LONG",
        `command must be at most ${MAX_COMMAND_LENGTH} characters.`,
      );
    }

    const rawRepoSlug = typeof body.repo_slug === "string" ? body.repo_slug : "";
    const normalizedRepo = normalizeRepoSlug(rawRepoSlug);
    const branchName = typeof body.branch_name === "string" ? body.branch_name.trim() : "";

    let baseSha: string | null = null;
    if (body.base_sha !== undefined && body.base_sha !== null) {
      if (typeof body.base_sha !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "base_sha must be a 40-character hex SHA.");
      }
      const trimmedSha = body.base_sha.trim();
      if (trimmedSha.length > 0) {
        if (!SHA1_HEX_RE.test(trimmedSha)) {
          return jsonErr(c, 400, "INVALID_INPUT", "base_sha must be a 40-character hex SHA.");
        }
        baseSha = trimmedSha.toLowerCase();
      }
    }

    const taskId = body.task_id ?? null;
    const artifactId = body.artifact_id ?? null;
    const timeoutMs = body.timeout_ms ?? 15_000;
    const employeeIdRaw = body.employee_id === undefined ? actor.actorId : body.employee_id;

    let sortedPaths: string[] = [];
    if (body.target_paths !== undefined && body.target_paths !== null) {
      if (!Array.isArray(body.target_paths) || body.target_paths.length > MAX_TARGET_PATHS) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `target_paths must be an array of at most ${MAX_TARGET_PATHS} safe relative paths.`,
        );
      }
      const cleaned: string[] = [];
      for (const item of body.target_paths) {
        if (typeof item !== "string") {
          return jsonErr(c, 400, "INVALID_INPUT", "Each target_paths entry must be a string.");
        }
        const trimmedPath = item.trim();
        if (!isChangedPath(trimmedPath)) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            `Invalid relative target path: ${trimmedPath || "(empty)"}`,
          );
        }
        cleaned.push(trimmedPath);
      }
      sortedPaths = Array.from(new Set(cleaned)).sort();
    }

    if (
      !trimmedCommand ||
      !isRepoSlug(normalizedRepo) ||
      !isValidBranchName(branchName) ||
      (taskId !== null && (typeof taskId !== "string" || !isId(taskId, "task"))) ||
      (artifactId !== null && (typeof artifactId !== "string" || !isId(artifactId, "art"))) ||
      typeof employeeIdRaw !== "string" ||
      !employeeIdRaw.trim() ||
      typeof timeoutMs !== "number" ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 100 ||
      timeoutMs > 60_000
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid cloud worktree run payload.");
    }

    if (actor.actorType === "employee" && employeeIdRaw !== actor.actorId) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Agents can only execute cloud worktree runs as themselves.",
      );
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

    if (artifactId) {
      const artifact = await c.env.DB.prepare(
        `SELECT 1 FROM artifacts WHERE org_id = ? AND room_id = ? AND id = ?`,
      )
        .bind(actor.orgId, actor.roomId, artifactId)
        .first();
      if (!artifact) {
        return jsonErr(c, 404, "NOT_FOUND", "Artifact was not found in this room.");
      }
    }

    return executeAndPersistWorktreeRun(c, actor, {
      planTier: entitlement.planTier,
      employeeId: employeeIdRaw,
      normalizedRepo,
      branchName,
      baseSha,
      taskId,
      artifactId,
      sortedPaths,
      rawCommand: command,
      timeoutMs,
      parentWorktreeId: null,
    });
  });

  app.get("/orgs/:orgId/rooms/:roomId/worktrees", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const entitlement = await enforceWorktreePlanEntitlement(c, actor.orgId);
    if (entitlement instanceof Response) return entitlement;

    const taskId = c.req.query("task_id");
    if (taskId !== undefined && !isId(taskId, "task")) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid task_id query parameter.");
    }

    const artifactId = c.req.query("artifact_id");
    if (artifactId !== undefined && !isId(artifactId, "art")) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid artifact_id query parameter.");
    }

    const limit = parseStrictPositiveLimit(c.req.query("limit"), 50);
    if (limit === null) {
      return jsonErr(c, 400, "INVALID_INPUT", "limit must be an integer between 1 and 100.");
    }

    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));

    let sql = `SELECT * FROM v9_cloud_worktrees WHERE org_id = ? AND room_id = ?`;
    const binds: Array<string | number> = [actor.orgId, actor.roomId];
    if (taskId) {
      sql += ` AND task_id = ?`;
      binds.push(taskId);
    }
    if (artifactId) {
      sql += ` AND artifact_id = ?`;
      binds.push(artifactId);
    }
    sql += ` ORDER BY created_at DESC LIMIT ?`;
    binds.push(limit);

    const { results } = await readSession.db
      .prepare(sql)
      .bind(...binds)
      .all<CloudWorktreeRow>();

    applyD1BookmarkHeader(c, readSession);
    return c.json({
      worktrees: (results ?? []).map(serializeWorktreeRow),
      plan_tier: entitlement.planTier,
    });
  });

  app.get("/orgs/:orgId/rooms/:roomId/worktrees/:worktreeId/logs", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const worktreeId = c.req.param("worktreeId");
    if (!WORKTREE_ID_RE.test(worktreeId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Cloud worktree run was not found.");
    }

    const readSession = openReadDbSession(c.env.DB, c.env, c.req.header("x-d1-bookmark"));
    const row = await readSession.db
      .prepare(`SELECT * FROM v9_cloud_worktrees WHERE id = ? AND org_id = ? AND room_id = ?`)
      .bind(worktreeId, actor.orgId, actor.roomId)
      .first<CloudWorktreeRow>();

    if (!row) {
      return jsonErr(c, 404, "NOT_FOUND", "Cloud worktree run was not found.");
    }

    const entitlement = await enforceWorktreePlanEntitlement(c, actor.orgId);
    if (entitlement instanceof Response) return entitlement;

    applyD1BookmarkHeader(c, readSession);
    return c.json({
      worktree_id: row.id,
      status: row.status,
      exit_code: row.exit_code,
      network_policy: row.network_policy,
      adapter: row.adapter,
      stdout_log: row.stdout_log,
      verified_receipt_sha256: row.verified_receipt_sha256,
      sandbox_verified: Boolean(row.verified_receipt_sha256),
      created_at: row.created_at,
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/worktrees/:worktreeId/rerun", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const runtimeErr = ensureWorktreeRuntimeConfigured(c);
    if (runtimeErr) return runtimeErr;

    const entitlement = await enforceWorktreePlanEntitlement(c, actor.orgId);
    if (entitlement instanceof Response) return entitlement;

    const worktreeId = c.req.param("worktreeId");
    if (!WORKTREE_ID_RE.test(worktreeId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Cloud worktree run was not found.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM v9_cloud_worktrees WHERE id = ? AND org_id = ? AND room_id = ?`,
    )
      .bind(worktreeId, actor.orgId, actor.roomId)
      .first<CloudWorktreeRow>();

    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Cloud worktree run was not found.");
    }

    const body = await readJsonObj(c);
    const timeoutMs = body?.timeout_ms ?? 15_000;
    if (
      typeof timeoutMs !== "number" ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 100 ||
      timeoutMs > 60_000
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid timeout_ms for worktree rerun.");
    }

    const rerunEmployeeId =
      actor.actorType === "employee"
        ? actor.actorId
        : isId(existing.employee_id, "emp")
          ? existing.employee_id
          : actor.actorId;

    if (isId(rerunEmployeeId, "emp")) {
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
        .bind(actor.orgId, actor.roomId, rerunEmployeeId)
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

    const sortedPaths = Array.from(
      new Set(parseTargetPathsJson(existing.target_paths_json)),
    ).sort();

    return executeAndPersistWorktreeRun(c, actor, {
      planTier: entitlement.planTier,
      employeeId: rerunEmployeeId,
      normalizedRepo: normalizeRepoSlug(existing.repo_slug),
      branchName: existing.branch_name,
      baseSha: existing.base_sha,
      taskId: existing.task_id,
      artifactId: existing.artifact_id,
      sortedPaths,
      rawCommand: existing.command,
      timeoutMs,
      parentWorktreeId: existing.id,
    });
  });
}
