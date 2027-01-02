import { RECOVERY, recoverStalled } from "@ai-company/policy";
import {
  LEASED_TASK_STATES,
  leaseRecoveryChange,
  taskLeaseEnabled,
  taskLeaseTtlSeconds,
} from "./task-claim-lease";
import { retryFailChange, taskRetryEnabled } from "./task-retry-policy";
import {
  normalizeHandoffChecklist,
  taskHandoffEnabled,
  type HandoffChecklist,
} from "./task-handoff-checklist";
import {
  addTaskUsage,
  decideTaskBudget,
  EMPTY_TASK_USAGE,
  taskBudgetEnabled,
  type TaskBudget,
  type TaskBudgetDecision,
  type TaskUsage,
} from "./task-budget";
import {
  decideReviewGate,
  requiredApprovals,
  taskReviewEnabled,
  type ReviewVerdict,
  type TaskReview,
} from "./task-review-gate";
import {
  decidePathLease,
  pathLeaseTtlSeconds,
  pathLeasesEnabled,
  writeConflicts,
  type PathLease,
  type PathLeaseConflict,
  type PathLeaseMode,
} from "./path-leases";
import {
  agentMatchEnabled,
  rankAgents,
  type AgentCardLite,
  type AgentMatch,
  type TaskRequirements,
} from "./task-agent-match";
import {
  readyNodes,
  taskDagEnabled,
  unreachableNodes,
  validateDag,
  type DagNode,
  type DagStatus,
} from "./task-dag";
import {
  artifactReviewEnabled,
  decideArtifactReview,
  type ArtifactKind,
  type ArtifactReviewAction,
  type ArtifactReviewState,
} from "./task-artifact-review";
import { emptyNotes, sharedNotesEnabled, writeNotes, type SharedNotes } from "./task-shared-notes";
import {
  expandTaskTemplate,
  listTaskTemplates,
  taskTemplatesEnabled,
  type TemplateNode,
} from "./task-templates";
import { pickReviewers, reviewerPickEnabled, type ReviewerCandidate } from "./task-reviewer-pick";
import { orderTasks, taskPriorityEnabled, type PriorityInput } from "./task-priority";
import { evaluateSla, taskSlaEnabled, type SlaVerdict } from "./task-sla";
import { planTaskWorktree, taskWorktreeEnabled, type TaskWorktreePlan } from "./task-worktree";
import { criticalPath, dagProgress, type DagProgress } from "./task-dag-progress";
import { DurableObject } from "cloudflare:workers";
import type { AgentDO } from "@ai-company/agent";
import {
  validateTaskPlan,
  isHandoffRef,
  type HandoffRef,
  type WorkKind,
  type PlanNode,
  DEFAULT_LEASE_TTL_S,
  DEFAULT_TASK_BUDGETS,
  MAX_HANDOFFS,
  MAX_LEASE_PATHS,
  MAX_LEASE_TOTAL_MS,
  MAX_LEASE_TTL_S,
  MIN_LEASE_TTL_S,
  PR_LEASE_GRACE_MS,
  buildTaskEvent,
  createId,
  dependencyCycle,
  globListsOverlap,
  isChangedPath,
  isId,
  isV7GatewayEnabled,
  isLeaseGlob,
  isRepoSlug,
  isTaskCommand,
  normalizeRepoSlug,
  isTaskCompletionPolicy,
  isTaskState,
  nextTaskState,
  parseDomainEvent,
  pathCoveredByGlobs,
  taskBudgetExceeded,
  type DomainEvent,
  type TaskBudgets,
  type TaskCommandName,
  type TaskCompletionPolicy,
  type TaskState,
} from "@ai-company/domain";
import { isRoomReadonly, type OrganizationDO } from "@ai-company/organization";

interface RoomAuthorityStub {
  isMember(input: { orgId: string; roomId: string; employeeId: string }): Promise<{
    decision: "ALLOW" | "DENY";
    isMember: boolean;
    roomState: "active" | "paused";
  }>;
  emitSystemEvent(input: {
    orgId: string;
    roomId: string;
    type: string;
    data: Record<string, string | number | boolean | null>;
  }): Promise<{ decision: "ALLOW" | "DENY"; reason: string; seq: number }>;
}

export interface LeaseRecord {
  leaseId: string;
  roomId: string | null;
  taskId: string;
  employeeId: string;
  repo: string;
  paths: string[];
  status: "active" | "released" | "expired";
  acquiredAt: string;
  expiresAt: string;
  releasedAt: string | null;
}

export interface LeaseHolder {
  employee_id: string;
  task_id: string;
  paths: string[];
  expires_at: string;
}

export interface LeaseResult {
  decision: "ALLOW" | "DENY";
  reason: string;
  lease: LeaseRecord | null;
  holders?: LeaseHolder[];
  duplicate: boolean;
}

export interface LeaseListResult {
  decision: "ALLOW" | "DENY";
  reason: string;
  leases: LeaseRecord[];
}

export interface LeaseCoverageResult {
  decision: "ALLOW" | "DENY";
  reason: string;
  uncoveredPaths: string[];
  holders: LeaseHolder[];
}

export interface ActiveWorktreeLeaseCheckInput {
  orgId: string;
  actorType: "human" | "employee";
  actorId: string;
  employeeId: string;
  taskId: string | null;
  repo: string;
  targetPaths: string[];
}

export interface ActiveWorktreeLeaseCheckResult {
  decision: "ALLOW" | "DENY";
  reason: string;
  leaseStatus: "verified" | "not_required" | "conflict";
  uncoveredPaths: string[];
  holders: LeaseHolder[];
}

type LeaseRow = {
  id: string;
  room_id: string | null;
  task_id: string;
  employee_id: string;
  repo: string;
  paths_json: string;
  status: string;
  acquired_at_ms: number;
  expires_at_ms: number;
  released_at_ms: number | null;
};

type LeaseCommandRow = {
  action: string;
  payload_hash: string;
  lease_id: string | null;
  decision: string;
  reason: string;
  response_json: string;
};

interface TaskEnv {
  V7_GATEWAY_ENABLED?: string;
  DB: D1Database;
  ORGANIZATION: DurableObjectNamespace<OrganizationDO>;
  AGENT: DurableObjectNamespace<AgentDO>;
  ROOM?: DurableObjectNamespace;
  DOMAIN_EVENTS: Queue<DomainEvent>;
  TEST_MIGRATIONS?: unknown;
  TASK_BUDGETS?: Partial<TaskBudgets>;
  KUMIRO_V14_TASK_LEASE?: string;
  KUMIRO_V14_TASK_RETRY?: string;
  KUMIRO_V14_TASK_LEASE_TTL_S?: string;
  KUMIRO_V14_TASK_HANDOFF?: string;
  KUMIRO_V14_TASK_BUDGET?: string;
  KUMIRO_V14_TASK_BUDGET_AUTOBLOCK?: string;
  KUMIRO_V14_TASK_REVIEW?: string;
  KUMIRO_V14_TASK_REVIEW_REQUIRED?: string;
  KUMIRO_V14_TASK_DAG?: string;
  KUMIRO_V14_AGENT_MATCH?: string;
  KUMIRO_V14_PATH_LEASES?: string;
  KUMIRO_V14_ARTIFACT_REVIEW?: string;
  KUMIRO_V14_SHARED_NOTES?: string;
  KUMIRO_V14_TASK_TEMPLATES?: string;
  KUMIRO_V14_TASK_WORKTREE?: string;
  KUMIRO_V14_REVIEWER_PICK?: string;
  KUMIRO_V14_TASK_SLA?: string;
  KUMIRO_V14_TASK_PRIORITY?: string;
  KUMIRO_V14_PATH_LEASE_TTL_S?: string;
}

export interface TaskCommand {
  orgId: string;
  actorType: "human" | "employee";
  actorId: string;
  idempotencyKey: string;
  command: TaskCommandName;
  taskId: string | null;
  assigneeId: string | null;
  title: string | null;
  objective: string | null;
  roomId: string | null;
  dependsOn: string[];
  expectedRoomId?: string | null;
  requestedState?: TaskState;
  completionPolicy?: TaskCompletionPolicy;
  submittedHandoff?: HandoffRef & { kind: "file" | "github_pr"; prHead?: string };
  expectedHandoff?: HandoffRef;
  isHandoff?: boolean;
}

export interface TaskResult {
  blockedBy?: string[];
  decision: "ALLOW" | "DENY";
  reason: string;
  taskId: string | null;
  state: string | null;
  duplicate: boolean;
  handoffCount: number;
  humanReviewRequired: boolean;
  pauseReason: string | null;
}

export interface TaskAgentMessageInput {
  orgId: string;
  employeeId: string;
  taskId: string;
  expectedRoomId: string | null;
  idempotencyKey: string;
}

type TaskRow = {
  id: string;
  title: string;
  objective: string;
  state: TaskState;
  creator_type: string;
  creator_id: string;
  assignee_id: string | null;
  room_id: string | null;
  completion_policy: TaskCompletionPolicy;
  correlation_id: string;
  handoff_count: number;
  human_review_required: number;
  pause_reason: string | null;
  version: number;
  created_at: string;
  updated_at: string;
};

type CommandRow = {
  task_id: string;
  command_name: string;
  decision: string;
  reason: string;
  state: string | null;
  handoff_count: number;
  human_review_required: number;
  pause_reason: string | null;
};

interface Change {
  state: TaskState;
  assigneeId: string | null;
  handoffCount: number;
  humanReviewRequired: number;
  pauseReason: string | null;
  reason: string;
}

const PERMISSION: Record<TaskCommandName, string> = {
  create: "task.create",
  assign: "task.assign",
  deliver: "task.assign",
  ack: "task.accept",
  start: "task.accept",
  submit: "task.accept",
  request_revision: "artifact.review",
  approve: "artifact.final_approve",
  complete: "task.assign",
  resume: "task.assign",
  fail: "task.cancel",
  cancel: "task.cancel",
};

const ASSIGNEE_COMMANDS = new Set<TaskCommandName>(["ack", "start", "submit"]);
const DEPENDENCY_COMMANDS = new Set<TaskCommandName>([
  "resume",
  "deliver",
  "ack",
  "start",
  "submit",
  "request_revision",
  "approve",
  "complete",
]);
const RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 60_000, 300_000] as const;

interface OutboxRow extends Record<string, string | number | null | ArrayBuffer> {
  event_id: string;
  body: string;
  attempts: number;
  next_attempt_at: number;
}

interface AckProjectionRow extends Record<string, string | number | null | ArrayBuffer> {
  task_id: string;
  employee_id: string;
  idempotency_key: string;
  attempts: number;
  next_attempt_at: number;
}

interface TaskAgentMessageRow extends Record<string, string | number | null | ArrayBuffer> {
  task_id: string;
  accepted: number;
}

interface TaskAckProjector {
  applyCanonicalTaskAck(input: {
    orgId: string;
    employeeId: string;
    taskId: string;
    idempotencyKey: string;
  }): Promise<{ decision: "ALLOW" | "DENY"; reason: string }>;
}

function denied(reason: string, task: TaskRow | null = null): TaskResult {
  return {
    decision: "DENY",
    reason,
    taskId: task?.id ?? null,
    state: task?.state ?? null,
    duplicate: false,
    handoffCount: task?.handoff_count ?? 0,
    humanReviewRequired: task?.human_review_required === 1,
    pauseReason: task?.pause_reason ?? null,
  };
}

function allowed(row: TaskRow, reason: string, duplicate: boolean): TaskResult {
  return {
    decision: "ALLOW",
    reason,
    taskId: row.id,
    state: row.state,
    duplicate,
    handoffCount: row.handoff_count,
    humanReviewRequired: row.human_review_required === 1,
    pauseReason: row.pause_reason,
  };
}

function storageText(error: unknown): string {
  return error instanceof Error ? error.message : "";
}

function readJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function textField(value: string | null, max: number, multiline: boolean): string | null {
  if (value === null) {
    return null;
  }
  const text = value.trim();
  if (text.length < 1 || text.length > max) {
    return null;
  }
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code < 32 && code !== 9 && code !== 10) {
      return null;
    }
    if (!multiline && (code === 9 || code === 10)) {
      return null;
    }
  }
  return text;
}

function idempotencyKey(value: string): boolean {
  return /^[A-Za-z0-9_-]{8,80}$/.test(value);
}

export class TaskDO extends DurableObject<TaskEnv> {
  constructor(ctx: DurableObjectState, env: TaskEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
    });
  }

  private readonly taskLocks = new Map<string, Promise<unknown>>();

  private async withTaskLock<T>(
    taskId: string | null | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (!taskId) return fn();
    const prev = this.taskLocks.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(
      () => gate,
      () => gate,
    );
    this.taskLocks.set(taskId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.taskLocks.get(taskId) === chained) {
        this.taskLocks.delete(taskId);
      }
    }
  }

  async recoverCandidate(input: {
    orgId: string;
    kind: "lease" | "task";
    id: string;
    now: number;
  }): Promise<{ changed: boolean }> {
    if (this.bound()?.orgId !== input.orgId || !Number.isSafeInteger(input.now))
      return { changed: false };
    if (input.kind === "lease")
      return { changed: (await this.expireDueLeases(input.now, input.id)) > 0 };
    return this.withTaskLock(input.id, async () => {
      const task = this.taskById(input.id);
      const leaseOn = taskLeaseEnabled(this.env.KUMIRO_V14_TASK_LEASE);
      if (
        !task?.assignee_id ||
        !(leaseOn
          ? LEASED_TASK_STATES.has(task.state as TaskState)
          : ["WORKING", "ACKNOWLEDGED"].includes(task.state))
      ) {
        if (task) {
          const d1Row = await this.env.DB.prepare(
            "SELECT state, version FROM tasks WHERE org_id = ? AND id = ?",
          )
            .bind(input.orgId, input.id)
            .first<{ state: string; version: number }>();
          if (d1Row && (d1Row.version < task.version || d1Row.state !== task.state)) {
            await this.projectUpdate(input.orgId, task, undefined, { force: true });
            return { changed: true };
          }
        }
        return { changed: false };
      }
      const agent = this.env.AGENT.getByName(`agent:${input.orgId}:${task.assignee_id}`);
      const activity = await agent.recoveryState({
        orgId: input.orgId,
        employeeId: task.assignee_id,
      });
      if (activity.reason !== "ALLOWED") return { changed: false };
      const change = leaseOn
        ? leaseRecoveryChange(
            {
              state: task.state as TaskState,
              assigneeId: task.assignee_id,
              handoffCount: task.handoff_count,
              lastActivityMs: Math.max(Date.parse(task.updated_at), activity.lastActivity ?? 0),
            },
            input.now,
            taskLeaseTtlSeconds(this.env.KUMIRO_V14_TASK_LEASE_TTL_S),
          )
        : recoverStalled(
            task.state,
            task.handoff_count,
            Date.parse(task.updated_at),
            activity.lastActivity,
            input.now,
          );
      const fresh = this.taskById(input.id);
      if (!change || fresh?.version !== task.version || fresh.assignee_id !== task.assignee_id)
        return { changed: false };
      const next: TaskRow = {
        ...task,
        state: change.state,
        handoff_count: change.count,
        pause_reason: change.reason,
        assignee_id: null,
        version: task.version + 1,
        updated_at: new Date(input.now).toISOString(),
      };
      this.writeRow(next);
      try {
        await this.projectUpdate(input.orgId, next);
      } catch (e) {
        if (this.taskById(next.id)?.version === next.version) this.writeRow(task);
        throw e;
      }
      await this.propagateDag(input.orgId, task.id, next.state);
      await this.releaseAllActiveTaskLeases(input.orgId, task.id);
      const data = {
        task_id: task.id,
        room_id: task.room_id,
        title: task.title,
        state: next.state,
        reason: change.reason,
        assignee_id: null,
        handoff_count: change.count,
      };
      if (task.room_id)
        await this.notifyRoomTaskEvent(input.orgId, task.room_id, "task.updated", {
          ...data,
          dag_update: true,
        });
      await this.notifyAgentStream(input.orgId, task.assignee_id, "task.cancelled", data);
      if (change.state === "FAILED") {
        await agent.recordOutcome({
          orgId: input.orgId,
          employeeId: task.assignee_id,
          eventKey: `task:${task.id}:${next.version}`,
          outcome: "failure",
        });
      }
      return { changed: true };
    });
  }

  async plan(input: {
    orgId: string;
    employeeId: string;
    roomId: string;
    idempotencyKey: string;
    tasks: PlanNode[];
  }): Promise<{
    reason: string;
    tasks?: { id: string; key: string; state: string }[];
    keys?: string[];
  }> {
    if (
      this.bound()?.orgId !== input.orgId ||
      !isId(input.employeeId, "emp") ||
      !isId(input.roomId, "room") ||
      !idempotencyKey(input.idempotencyKey)
    )
      return { reason: "INVALID_INPUT" };
    const auth = await this.env.ORGANIZATION.getByName(`org:${input.orgId}`).authorize({
      orgId: input.orgId,
      actorType: "employee",
      actorId: input.employeeId,
      action: "task.create",
      resourceType: "room",
      resourceId: input.roomId,
    });
    if (auth.decision !== "ALLOW") return { reason: auth.reason };
    const membership = await this.checkRoomAuthority(input.orgId, input.roomId, input.employeeId);
    if (!membership.isMember || membership.roomState === "paused")
      return { reason: membership.isMember ? "ROOM_PAUSED" : "NOT_MEMBER" };
    const plan = validateTaskPlan(input.tasks);
    if (!plan.ok) return { reason: plan.reason, keys: plan.keys };
    const baseCommand: TaskCommand = {
      orgId: input.orgId,
      actorType: "employee",
      actorId: input.employeeId,
      idempotencyKey: input.idempotencyKey,
      command: "create",
      taskId: null,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: input.roomId,
      dependsOn: [],
    };
    const sql = this.ctx.storage.sql;
    const key = JSON.stringify([input.employeeId, input.roomId, input.idempotencyKey]);
    const hasPrev =
      sql.exec<{ id: string }>("SELECT id FROM dag_requests WHERE id=?", key).toArray().length > 0;
    if (!hasPrev && (await this.budgetExceeded(baseCommand, null, null, plan.sorted.length - 1))) {
      return { reason: "BUDGET_GUARD" };
    }
    type Saved = {
      row: TaskRow;
      key: string;
      deps: string[];
      paths: string[];
      workKind?: WorkKind;
    };
    const commitOutcome = await this.ctx.blockConcurrencyWhile(async () => {
      const prev = sql
        .exec<{ body: string; projected: number }>(
          "SELECT body,projected FROM dag_requests WHERE id=?",
          key,
        )
        .toArray()[0];
      let created: Saved[];
      if (prev) {
        created = JSON.parse(prev.body) as Saved[];
        const keyById = new Map(created.map((n) => [n.row.id, n.key]));
        const equal = (a: string[], b: string[]) =>
          JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
        if (
          created.length !== plan.sorted.length ||
          created.some((old) => {
            const wanted = plan.sorted.find((n) => n.key === old.key);
            return (
              !wanted ||
              wanted.work_kind !== old.workKind ||
              wanted.title !== old.row.title ||
              wanted.objective !== old.row.objective ||
              !equal(wanted.suggested_paths, old.paths) ||
              !equal(
                wanted.depends_on,
                old.deps.map((id) => keyById.get(id) ?? ""),
              )
            );
          })
        )
          return { ok: false as const, reason: "IDEMPOTENCY_MISMATCH" };
        return { ok: true as const, created, shouldProject: !prev.projected };
      }
      const at = new Date().toISOString();
      const ids = new Map(plan.sorted.map((n) => [n.key, createId("task")]));
      created = plan.sorted.map((n) => ({
        key: n.key,
        ...(n.work_kind ? { workKind: n.work_kind } : {}),
        paths: n.suggested_paths,
        deps: n.depends_on.map((k) => ids.get(k)!),
        row: {
          id: ids.get(n.key)!,
          title: n.title,
          objective: n.objective,
          creator_type: "employee",
          creator_id: input.employeeId,
          room_id: input.roomId,
          assignee_id: null,
          state: n.depends_on.length ? "BLOCKED" : "QUEUED",
          handoff_count: 0,
          human_review_required: 0,
          pause_reason: n.depends_on.length ? "DEPENDENCY_PENDING" : null,
          version: 1,
          created_at: at,
          updated_at: at,
          correlation_id: createId("corr"),
          completion_policy: "NONE",
        },
      }));
      this.ctx.storage.transactionSync(() => {
        for (const n of created) {
          this.insertTask(n.row);
          const cmd = { ...baseCommand, idempotencyKey: "dag_" + n.row.id, taskId: n.row.id };
          this.remember(cmd, n.row, "ALLOWED");
          this.stageEvent(cmd, null, n.row);
          sql.exec(
            "INSERT INTO dag_nodes (task_id,plan_id,node_key,work_kind) VALUES(?,?,?,?)",
            n.row.id,
            created[0]!.row.id,
            n.key,
            n.workKind ?? null,
          );
          for (const dep of n.deps)
            sql.exec(
              "INSERT INTO task_dependencies(task_id,depends_on) VALUES(?,?)",
              n.row.id,
              dep,
            );
        }
        sql.exec(
          "INSERT INTO dag_requests(id,body,projected) VALUES(?,?,0)",
          key,
          JSON.stringify(created),
        );
      });
      return { ok: true as const, created, shouldProject: true };
    });
    if (!commitOutcome.ok) return { reason: commitOutcome.reason };
    const { created, shouldProject } = commitOutcome;
    if (shouldProject) {
      const db = this.env.DB;
      const statements: D1PreparedStatement[] = [];
      for (const n of created) {
        const r = n.row;
        statements.push(
          db
            .prepare(
              "INSERT INTO tasks(id,org_id,title,objective,state,creator_type,creator_id,assignee_id,room_id,completion_policy,correlation_id,handoff_count,human_review_required,pause_reason,version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
            )
            .bind(
              r.id,
              input.orgId,
              r.title,
              r.objective,
              r.state,
              r.creator_type,
              r.creator_id,
              null,
              r.room_id,
              r.completion_policy,
              r.correlation_id,
              0,
              0,
              r.pause_reason,
              1,
              r.created_at,
              r.updated_at,
            ),
        );
      }
      const flat = JSON.stringify(created.flatMap((n) => n.deps.map((d) => [n.row.id, d])));
      statements.push(
        db
          .prepare(
            "INSERT OR IGNORE INTO task_dependencies(org_id,task_id,depends_on) SELECT ?,json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)",
          )
          .bind(input.orgId, flat),
      );
      const metadata = JSON.stringify(
        created.map((n) => [n.row.id, n.key, n.paths, n.workKind ?? null]),
      );
      statements.push(
        db
          .prepare(
            "INSERT OR IGNORE INTO task_plan_nodes(org_id,room_id,plan_id,task_id,node_key,suggested_paths_json,work_kind) SELECT ?,?,?,json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]') FROM json_each(?)",
          )
          .bind(input.orgId, input.roomId, created[0]!.row.id, metadata),
      );
      await db.batch(statements);
      await this.ensureOutboxAlarm();
      sql.exec("UPDATE dag_requests SET projected=1 WHERE id=?", key);
      await Promise.allSettled(
        created
          .filter((n) => n.deps.length === 0)
          .map(({ row }) =>
            this.notifyRoomTaskEvent(input.orgId, input.roomId, "task.updated", {
              task_id: row.id,
              room_id: input.roomId,
              state: "QUEUED",
              assignee_id: null,
              dag_update: true,
            }),
          ),
      );
    }
    return {
      reason: "ALLOWED",
      tasks: created.map((n) => ({ id: n.row.id, key: n.key, state: n.row.state })),
    };
  }

  private pendingParents(id: string): string[] {
    return this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT d.depends_on AS id FROM task_dependencies d LEFT JOIN tasks t ON t.id=d.depends_on WHERE d.task_id=? AND t.state IS NOT 'COMPLETED' AND NOT EXISTS (SELECT 1 FROM dag_waivers w WHERE w.task_id=d.task_id AND w.parent_id=d.depends_on) ORDER BY d.depends_on",
        id,
      )
      .toArray()
      .map((t) => t.id);
  }

  private isDagNode(id: string): boolean {
    return (
      this.ctx.storage.sql.exec("SELECT 1 FROM dag_nodes WHERE task_id=?", id).toArray().length > 0
    );
  }

  private async setGraphState(
    orgId: string,
    row: TaskRow,
    state: TaskState,
    reason: string | null,
  ): Promise<void> {
    if (row.state === state && row.pause_reason === reason) return;
    const next = {
      ...row,
      state,
      pause_reason: reason,
      version: row.version + 1,
      updated_at: new Date().toISOString(),
    };
    this.writeRow(next);
    try {
      await this.projectUpdate(orgId, next);
    } catch (e) {
      this.writeRow(row);
      throw e;
    }
    const data = {
      task_id: row.id,
      room_id: row.room_id,
      assignee_id: row.assignee_id,
      title: row.title,
      state,
      reason,
    };
    if (row.room_id)
      await this.notifyRoomTaskEvent(orgId, row.room_id, "task.updated", {
        ...data,
        dag_update: true,
      });
    if (row.assignee_id)
      await this.notifyAgentStream(
        orgId,
        row.assignee_id,
        state === "CANCELLED"
          ? "task.cancelled"
          : state === "QUEUED"
            ? "task.assigned"
            : "task.updated",
        data,
      );
  }

  private async releaseDependencies(orgId: string, row: TaskRow): Promise<void> {
    if (row.human_review_required) await this.setGraphState(orgId, row, "PAUSED", row.pause_reason);
    else await this.setGraphState(orgId, row, "QUEUED", null);
  }

  private async propagateDag(orgId: string, id: string, state: string): Promise<void> {
    if (!["COMPLETED", "FAILED", "CANCELLED"].includes(state)) return;
    const children = this.ctx.storage.sql
      .exec<{ task_id: string }>("SELECT task_id FROM task_dependencies WHERE depends_on=?", id)
      .toArray();
    for (const { task_id } of children) {
      // A concurrent assignment or second parent completion must see the latest child.
      await this.withTaskLock(task_id, async () => {
        const row = this.taskById(task_id);
        if (!row || row.state !== "BLOCKED") return;
        const pending = this.pendingParents(row.id);
        if (!pending.length) {
          await this.releaseDependencies(orgId, row);
        } else if (!row.human_review_required && state !== "COMPLETED" && pending.includes(id)) {
          await this.setGraphState(orgId, row, "BLOCKED", "UPSTREAM_FAILED");
        }
      });
    }
  }

  private async withTaskLocks<T>(taskIds: string[], fn: () => Promise<T>): Promise<T> {
    const uniqueSorted = [...new Set(taskIds.filter(Boolean))].sort();
    const acquireAt = (index: number): Promise<T> => {
      if (index >= uniqueSorted.length) {
        return fn();
      }
      return this.withTaskLock(uniqueSorted[index], () => acquireAt(index + 1));
    };
    return acquireAt(0);
  }

  async replaceDependency(input: {
    orgId: string;
    roomId: string;
    oldParentTaskId: string;
    newParentTaskId: string;
    additionalParentDeps?: string[];
  }): Promise<{
    decision: "ALLOW" | "DENY";
    reason: string;
    rewiredTaskIds: string[];
  }> {
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY", rewiredTaskIds: [] };
    }
    if (
      !isId(input.roomId, "room") ||
      !isId(input.oldParentTaskId, "task") ||
      !isId(input.newParentTaskId, "task") ||
      input.oldParentTaskId === input.newParentTaskId
    ) {
      return { decision: "DENY", reason: "INVALID_INPUT", rewiredTaskIds: [] };
    }
    const extraDepsRaw = input.additionalParentDeps ?? [];
    if (
      !Array.isArray(extraDepsRaw) ||
      extraDepsRaw.length > 64 ||
      extraDepsRaw.some((dep) => typeof dep !== "string" || !isId(dep, "task"))
    ) {
      return { decision: "DENY", reason: "INVALID_INPUT", rewiredTaskIds: [] };
    }
    const extraDeps = [...new Set(extraDepsRaw)].filter(
      (dep) => dep !== input.newParentTaskId && dep !== input.oldParentTaskId,
    );

    const candidateChildren = this.ctx.storage.sql
      .exec<{ task_id: string }>(
        "SELECT task_id FROM task_dependencies WHERE depends_on = ? ORDER BY task_id",
        input.oldParentTaskId,
      )
      .toArray()
      .map((r) => r.task_id);

    const lockTargets = [
      input.oldParentTaskId,
      input.newParentTaskId,
      ...extraDeps,
      ...candidateChildren,
    ];

    return this.withTaskLocks(lockTargets, async () => {
      const oldParent = this.taskById(input.oldParentTaskId);
      const newParent = this.taskById(input.newParentTaskId);
      if (
        !oldParent ||
        !newParent ||
        oldParent.room_id !== input.roomId ||
        newParent.room_id !== input.roomId
      ) {
        return { decision: "DENY", reason: "TENANT_BOUNDARY", rewiredTaskIds: [] };
      }

      for (const dep of extraDeps) {
        const parentTask = this.taskById(dep);
        if (!parentTask || parentTask.room_id !== input.roomId) {
          return { decision: "DENY", reason: "TENANT_BOUNDARY", rewiredTaskIds: [] };
        }
      }

      const lockedSet = new Set(candidateChildren);
      const currentChildIds = this.ctx.storage.sql
        .exec<{ task_id: string }>(
          "SELECT task_id FROM task_dependencies WHERE depends_on = ? ORDER BY task_id",
          input.oldParentTaskId,
        )
        .toArray()
        .map((r) => r.task_id)
        .filter((id) => id !== input.newParentTaskId && lockedSet.has(id));

      const eligibleChildren: TaskRow[] = [];
      for (const childId of currentChildIds) {
        const child = this.taskById(childId);
        if (
          child &&
          child.room_id === input.roomId &&
          ["BLOCKED", "PAUSED", "CREATED", "QUEUED"].includes(child.state)
        ) {
          eligibleChildren.push(child);
        }
      }

      const baseMap = this.dependencyMap();
      const proposedMap = new Map<string, string[]>();
      for (const [k, v] of baseMap.entries()) {
        proposedMap.set(k, [...v]);
      }
      if (extraDeps.length > 0) {
        const curNewDeps = new Set(proposedMap.get(input.newParentTaskId) ?? []);
        for (const dep of extraDeps) curNewDeps.add(dep);
        proposedMap.set(input.newParentTaskId, [...curNewDeps]);
      }
      for (const child of eligibleChildren) {
        const curDeps = (proposedMap.get(child.id) ?? []).filter(
          (d) => d !== input.oldParentTaskId,
        );
        if (!curDeps.includes(input.newParentTaskId)) {
          curDeps.push(input.newParentTaskId);
        }
        proposedMap.set(child.id, curDeps);
      }
      if (
        dependencyCycle(
          proposedMap,
          input.newParentTaskId,
          proposedMap.get(input.newParentTaskId) ?? [],
        ) ||
        eligibleChildren.some((child) =>
          dependencyCycle(proposedMap, child.id, proposedMap.get(child.id) ?? []),
        )
      ) {
        return { decision: "DENY", reason: "DEPENDENCY_CYCLE", rewiredTaskIds: [] };
      }

      const sql = this.ctx.storage.sql;
      const at = new Date().toISOString();
      const addedExtraDeps: string[] = [];
      const updatedTasksForD1: TaskRow[] = [];
      const rewiredIds: string[] = [];
      let undo: (() => void) | null = null;

      this.ctx.storage.transactionSync(() => {
        const prevTaskSnapshots = new Map<string, TaskRow>();
        let insertedDagNode = false;
        const hadNewDepSet = new Set<string>();
        const hadWaiverSet = new Set<string>();

        const oldDagNode = sql
          .exec<{ plan_id: string; node_key: string }>(
            "SELECT plan_id, node_key FROM dag_nodes WHERE task_id = ?",
            input.oldParentTaskId,
          )
          .toArray()[0];
        if (oldDagNode && !this.isDagNode(input.newParentTaskId)) {
          sql.exec(
            "INSERT INTO dag_nodes (task_id, plan_id, node_key, work_kind) VALUES (?, ?, ?, NULL)",
            input.newParentTaskId,
            oldDagNode.plan_id,
            oldDagNode.node_key,
          );
          insertedDagNode = true;
        }

        if (extraDeps.length > 0) {
          const existingNewDeps = new Set(
            sql
              .exec<{ depends_on: string }>(
                "SELECT depends_on FROM task_dependencies WHERE task_id = ?",
                input.newParentTaskId,
              )
              .toArray()
              .map((r) => r.depends_on),
          );
          for (const dep of extraDeps) {
            if (!existingNewDeps.has(dep)) {
              sql.exec(
                "INSERT INTO task_dependencies (task_id, depends_on) VALUES (?, ?)",
                input.newParentTaskId,
                dep,
              );
              addedExtraDeps.push(dep);
            }
          }
          const freshNewParent = this.taskById(input.newParentTaskId)!;
          const pendingNew = this.pendingParents(input.newParentTaskId);
          if (
            pendingNew.length > 0 &&
            (freshNewParent.state === "CREATED" || freshNewParent.state === "QUEUED")
          ) {
            const anyFailed = pendingNew.some((pid) =>
              ["FAILED", "CANCELLED"].includes(this.taskById(pid)?.state ?? ""),
            );
            const nextPause = freshNewParent.human_review_required
              ? freshNewParent.pause_reason
              : anyFailed
                ? "UPSTREAM_FAILED"
                : "DEPENDENCY_PENDING";
            prevTaskSnapshots.set(freshNewParent.id, freshNewParent);
            const nextNewParent: TaskRow = {
              ...freshNewParent,
              state: "BLOCKED",
              pause_reason: nextPause,
              version: freshNewParent.version + 1,
              updated_at: at,
            };
            this.writeRow(nextNewParent);
            updatedTasksForD1.push(nextNewParent);
          }
        }

        for (const child of eligibleChildren) {
          const freshChild = this.taskById(child.id);
          if (!freshChild) continue;
          const alreadyHadNewDep =
            sql
              .exec(
                "SELECT 1 FROM task_dependencies WHERE task_id = ? AND depends_on = ?",
                freshChild.id,
                input.newParentTaskId,
              )
              .toArray().length > 0;
          if (alreadyHadNewDep) hadNewDepSet.add(freshChild.id);

          const hadWaiver =
            sql
              .exec(
                "SELECT 1 FROM dag_waivers WHERE task_id = ? AND parent_id = ?",
                freshChild.id,
                input.oldParentTaskId,
              )
              .toArray().length > 0;
          if (hadWaiver) hadWaiverSet.add(freshChild.id);

          sql.exec(
            "DELETE FROM task_dependencies WHERE task_id = ? AND depends_on = ?",
            freshChild.id,
            input.oldParentTaskId,
          );
          sql.exec(
            "DELETE FROM dag_waivers WHERE task_id = ? AND parent_id = ?",
            freshChild.id,
            input.oldParentTaskId,
          );
          if (!alreadyHadNewDep) {
            sql.exec(
              "INSERT INTO task_dependencies (task_id, depends_on) VALUES (?, ?)",
              freshChild.id,
              input.newParentTaskId,
            );
          }
          rewiredIds.push(freshChild.id);

          const pending = this.pendingParents(freshChild.id);
          let nextState: TaskState = freshChild.state;
          let nextPauseReason: string | null = freshChild.pause_reason;

          if (pending.length > 0) {
            const anyFailed = pending.some((pid) =>
              ["FAILED", "CANCELLED"].includes(this.taskById(pid)?.state ?? ""),
            );
            nextState = "BLOCKED";
            nextPauseReason = freshChild.human_review_required
              ? freshChild.pause_reason
              : anyFailed
                ? "UPSTREAM_FAILED"
                : "DEPENDENCY_PENDING";
          } else if (freshChild.state === "BLOCKED") {
            nextState = freshChild.human_review_required ? "PAUSED" : "QUEUED";
            nextPauseReason = freshChild.human_review_required ? freshChild.pause_reason : null;
          }

          if (freshChild.state !== nextState || freshChild.pause_reason !== nextPauseReason) {
            prevTaskSnapshots.set(freshChild.id, freshChild);
            const updatedChild: TaskRow = {
              ...freshChild,
              state: nextState,
              pause_reason: nextPauseReason,
              version: freshChild.version + 1,
              updated_at: at,
            };
            this.writeRow(updatedChild);
            updatedTasksForD1.push(updatedChild);
          }
        }

        undo = () => {
          for (const prev of prevTaskSnapshots.values()) {
            this.writeRow(prev);
          }
          for (const childId of rewiredIds) {
            if (!hadNewDepSet.has(childId)) {
              sql.exec(
                "DELETE FROM task_dependencies WHERE task_id = ? AND depends_on = ?",
                childId,
                input.newParentTaskId,
              );
            }
            sql.exec(
              "INSERT OR IGNORE INTO task_dependencies (task_id, depends_on) VALUES (?, ?)",
              childId,
              input.oldParentTaskId,
            );
            if (hadWaiverSet.has(childId)) {
              sql.exec(
                "INSERT OR IGNORE INTO dag_waivers (task_id, parent_id) VALUES (?, ?)",
                childId,
                input.oldParentTaskId,
              );
            }
          }
          for (const dep of addedExtraDeps) {
            sql.exec(
              "DELETE FROM task_dependencies WHERE task_id = ? AND depends_on = ?",
              input.newParentTaskId,
              dep,
            );
          }
          if (insertedDagNode) {
            sql.exec("DELETE FROM dag_nodes WHERE task_id = ?", input.newParentTaskId);
          }
        };
      });

      const d1Statements: D1PreparedStatement[] = [];
      if (addedExtraDeps.length > 0) {
        d1Statements.push(
          this.env.DB.prepare(
            "INSERT OR IGNORE INTO task_dependencies (org_id, task_id, depends_on) SELECT ?, ?, value FROM json_each(?)",
          ).bind(input.orgId, input.newParentTaskId, JSON.stringify(addedExtraDeps)),
        );
      }
      if (rewiredIds.length > 0) {
        const rewiredJson = JSON.stringify(rewiredIds);
        d1Statements.push(
          this.env.DB.prepare(
            "DELETE FROM task_dependencies WHERE org_id = ? AND depends_on = ? AND task_id IN (SELECT value FROM json_each(?))",
          ).bind(input.orgId, input.oldParentTaskId, rewiredJson),
          this.env.DB.prepare(
            "DELETE FROM task_dependency_waivers WHERE org_id = ? AND parent_id = ? AND task_id IN (SELECT value FROM json_each(?))",
          ).bind(input.orgId, input.oldParentTaskId, rewiredJson),
          this.env.DB.prepare(
            "INSERT OR IGNORE INTO task_dependencies (org_id, task_id, depends_on) SELECT ?, value, ? FROM json_each(?)",
          ).bind(input.orgId, input.newParentTaskId, rewiredJson),
        );
      }
      for (const row of updatedTasksForD1) {
        d1Statements.push(
          this.env.DB.prepare(
            `UPDATE tasks
             SET state = ?, assignee_id = ?, handoff_count = ?, human_review_required = ?,
                 pause_reason = ?, completion_policy = ?, correlation_id = ?, version = ?, updated_at = ?
             WHERE org_id = ? AND id = ?`,
          ).bind(
            row.state,
            row.assignee_id,
            row.handoff_count,
            row.human_review_required,
            row.pause_reason,
            row.completion_policy,
            row.correlation_id,
            row.version,
            row.updated_at,
            input.orgId,
            row.id,
          ),
        );
      }

      if (d1Statements.length > 0) {
        try {
          await this.env.DB.batch(d1Statements);
        } catch (error) {
          this.ctx.storage.transactionSync(() => {
            undo?.();
          });
          throw error;
        }
      }

      for (const row of updatedTasksForD1) {
        if (row.room_id) {
          await this.notifyRoomTaskEvent(input.orgId, row.room_id, "task.updated", {
            task_id: row.id,
            room_id: row.room_id,
            assignee_id: row.assignee_id,
            title: row.title,
            state: row.state,
            reason: row.pause_reason,
            dag_update: true,
          });
        }
      }

      return {
        decision: "ALLOW",
        reason: "ALLOWED",
        rewiredTaskIds: rewiredIds,
      };
    });
  }

  async manageDag(input: {
    orgId: string;
    userId: string;
    taskId: string;
    action: "unblock" | "cancel-subtree";
    idempotencyKey: string;
  }): Promise<{ reason: string; affected?: string[]; blocked_by?: string[] }> {
    const row = this.taskById(input.taskId);
    if (this.bound()?.orgId !== input.orgId || !row || !this.isDagNode(row.id))
      return { reason: "NOT_FOUND" };
    if (!idempotencyKey(input.idempotencyKey)) return { reason: "INVALID_INPUT" };
    const auth = await this.env.ORGANIZATION.getByName(`org:${input.orgId}`).authorize({
      orgId: input.orgId,
      actorType: "human",
      actorId: input.userId,
      action: input.action === "unblock" ? "task.assign" : "task.cancel",
      resourceType: "task",
      resourceId: row.id,
    });
    if (auth.decision !== "ALLOW") return { reason: auth.reason };
    if (input.action === "unblock") {
      return this.withTaskLock(input.taskId, async () => {
        const row = this.taskById(input.taskId);
        if (!row) return { reason: "NOT_FOUND" };
        if (row.state === "QUEUED") return { reason: "ALLOWED", affected: [row.id] };
        if (row.state !== "BLOCKED") return { reason: "INVALID_TRANSITION" };
        const blockers = this.pendingParents(row.id);
        // A manager may explicitly waive terminal failed/cancelled parents, but never unfinished work.
        const remaining = blockers.filter(
          (id) => !["FAILED", "CANCELLED"].includes(this.taskById(id)?.state ?? ""),
        );
        if (remaining.length) return { reason: "DEPENDENCY_PENDING", blocked_by: remaining };
        if (blockers.length)
          await this.env.DB.batch(
            blockers.map((id) =>
              this.env.DB.prepare(
                "INSERT OR IGNORE INTO task_dependency_waivers(org_id,task_id,parent_id) VALUES(?,?,?)",
              ).bind(input.orgId, row.id, id),
            ),
          );
        for (const id of blockers)
          this.ctx.storage.sql.exec(
            "INSERT OR IGNORE INTO dag_waivers(task_id,parent_id) VALUES(?,?)",
            row.id,
            id,
          );
        await this.releaseDependencies(input.orgId, row);
        return { reason: "ALLOWED", affected: [row.id] };
      });
    }
    const ids = this.ctx.storage.sql
      .exec<{ id: string }>(
        "WITH RECURSIVE subtree(id) AS (SELECT ? UNION SELECT d.task_id FROM task_dependencies d JOIN subtree s ON s.id=d.depends_on JOIN dag_nodes n ON n.task_id=d.task_id) SELECT id FROM subtree",
        row.id,
      )
      .toArray()
      .map((x) => x.id);
    for (const id of ids) {
      await this.withTaskLock(id, async () => {
        const t = this.taskById(id);
        if (t && !["FAILED", "CANCELLED", "COMPLETED"].includes(t.state)) {
          await this.setGraphState(input.orgId, t, "CANCELLED", "SUBTREE_CANCELLED");
        }
      });
    }
    // Standalone children are outside the plan and keep their dependency edges.
    for (const id of ids) {
      if (this.taskById(id)?.state === "CANCELLED")
        await this.propagateDag(input.orgId, id, "CANCELLED");
    }
    return { reason: "ALLOWED", affected: ids };
  }

  async execute(command: TaskCommand): Promise<TaskResult> {
    const bound = this.bound();
    if (!bound || command.orgId !== bound.orgId) {
      return denied("TENANT_BOUNDARY");
    }
    if (!isTaskCommand(command.command) || !idempotencyKey(command.idempotencyKey)) {
      return denied("INVALID_INPUT");
    }
    if (command.actorType !== "human" && command.actorType !== "employee") {
      return denied("INVALID_INPUT");
    }
    if (command.actorType === "human" && !isId(command.actorId, "usr")) {
      return denied("TENANT_BOUNDARY");
    }
    if (command.actorType === "employee" && !isId(command.actorId, "emp")) {
      return denied("TENANT_BOUNDARY");
    }
    if (
      command.expectedRoomId !== undefined &&
      command.expectedRoomId !== null &&
      !isId(command.expectedRoomId, "room")
    ) {
      return denied("INVALID_INPUT");
    }
    if (
      command.completionPolicy !== undefined &&
      !isTaskCompletionPolicy(command.completionPolicy)
    ) {
      return denied("INVALID_INPUT");
    }
    if (command.command === "create") {
      const taskId = createId("task");
      // Hold the child lock through D1 insert so parent propagation cannot race it.
      return this.withTaskLock(taskId, () => this.create(command, taskId));
    }
    return this.withTaskLock(command.taskId, () => this.mutate(command));
  }

  async claim(input: {
    orgId: string;
    employeeId: string;
    taskId: string;
    idempotencyKey: string;
  }): Promise<TaskResult> {
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) {
      return denied("TENANT_BOUNDARY");
    }
    if (
      !isId(input.employeeId, "emp") ||
      !isId(input.taskId, "task") ||
      !idempotencyKey(input.idempotencyKey)
    ) {
      return denied("INVALID_INPUT");
    }
    return this.withTaskLock(input.taskId, async () => {
      const current = this.taskById(input.taskId);
      if (!current || !isTaskState(current.state)) {
        return denied("TENANT_BOUNDARY");
      }
      const assignCommand: TaskCommand = {
        orgId: input.orgId,
        actorType: "employee",
        actorId: input.employeeId,
        idempotencyKey: input.idempotencyKey,
        command: "assign",
        taskId: input.taskId,
        assigneeId: input.employeeId,
        title: null,
        objective: null,
        roomId: null,
        dependsOn: [],
      };
      const authorized = await this.authorize(assignCommand, "task.accept", current.id, null);
      if (authorized.decision === "DENY") {
        return denied(authorized.reason, current);
      }
      if (current.room_id) {
        const roomCheck = await this.checkRoomAuthority(
          input.orgId,
          current.room_id,
          input.employeeId,
        );
        if (!roomCheck.isMember) {
          return denied("NOT_MEMBER", current);
        }
        if (roomCheck.roomState === "paused") {
          return denied("ROOM_PAUSED", current);
        }
      }
      const pending = this.pendingParents(current.id);
      if (pending.length) return this.dependencyDenial(current, pending);
      const replay = this.replay(assignCommand);
      if (replay) {
        if (replay.decision === "ALLOW") {
          await this.publishStaged(assignCommand);
          const fresh = this.taskById(input.taskId);
          if (fresh) {
            return allowed(fresh, replay.reason, true);
          }
        }
        return replay;
      }
      if (
        (current.state !== "CREATED" && current.state !== "QUEUED") ||
        current.assignee_id !== null
      ) {
        return denied("INVALID_TRANSITION", current);
      }
      const assigned = await this.assign(assignCommand, current);
      if (assigned.decision !== "ALLOW" || assigned.state !== "QUEUED") {
        return assigned;
      }
      await this.publishStaged(assignCommand);
      const queued = this.taskById(current.id);
      if (!queued || queued.state !== "QUEUED") {
        return assigned;
      }
      const deliverKey = `${input.idempotencyKey.slice(0, 74)}_dlv`;
      const deliverCommand: TaskCommand = {
        orgId: input.orgId,
        actorType: "employee",
        actorId: input.employeeId,
        idempotencyKey: deliverKey,
        command: "deliver",
        taskId: current.id,
        assigneeId: null,
        title: null,
        objective: null,
        roomId: null,
        dependsOn: [],
      };
      const delivered = await this.deliver(deliverCommand, queued, "DELIVERED");
      if (delivered.decision !== "ALLOW") {
        return assigned;
      }
      return delivered;
    });
  }

  async recordAgentMessage(input: TaskAgentMessageInput): Promise<TaskResult> {
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) {
      return denied("TENANT_BOUNDARY");
    }
    if (
      !isId(input.employeeId, "emp") ||
      !isId(input.taskId, "task") ||
      (input.expectedRoomId !== null && !isId(input.expectedRoomId, "room")) ||
      !idempotencyKey(input.idempotencyKey)
    ) {
      return denied("INVALID_INPUT");
    }
    const current = this.taskById(input.taskId);
    if (!current) {
      return denied("TENANT_BOUNDARY");
    }
    if (current.room_id !== input.expectedRoomId) {
      return denied("ROOM_MISMATCH");
    }
    const command: TaskCommand = {
      orgId: input.orgId,
      actorType: "employee",
      actorId: input.employeeId,
      idempotencyKey: input.idempotencyKey,
      command: "submit",
      taskId: input.taskId,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
      expectedRoomId: input.expectedRoomId,
    };
    const authorized = await this.authorize(command, "task.accept", current.id, null);
    if (authorized.decision === "DENY") {
      return denied(authorized.reason, current);
    }
    if (current.assignee_id !== input.employeeId) {
      return denied("NOT_ASSIGNEE", current);
    }
    const existing = this.ctx.storage.sql
      .exec<TaskAgentMessageRow>(
        `SELECT task_id, accepted FROM task_agent_messages
         WHERE employee_id = ? AND idempotency_key = ?`,
        input.employeeId,
        input.idempotencyKey,
      )
      .toArray()[0];
    if (existing) {
      if (existing.task_id !== input.taskId) {
        return denied("IDEMPOTENCY_MISMATCH", current);
      }
      return existing.accepted === 1
        ? allowed(current, "ALLOWED", true)
        : { ...denied("BUDGET_GUARD", current), duplicate: true };
    }
    if (this.commandByKey(command)) {
      return denied("IDEMPOTENCY_MISMATCH", current);
    }
    if (["COMPLETED", "CANCELLED", "FAILED", "PAUSED", "BLOCKED"].includes(current.state)) {
      return denied(current.pause_reason ?? "TASK_NOT_ACTIVE", current);
    }

    const actionBudgetExceeded = await this.budgetExceeded(command, current, null);
    const latest = this.taskById(current.id);
    if (!latest) {
      return denied("TENANT_BOUNDARY");
    }
    if (latest.room_id !== input.expectedRoomId) {
      return denied("ROOM_MISMATCH");
    }
    if (latest.assignee_id !== input.employeeId) {
      return denied("NOT_ASSIGNEE", latest);
    }
    const latestMessage = this.ctx.storage.sql
      .exec<TaskAgentMessageRow>(
        `SELECT task_id, accepted FROM task_agent_messages
         WHERE employee_id = ? AND idempotency_key = ?`,
        input.employeeId,
        input.idempotencyKey,
      )
      .toArray()[0];
    if (latestMessage) {
      if (latestMessage.task_id !== input.taskId) {
        return denied("IDEMPOTENCY_MISMATCH", latest);
      }
      return latestMessage.accepted === 1
        ? allowed(latest, "ALLOWED", true)
        : { ...denied("BUDGET_GUARD", latest), duplicate: true };
    }
    if (actionBudgetExceeded) {
      return this.pauseForAgentMessageBudget(command, current);
    }
    const result = this.ctx.storage.transactionSync(() => {
      const fresh = this.taskById(input.taskId);
      if (!fresh) {
        return { kind: "denied" as const, reason: "TENANT_BOUNDARY", task: null };
      }
      if (fresh.room_id !== input.expectedRoomId) {
        return { kind: "denied" as const, reason: "ROOM_MISMATCH", task: fresh };
      }
      if (fresh.assignee_id !== input.employeeId) {
        return { kind: "denied" as const, reason: "NOT_ASSIGNEE", task: fresh };
      }
      if (["COMPLETED", "CANCELLED", "FAILED", "PAUSED", "BLOCKED"].includes(fresh.state)) {
        return {
          kind: "denied" as const,
          reason: fresh.pause_reason ?? "TASK_NOT_ACTIVE",
          task: fresh,
        };
      }
      const seen = this.ctx.storage.sql
        .exec<TaskAgentMessageRow>(
          `SELECT task_id, accepted FROM task_agent_messages
           WHERE employee_id = ? AND idempotency_key = ?`,
          input.employeeId,
          input.idempotencyKey,
        )
        .toArray()[0];
      if (seen) {
        return seen.task_id === input.taskId
          ? {
              kind: seen.accepted === 1 ? ("duplicate" as const) : ("budget" as const),
              task: fresh,
            }
          : { kind: "denied" as const, reason: "IDEMPOTENCY_MISMATCH", task: fresh };
      }
      const count =
        this.ctx.storage.sql
          .exec<{ n: number }>(
            `SELECT COUNT(*) AS n FROM task_agent_messages WHERE task_id = ? AND accepted = 1`,
            input.taskId,
          )
          .toArray()[0]?.n ?? 0;
      if (taskBudgetExceeded(count, this.budgets().maxAgentMessagesPerTask)) {
        return { kind: "budget" as const, task: fresh };
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO task_agent_messages (employee_id, idempotency_key, task_id, accepted, created_at)
         VALUES (?, ?, ?, 1, ?)`,
        input.employeeId,
        input.idempotencyKey,
        input.taskId,
        new Date().toISOString(),
      );
      return { kind: "allowed" as const, task: fresh };
    });
    if (result.kind === "denied") {
      return denied(result.reason, result.reason === "ROOM_MISMATCH" ? null : result.task);
    }
    if (result.kind === "duplicate") {
      return allowed(result.task, "ALLOWED", true);
    }
    if (result.kind === "budget") {
      return this.pauseForAgentMessageBudget(command, result.task);
    }
    return allowed(result.task, "ALLOWED", false);
  }

  async armPublishFault(times: number): Promise<{ armed: boolean }> {
    if (!this.testMode() || !Number.isInteger(times) || times < 0 || times > 8) {
      return { armed: false };
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO publish_fault (id, remaining) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET remaining = excluded.remaining`,
      times,
    );
    return { armed: true };
  }

  async armAckProjectionFault(times: number): Promise<{ armed: boolean }> {
    if (!this.testMode() || !Number.isInteger(times) || times < 0 || times > 8) {
      return { armed: false };
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO ack_projection_fault (id, remaining) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET remaining = excluded.remaining`,
      times,
    );
    return { armed: true };
  }

  async configureBudgetsForTest(values: Partial<TaskBudgets>): Promise<{ configured: boolean }> {
    if (
      !this.testMode() ||
      Object.values(values).some(
        (value) => !Number.isInteger(value) || value < 1 || value > 1_000_000,
      )
    ) {
      return { configured: false };
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO task_budget_config (id, values_json) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET values_json = excluded.values_json`,
      JSON.stringify(values),
    );
    return { configured: true };
  }

  async runAlarmForTest(): Promise<{ ran: boolean }> {
    if (!this.testMode()) {
      return { ran: false };
    }
    this.ctx.storage.sql.exec(
      `UPDATE event_outbox SET next_attempt_at = 0 WHERE status = 'pending'`,
    );
    this.ctx.storage.sql.exec(
      `UPDATE ack_projection_outbox SET next_attempt_at = 0 WHERE status = 'pending'`,
    );
    await this.alarm();
    return { ran: true };
  }

  async outboxStatusForTest(): Promise<{
    pendingEvents: number;
    sentEvents: number;
    failedEvents: number;
    pendingAcknowledgements: number;
    alarmAt: number | null;
  }> {
    if (!this.testMode()) {
      return {
        pendingEvents: 0,
        sentEvents: 0,
        failedEvents: 0,
        pendingAcknowledgements: 0,
        alarmAt: null,
      };
    }
    const result = this.ctx.storage.sql
      .exec<{
        pending_events: number;
        sent_events: number;
        failed_events: number;
        pending_acknowledgements: number;
      }>(
        `SELECT
          (SELECT COUNT(*) FROM event_outbox WHERE status = 'pending') AS pending_events,
          (SELECT COUNT(*) FROM event_outbox WHERE status = 'sent') AS sent_events,
          (SELECT COUNT(*) FROM event_outbox WHERE status = 'failed') AS failed_events,
          (SELECT COUNT(*) FROM ack_projection_outbox WHERE status = 'pending') AS pending_acknowledgements`,
      )
      .toArray()[0];
    return {
      pendingEvents: result?.pending_events ?? 0,
      sentEvents: result?.sent_events ?? 0,
      failedEvents: result?.failed_events ?? 0,
      pendingAcknowledgements: result?.pending_acknowledgements ?? 0,
      alarmAt: await this.ctx.storage.getAlarm(),
    };
  }

  async acquireLease(input: {
    orgId: string;
    employeeId: string;
    taskId: string;
    repo: string;
    paths: string[];
    ttlS?: number;
    idempotencyKey: string;
  }): Promise<LeaseResult> {
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY", lease: null, duplicate: false };
    }
    const repo = normalizeRepoSlug(input.repo);
    const ttlS = input.ttlS ?? DEFAULT_LEASE_TTL_S;
    if (
      !isId(input.employeeId, "emp") ||
      !isId(input.taskId, "task") ||
      !idempotencyKey(input.idempotencyKey) ||
      !isRepoSlug(repo) ||
      !Array.isArray(input.paths) ||
      input.paths.length < 1 ||
      input.paths.length > MAX_LEASE_PATHS ||
      !input.paths.every((p) => typeof p === "string" && isLeaseGlob(p)) ||
      !Number.isInteger(ttlS) ||
      ttlS < MIN_LEASE_TTL_S ||
      ttlS > MAX_LEASE_TTL_S
    ) {
      return { decision: "DENY", reason: "INVALID_INPUT", lease: null, duplicate: false };
    }
    const task = this.taskById(input.taskId);
    if (!task) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY", lease: null, duplicate: false };
    }
    const authz = await this.env.ORGANIZATION.getByName(`org:${input.orgId}`).authorize({
      orgId: input.orgId,
      actorType: "employee",
      actorId: input.employeeId,
      action: "task.accept",
      resourceType: "task",
      resourceId: input.taskId,
      writeRoomId: task.room_id,
      creatorId: null,
    });
    if (authz.decision === "DENY") {
      return { decision: "DENY", reason: authz.reason, lease: null, duplicate: false };
    }
    if (task.room_id) {
      const roomCheck = await this.checkRoomAuthority(input.orgId, task.room_id, input.employeeId);
      if (!roomCheck.isMember) {
        return { decision: "DENY", reason: "NOT_MEMBER", lease: null, duplicate: false };
      }
      if (roomCheck.roomState === "paused") {
        return { decision: "DENY", reason: "ROOM_PAUSED", lease: null, duplicate: false };
      }
    }
    const payloadHash = JSON.stringify({
      taskId: input.taskId,
      repo,
      paths: input.paths,
      ttlS,
    });
    const existingCmd = this.leaseCommandByKey(input.employeeId, input.idempotencyKey);
    if (existingCmd) {
      if (existingCmd.action !== "acquire" || existingCmd.payload_hash !== payloadHash) {
        return { decision: "DENY", reason: "IDEMPOTENCY_MISMATCH", lease: null, duplicate: false };
      }
      const cached = readJson(existingCmd.response_json) as LeaseResult | null;
      if (cached) {
        return { ...cached, duplicate: true };
      }
    }
    const nowMs = Date.now();
    const expiresAtMs = nowMs + ttlS * 1000;
    const leaseId = createId("lse");
    const pathsJson = JSON.stringify(input.paths);

    let outcome: LeaseResult = {
      decision: "DENY",
      reason: "INVALID_INPUT",
      lease: null,
      duplicate: false,
    };
    this.ctx.storage.transactionSync(() => {
      const again = this.leaseCommandByKey(input.employeeId, input.idempotencyKey);
      if (again) {
        if (again.action !== "acquire" || again.payload_hash !== payloadHash) {
          outcome = {
            decision: "DENY",
            reason: "IDEMPOTENCY_MISMATCH",
            lease: null,
            duplicate: false,
          };
          return;
        }
        const cached = readJson(again.response_json) as LeaseResult | null;
        if (cached) {
          outcome = { ...cached, duplicate: true };
          return;
        }
      }
      const activeRows = this.ctx.storage.sql
        .exec<LeaseRow>(
          `SELECT id, room_id, task_id, employee_id, repo, paths_json, status,
                  acquired_at_ms, expires_at_ms, released_at_ms
           FROM leases WHERE LOWER(repo) = ? AND status = 'active' AND expires_at_ms > ?`,
          repo,
          nowMs,
        )
        .toArray();
      const holders: LeaseHolder[] = [];
      for (const row of activeRows) {
        const existingPaths = parseStringArray(row.paths_json);
        if (globListsOverlap(input.paths, existingPaths)) {
          holders.push({
            employee_id: row.employee_id,
            task_id: row.task_id,
            paths: existingPaths,
            expires_at: new Date(row.expires_at_ms).toISOString(),
          });
        }
      }
      if (holders.length > 0) {
        outcome = {
          decision: "DENY",
          reason: "LEASE_CONFLICT",
          lease: null,
          holders,
          duplicate: false,
        };
        return;
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO leases (
          id, room_id, task_id, employee_id, repo, paths_json, status,
          acquired_at_ms, expires_at_ms, released_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`,
        leaseId,
        task.room_id,
        input.taskId,
        input.employeeId,
        repo,
        pathsJson,
        nowMs,
        expiresAtMs,
      );
      const record: LeaseRecord = {
        leaseId,
        roomId: task.room_id,
        taskId: input.taskId,
        employeeId: input.employeeId,
        repo,
        paths: [...input.paths],
        status: "active",
        acquiredAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(expiresAtMs).toISOString(),
        releasedAt: null,
      };
      outcome = { decision: "ALLOW", reason: "ALLOWED", lease: record, duplicate: false };
      this.ctx.storage.sql.exec(
        `INSERT INTO lease_commands (
          actor_id, idempotency_key, action, payload_hash, lease_id, decision, reason, response_json
        ) VALUES (?, ?, 'acquire', ?, ?, 'ALLOW', 'ALLOWED', ?)`,
        input.employeeId,
        input.idempotencyKey,
        payloadHash,
        leaseId,
        JSON.stringify(outcome),
      );
    });
    if (outcome.decision === "ALLOW" && outcome.lease && !outcome.duplicate) {
      await this.projectLeaseUpsert(input.orgId, outcome.lease);
      await this.ensureOutboxAlarm();
    }
    return outcome;
  }

  async renewLease(input: {
    orgId: string;
    employeeId: string;
    leaseId: string;
    ttlS?: number;
    idempotencyKey: string;
  }): Promise<LeaseResult> {
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY", lease: null, duplicate: false };
    }
    const ttlS = input.ttlS ?? DEFAULT_LEASE_TTL_S;
    if (
      !isId(input.employeeId, "emp") ||
      !isId(input.leaseId, "lse") ||
      !idempotencyKey(input.idempotencyKey) ||
      !Number.isInteger(ttlS) ||
      ttlS < MIN_LEASE_TTL_S ||
      ttlS > MAX_LEASE_TTL_S
    ) {
      return { decision: "DENY", reason: "INVALID_INPUT", lease: null, duplicate: false };
    }
    const authz = await this.env.ORGANIZATION.getByName(`org:${input.orgId}`).authorize({
      orgId: input.orgId,
      actorType: "employee",
      actorId: input.employeeId,
      action: "task.accept",
      resourceType: "task",
      resourceId: input.leaseId,
      writeRoomId: isV7GatewayEnabled(this.env)
        ? (this.leaseById(input.leaseId)?.room_id ?? null)
        : null,
      creatorId: null,
    });
    if (authz.decision === "DENY") {
      return { decision: "DENY", reason: authz.reason, lease: null, duplicate: false };
    }
    const payloadHash = JSON.stringify({ leaseId: input.leaseId, ttlS });
    const existingCmd = this.leaseCommandByKey(input.employeeId, input.idempotencyKey);
    if (existingCmd) {
      if (existingCmd.action !== "renew" || existingCmd.payload_hash !== payloadHash) {
        return { decision: "DENY", reason: "IDEMPOTENCY_MISMATCH", lease: null, duplicate: false };
      }
      const cached = readJson(existingCmd.response_json) as LeaseResult | null;
      if (cached) {
        return { ...cached, duplicate: true };
      }
    }
    const lease = this.leaseById(input.leaseId);
    if (!lease) {
      return { decision: "DENY", reason: "NOT_FOUND", lease: null, duplicate: false };
    }
    if (lease.employee_id !== input.employeeId) {
      return { decision: "DENY", reason: "NO_PERMISSION", lease: null, duplicate: false };
    }
    if (lease.room_id) {
      const roomCheck = await this.checkRoomAuthority(input.orgId, lease.room_id, input.employeeId);
      if (!roomCheck.isMember) {
        return { decision: "DENY", reason: "NOT_MEMBER", lease: null, duplicate: false };
      }
      if (roomCheck.roomState === "paused") {
        return { decision: "DENY", reason: "ROOM_PAUSED", lease: null, duplicate: false };
      }
    }
    const nowMs = Date.now();
    if (lease.status !== "active" || lease.expires_at_ms <= nowMs) {
      return { decision: "DENY", reason: "LEASE_EXPIRED", lease: null, duplicate: false };
    }
    const maxExpiresAtMs = lease.acquired_at_ms + MAX_LEASE_TOTAL_MS;
    const requestedExpiresAtMs = nowMs + ttlS * 1000;
    if (nowMs >= maxExpiresAtMs || requestedExpiresAtMs > maxExpiresAtMs) {
      return { decision: "DENY", reason: "LEASE_EXPIRED", lease: null, duplicate: false };
    }
    const normalizedRepo = normalizeRepoSlug(lease.repo);
    const updated: LeaseRecord = {
      leaseId: lease.id,
      roomId: lease.room_id,
      taskId: lease.task_id,
      employeeId: lease.employee_id,
      repo: normalizedRepo,
      paths: parseStringArray(lease.paths_json),
      status: "active",
      acquiredAt: new Date(lease.acquired_at_ms).toISOString(),
      expiresAt: new Date(requestedExpiresAtMs).toISOString(),
      releasedAt: null,
    };
    const outcomeBase: LeaseResult = {
      decision: "ALLOW",
      reason: "ALLOWED",
      lease: updated,
      duplicate: false,
    };
    let raceReason: "NOT_FOUND" | "LEASE_EXPIRED" | null = null;
    this.ctx.storage.transactionSync(() => {
      const freshLease = this.leaseById(input.leaseId);
      const txNowMs = Date.now();
      if (!freshLease) {
        raceReason = "NOT_FOUND";
        return;
      }
      const txMaxExpires = freshLease.acquired_at_ms + MAX_LEASE_TOTAL_MS;
      const txReqExpires = Math.max(requestedExpiresAtMs, txNowMs + ttlS * 1000);
      if (
        freshLease.status !== "active" ||
        freshLease.expires_at_ms <= txNowMs ||
        txNowMs >= txMaxExpires ||
        txReqExpires > txMaxExpires
      ) {
        raceReason = "LEASE_EXPIRED";
        return;
      }
      updated.expiresAt = new Date(txReqExpires).toISOString();
      this.ctx.storage.sql.exec(
        `UPDATE leases SET expires_at_ms = ?, expiring_notified_at_ms = NULL WHERE id = ? AND status = 'active'`,
        txReqExpires,
        lease.id,
      );
      this.ctx.storage.sql.exec(
        `INSERT INTO lease_commands (
          actor_id, idempotency_key, action, payload_hash, lease_id, decision, reason, response_json
        ) VALUES (?, ?, 'renew', ?, ?, 'ALLOW', 'ALLOWED', ?)`,
        input.employeeId,
        input.idempotencyKey,
        payloadHash,
        lease.id,
        JSON.stringify(outcomeBase),
      );
    });
    if (raceReason) {
      return { decision: "DENY", reason: raceReason, lease: null, duplicate: false };
    }
    await this.projectLeaseUpsert(input.orgId, updated);
    await this.ensureOutboxAlarm();
    return outcomeBase;
  }

  async releaseLease(input: {
    orgId: string;
    employeeId: string;
    leaseId: string;
    idempotencyKey: string;
  }): Promise<LeaseResult> {
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY", lease: null, duplicate: false };
    }
    if (
      !isId(input.employeeId, "emp") ||
      !isId(input.leaseId, "lse") ||
      !idempotencyKey(input.idempotencyKey)
    ) {
      return { decision: "DENY", reason: "INVALID_INPUT", lease: null, duplicate: false };
    }
    const authz = await this.env.ORGANIZATION.getByName(`org:${input.orgId}`).authorize({
      orgId: input.orgId,
      actorType: "employee",
      actorId: input.employeeId,
      action: "task.accept",
      resourceType: "task",
      resourceId: input.leaseId,
      writeRoomId: isV7GatewayEnabled(this.env)
        ? (this.leaseById(input.leaseId)?.room_id ?? null)
        : null,
      creatorId: null,
    });
    if (authz.decision === "DENY") {
      return { decision: "DENY", reason: authz.reason, lease: null, duplicate: false };
    }
    const payloadHash = JSON.stringify({ leaseId: input.leaseId });
    const existingCmd = this.leaseCommandByKey(input.employeeId, input.idempotencyKey);
    if (existingCmd) {
      if (existingCmd.action !== "release" || existingCmd.payload_hash !== payloadHash) {
        return { decision: "DENY", reason: "IDEMPOTENCY_MISMATCH", lease: null, duplicate: false };
      }
      const cached = readJson(existingCmd.response_json) as LeaseResult | null;
      if (cached) {
        return { ...cached, duplicate: true };
      }
    }
    const lease = this.leaseById(input.leaseId);
    if (!lease) {
      return { decision: "DENY", reason: "NOT_FOUND", lease: null, duplicate: false };
    }
    if (lease.employee_id !== input.employeeId) {
      return { decision: "DENY", reason: "NO_PERMISSION", lease: null, duplicate: false };
    }
    if (lease.status === "released") {
      return {
        decision: "ALLOW",
        reason: "ALLOWED",
        lease: leaseRowToRecord(lease),
        duplicate: true,
      };
    }
    const nowMs = Date.now();
    const released: LeaseRecord = {
      leaseId: lease.id,
      roomId: lease.room_id,
      taskId: lease.task_id,
      employeeId: lease.employee_id,
      repo: normalizeRepoSlug(lease.repo),
      paths: parseStringArray(lease.paths_json),
      status: "released",
      acquiredAt: new Date(lease.acquired_at_ms).toISOString(),
      expiresAt: new Date(lease.expires_at_ms).toISOString(),
      releasedAt: new Date(nowMs).toISOString(),
    };
    const outcome: LeaseResult = {
      decision: "ALLOW",
      reason: "ALLOWED",
      lease: released,
      duplicate: false,
    };
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `UPDATE leases SET status = 'released', released_at_ms = ? WHERE id = ?`,
        nowMs,
        lease.id,
      );
      this.ctx.storage.sql.exec(
        `INSERT INTO lease_commands (
          actor_id, idempotency_key, action, payload_hash, lease_id, decision, reason, response_json
        ) VALUES (?, ?, 'release', ?, ?, 'ALLOW', 'ALLOWED', ?)`,
        input.employeeId,
        input.idempotencyKey,
        payloadHash,
        lease.id,
        JSON.stringify(outcome),
      );
    });
    await this.projectLeaseUpsert(input.orgId, released);
    await this.ensureOutboxAlarm();
    return outcome;
  }

  async completeAfterGitHubMerge(input: {
    orgId: string;
    taskId: string;
    artifactId: string;
    repo: string;
    headSha: string;
    actorType: "human" | "employee";
    actorId: string;
  }): Promise<TaskResult> {
    const bound = this.bound();
    if (
      !bound ||
      input.orgId !== bound.orgId ||
      !isId(input.taskId, "task") ||
      !isId(input.artifactId, "art") ||
      !isRepoSlug(normalizeRepoSlug(input.repo)) ||
      !/^[0-9a-f]{40}$/i.test(input.headSha) ||
      !isId(input.actorId, input.actorType === "human" ? "usr" : "emp")
    ) {
      return denied("INVALID_INPUT");
    }
    return this.withTaskLock(input.taskId, async () => {
      const evidence = await this.env.DB.prepare(
        `SELECT 1 AS ok
         FROM artifacts a
         JOIN artifact_github_state g ON g.artifact_id = a.id AND g.org_id = a.org_id
         WHERE a.org_id = ? AND a.id = ? AND a.task_id = ?
           AND g.repo_full_name = ?
           AND g.head_sha = ? AND g.review_state = 'merged' AND g.ci_state = 'success'
           AND g.lease_check = 'ok' AND g.mergeable = 1
         LIMIT 1`,
      )
        .bind(
          input.orgId,
          input.artifactId,
          input.taskId,
          normalizeRepoSlug(input.repo),
          input.headSha,
        )
        .first<{ ok: number }>();
      if (!evidence) return denied("MERGE_EVIDENCE_REQUIRED");

      let current = this.taskById(input.taskId);
      if (!current) return denied("TENANT_BOUNDARY");
      if (
        input.actorType === "employee" &&
        current.room_id &&
        (await isRoomReadonly(this.env, input.orgId, current.room_id, input.actorId))
      )
        return denied("NO_PERMISSION", current);
      if (current.state === "COMPLETED") {
        await this.propagateDag(input.orgId, current.id, current.state);
        await this.releaseTaskLeasesAfterGitHubMerge(input.orgId, input.taskId, input.repo);
        return allowed(current, "ALLOWED", true);
      }
      if (current.state !== "REVIEW" && current.state !== "APPROVED") {
        return denied("INVALID_TRANSITION", current);
      }

      const pending = this.pendingParents(current.id);
      if (pending.length) return this.dependencyDenial(current, pending);
      const handoffRow = await this.env.DB.prepare(
        `SELECT artifact_version, sha256
         FROM typed_task_handoffs
         WHERE org_id = ? AND task_id = ? AND artifact_id = ? AND pr_head = ?
         ORDER BY task_version DESC
         LIMIT 1`,
      )
        .bind(input.orgId, input.taskId, input.artifactId, input.headSha)
        .first<{ artifact_version: number; sha256: string }>();
      const expectedHandoff: HandoffRef | undefined = handoffRow
        ? {
            artifact_id: input.artifactId,
            version: handoffRow.artifact_version,
            sha256: handoffRow.sha256,
          }
        : undefined;

      const commandFor = (command: "approve" | "complete"): TaskCommand => ({
        orgId: input.orgId,
        actorType: input.actorType,
        actorId: input.actorId,
        idempotencyKey: `ghmerge_${input.artifactId.slice(-12)}_${command}`,
        command,
        taskId: input.taskId,
        assigneeId: null,
        title: null,
        objective: null,
        roomId: null,
        dependsOn: [],
        ...(expectedHandoff ? { expectedHandoff } : {}),
      });

      if (current.state === "REVIEW") {
        const command = commandFor("approve");
        const approved = await this.transition(command, current, {
          state: "APPROVED",
          assigneeId: current.assignee_id,
          handoffCount: current.handoff_count,
          humanReviewRequired: current.human_review_required,
          pauseReason: current.pause_reason,
          reason: "ALLOWED",
        });
        if (approved.decision !== "ALLOW") return approved;
        await this.publishStaged(command);
        current = this.taskById(input.taskId);
        if (!current) return denied("TENANT_BOUNDARY");
      }

      const command = commandFor("complete");
      const completed = await this.transition(command, current, {
        state: "COMPLETED",
        assigneeId: current.assignee_id,
        handoffCount: current.handoff_count,
        humanReviewRequired: current.human_review_required,
        pauseReason: current.pause_reason,
        reason: "ALLOWED",
      });
      if (completed.decision === "ALLOW") {
        await this.publishStaged(command);
        await this.releaseTaskLeasesAfterGitHubMerge(input.orgId, input.taskId, input.repo);
        const finalRow = this.taskById(input.taskId) ?? current;
        if (finalRow.room_id) {
          await this.notifyRoomTaskEvent(input.orgId, finalRow.room_id, "task.updated", {
            task_id: finalRow.id,
            assignee_id: finalRow.assignee_id,
            title: finalRow.title,
            state: completed.state ?? "COMPLETED",
          });
        }
        await this.propagateDag(input.orgId, finalRow.id, completed.state ?? "COMPLETED");
        if (finalRow.assignee_id) {
          try {
            await this.env.AGENT.getByName(
              `agent:${input.orgId}:${finalRow.assignee_id}`,
            ).recordOutcome({
              orgId: input.orgId,
              employeeId: finalRow.assignee_id,
              eventKey: `task:${finalRow.id}:${finalRow.version}`,
              outcome: "success",
            });
          } catch {
            // Best-effort breaker metric update.
          }
          await this.notifyAgentStream(input.orgId, finalRow.assignee_id, "task.updated", {
            task_id: finalRow.id,
            room_id: finalRow.room_id,
            assignee_id: finalRow.assignee_id,
            title: finalRow.title,
            state: completed.state ?? "COMPLETED",
          });
        }
      }
      return completed;
    });
  }

  private async releaseAllActiveTaskLeases(orgId: string, taskId: string): Promise<void> {
    const nowMs = Date.now();
    const rows = this.ctx.storage.sql
      .exec<LeaseRow>(
        `SELECT id, room_id, task_id, employee_id, repo, paths_json, status,
                acquired_at_ms, expires_at_ms, released_at_ms
         FROM leases WHERE task_id = ? AND status = 'active'`,
        taskId,
      )
      .toArray();
    if (rows.length === 0) return;
    const released = rows.map((row): LeaseRecord => ({
      leaseId: row.id,
      roomId: row.room_id,
      taskId: row.task_id,
      employeeId: row.employee_id,
      repo: normalizeRepoSlug(row.repo),
      paths: parseStringArray(row.paths_json),
      status: "released",
      acquiredAt: new Date(row.acquired_at_ms).toISOString(),
      expiresAt: new Date(row.expires_at_ms).toISOString(),
      releasedAt: new Date(nowMs).toISOString(),
    }));
    this.ctx.storage.transactionSync(() => {
      for (const lease of released) {
        this.ctx.storage.sql.exec(
          `UPDATE leases SET status = 'released', released_at_ms = ?
           WHERE id = ? AND status = 'active'`,
          nowMs,
          lease.leaseId,
        );
      }
    });
    for (const lease of released) {
      await this.projectLeaseUpsert(orgId, lease);
    }
    await this.ensureOutboxAlarm();
  }

  private async releaseTaskLeasesAfterGitHubMerge(
    orgId: string,
    taskId: string,
    rawRepo: string,
  ): Promise<void> {
    const repo = normalizeRepoSlug(rawRepo);
    const nowMs = Date.now();
    const rows = this.ctx.storage.sql
      .exec<LeaseRow>(
        `SELECT id, room_id, task_id, employee_id, repo, paths_json, status,
                acquired_at_ms, expires_at_ms, released_at_ms
         FROM leases WHERE task_id = ? AND LOWER(repo) = ? AND status = 'active'`,
        taskId,
        repo,
      )
      .toArray();
    const released = rows.map((row): LeaseRecord => ({
      leaseId: row.id,
      roomId: row.room_id,
      taskId: row.task_id,
      employeeId: row.employee_id,
      repo: normalizeRepoSlug(row.repo),
      paths: parseStringArray(row.paths_json),
      status: "released",
      acquiredAt: new Date(row.acquired_at_ms).toISOString(),
      expiresAt: new Date(row.expires_at_ms).toISOString(),
      releasedAt: new Date(nowMs).toISOString(),
    }));
    this.ctx.storage.transactionSync(() => {
      for (const lease of released) {
        this.ctx.storage.sql.exec(
          `UPDATE leases SET status = 'released', released_at_ms = ?
           WHERE id = ? AND status = 'active'`,
          nowMs,
          lease.leaseId,
        );
      }
    });
    for (const lease of released) {
      await this.projectLeaseUpsert(orgId, lease);
    }
    if (released.length > 0) await this.ensureOutboxAlarm();
  }

  async listLeases(input: {
    orgId: string;
    employeeId: string;
    roomId?: string | null;
    repo?: string | null;
    onlyMine?: boolean;
  }): Promise<LeaseListResult> {
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId || !isId(input.employeeId, "emp")) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY", leases: [] };
    }
    if (input.roomId) {
      if (!isId(input.roomId, "room")) {
        return { decision: "DENY", reason: "INVALID_INPUT", leases: [] };
      }
      const roomCheck = await this.checkRoomAuthority(input.orgId, input.roomId, input.employeeId);
      if (!roomCheck.isMember) {
        return { decision: "DENY", reason: "NOT_MEMBER", leases: [] };
      }
    }
    const filterRepo = input.repo ? normalizeRepoSlug(input.repo) : null;
    if (filterRepo && !isRepoSlug(filterRepo)) {
      return { decision: "DENY", reason: "INVALID_INPUT", leases: [] };
    }
    const nowMs = Date.now();
    const rows = this.ctx.storage.sql
      .exec<LeaseRow>(
        `SELECT id, room_id, task_id, employee_id, repo, paths_json, status,
                acquired_at_ms, expires_at_ms, released_at_ms
         FROM leases
         WHERE status = 'active' AND expires_at_ms > ?
         ORDER BY acquired_at_ms DESC, id DESC`,
        nowMs,
      )
      .toArray();
    const filtered = rows.filter((row) => {
      if (input.roomId && row.room_id !== input.roomId) return false;
      if (filterRepo && normalizeRepoSlug(row.repo) !== filterRepo) return false;
      if (input.onlyMine && row.employee_id !== input.employeeId) return false;
      return true;
    });
    // An omitted room filter never grants organization-wide visibility to an employee.
    // Check canonical membership once per room rather than trusting a stale projection.
    const visibleRooms = new Set<string>();
    if (!input.roomId) {
      for (const room of new Set(filtered.map((row) => row.room_id))) {
        if (room && (await this.checkRoomAuthority(input.orgId, room, input.employeeId)).isMember)
          visibleRooms.add(room);
      }
    }
    return {
      decision: "ALLOW",
      reason: "ALLOWED",
      leases: filtered
        .filter((row) => input.roomId || (row.room_id && visibleRooms.has(row.room_id)))
        .map(leaseRowToRecord),
    };
  }

  async checkPathsCoveredByLease(input: {
    orgId: string;
    employeeId: string;
    taskId: string;
    repo: string;
    changedPaths: string[];
  }): Promise<LeaseCoverageResult> {
    const bound = this.bound();
    if (
      !bound ||
      input.orgId !== bound.orgId ||
      !isId(input.employeeId, "emp") ||
      !isId(input.taskId, "task")
    ) {
      return { decision: "DENY", reason: "TENANT_BOUNDARY", uncoveredPaths: [], holders: [] };
    }
    const repo = normalizeRepoSlug(input.repo);
    if (
      !isRepoSlug(repo) ||
      !Array.isArray(input.changedPaths) ||
      input.changedPaths.length < 1 ||
      !input.changedPaths.every((p) => typeof p === "string" && isChangedPath(p))
    ) {
      return { decision: "DENY", reason: "INVALID_INPUT", uncoveredPaths: [], holders: [] };
    }
    const nowMs = Date.now();
    const graceCutoffMs = nowMs - PR_LEASE_GRACE_MS;
    const qualifying = this.ctx.storage.sql
      .exec<LeaseRow>(
        `SELECT id, room_id, task_id, employee_id, repo, paths_json, status,
                acquired_at_ms, expires_at_ms, released_at_ms
         FROM leases
         WHERE employee_id = ? AND LOWER(repo) = ? AND task_id = ?
           AND status IN ('active', 'expired')
           AND expires_at_ms >= ?`,
        input.employeeId,
        repo,
        input.taskId,
        graceCutoffMs,
      )
      .toArray();
    const allGlobs: string[] = [];
    for (const row of qualifying) {
      allGlobs.push(...parseStringArray(row.paths_json));
    }
    const uncovered = input.changedPaths.filter((path) => !pathCoveredByGlobs(path, allGlobs));
    if (uncovered.length === 0) {
      return { decision: "ALLOW", reason: "ALLOWED", uncoveredPaths: [], holders: [] };
    }
    const activeRows = this.ctx.storage.sql
      .exec<LeaseRow>(
        `SELECT id, room_id, task_id, employee_id, repo, paths_json, status,
                acquired_at_ms, expires_at_ms, released_at_ms
         FROM leases WHERE LOWER(repo) = ? AND status = 'active' AND expires_at_ms > ?`,
        repo,
        nowMs,
      )
      .toArray();
    const holders: LeaseHolder[] = activeRows
      .filter((row) => globListsOverlap(uncovered, parseStringArray(row.paths_json)))
      .map((row) => ({
        employee_id: row.employee_id,
        task_id: row.task_id,
        paths: parseStringArray(row.paths_json),
        expires_at: new Date(row.expires_at_ms).toISOString(),
      }));
    return {
      decision: "DENY",
      reason: "LEASE_CONFLICT",
      uncoveredPaths: uncovered,
      holders,
    };
  }

  async checkActiveWorktreeLease(
    input: ActiveWorktreeLeaseCheckInput,
  ): Promise<ActiveWorktreeLeaseCheckResult> {
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) {
      return {
        decision: "DENY",
        reason: "TENANT_BOUNDARY",
        leaseStatus: "conflict",
        uncoveredPaths: [],
        holders: [],
      };
    }
    const repo = normalizeRepoSlug(input.repo);
    if (
      !isRepoSlug(repo) ||
      (input.actorType !== "human" && input.actorType !== "employee") ||
      typeof input.actorId !== "string" ||
      !input.actorId.trim() ||
      typeof input.employeeId !== "string" ||
      !input.employeeId.trim() ||
      (input.taskId !== null && !isId(input.taskId, "task")) ||
      !Array.isArray(input.targetPaths) ||
      !input.targetPaths.every((p) => typeof p === "string" && isChangedPath(p))
    ) {
      return {
        decision: "DENY",
        reason: "INVALID_INPUT",
        leaseStatus: "conflict",
        uncoveredPaths: [],
        holders: [],
      };
    }

    const nowMs = Date.now();
    // Query strictly currently active org-wide leases across ALL rooms (no PR_LEASE_GRACE_MS window).
    const activeRows = this.ctx.storage.sql
      .exec<LeaseRow>(
        `SELECT id, room_id, task_id, employee_id, repo, paths_json, status,
                acquired_at_ms, expires_at_ms, released_at_ms
         FROM leases
         WHERE LOWER(repo) = ? AND status = 'active' AND expires_at_ms > ?`,
        repo,
        nowMs,
      )
      .toArray();

    const toHolder = (row: LeaseRow): LeaseHolder => ({
      employee_id: row.employee_id,
      task_id: row.task_id,
      paths: parseStringArray(row.paths_json),
      expires_at: new Date(row.expires_at_ms).toISOString(),
    });

    const isEmployeeTarget = isId(input.employeeId, "emp");

    if (input.targetPaths.length === 0) {
      const otherActiveRows = activeRows.filter((row) => row.employee_id !== input.employeeId);
      if (otherActiveRows.length > 0) {
        return {
          decision: "DENY",
          reason: "LEASE_CONFLICT",
          leaseStatus: "conflict",
          uncoveredPaths: ["*"],
          holders: otherActiveRows.map(toHolder),
        };
      }
      if (isEmployeeTarget && input.taskId !== null) {
        return {
          decision: "DENY",
          reason: "TARGET_PATHS_REQUIRED",
          leaseStatus: "conflict",
          uncoveredPaths: ["*"],
          holders: [],
        };
      }
      return {
        decision: "ALLOW",
        reason: "ALLOWED",
        leaseStatus: "not_required",
        uncoveredPaths: [],
        holders: [],
      };
    }

    // 1. Any active org-wide lease held by a different employee_id blocks both human and agent runs.
    const conflictingOtherRows = activeRows.filter(
      (row) =>
        row.employee_id !== input.employeeId &&
        globListsOverlap(input.targetPaths, parseStringArray(row.paths_json)),
    );
    if (conflictingOtherRows.length > 0) {
      const conflictingPaths = input.targetPaths.filter((p) =>
        conflictingOtherRows.some((row) => globListsOverlap([p], parseStringArray(row.paths_json))),
      );
      return {
        decision: "DENY",
        reason: "LEASE_CONFLICT",
        leaseStatus: "conflict",
        uncoveredPaths: conflictingPaths.length > 0 ? conflictingPaths : [...input.targetPaths],
        holders: conflictingOtherRows.map(toHolder),
      };
    }

    // 2. Employee runs require every target path to be covered by a currently active lease.
    if (isEmployeeTarget) {
      const ownActiveRows = activeRows.filter(
        (row) =>
          row.employee_id === input.employeeId &&
          (input.taskId === null || row.task_id === input.taskId),
      );
      const coveredGlobs: string[] = [];
      for (const row of ownActiveRows) {
        coveredGlobs.push(...parseStringArray(row.paths_json));
      }
      const uncovered = input.targetPaths.filter((p) => !pathCoveredByGlobs(p, coveredGlobs));
      if (uncovered.length > 0) {
        const overlappingHolders = activeRows
          .filter((row) => globListsOverlap(uncovered, parseStringArray(row.paths_json)))
          .map(toHolder);
        return {
          decision: "DENY",
          reason: "LEASE_REQUIRED",
          leaseStatus: "conflict",
          uncoveredPaths: uncovered,
          holders: overlappingHolders,
        };
      }
      return {
        decision: "ALLOW",
        reason: "ALLOWED",
        leaseStatus: "verified",
        uncoveredPaths: [],
        holders: [],
      };
    }

    return {
      decision: "ALLOW",
      reason: "ALLOWED",
      leaseStatus: "not_required",
      uncoveredPaths: [],
      holders: [],
    };
  }

  async expireLeasesNowForTest(leaseId?: string): Promise<{ expired: number }> {
    if (!this.testMode()) {
      return { expired: 0 };
    }
    const pastMs = Date.now() - 1_000;
    if (leaseId) {
      this.ctx.storage.sql.exec(
        `UPDATE leases SET expires_at_ms = ? WHERE id = ? AND status = 'active'`,
        pastMs,
        leaseId,
      );
    } else {
      this.ctx.storage.sql.exec(
        `UPDATE leases SET expires_at_ms = ? WHERE status = 'active'`,
        pastMs,
      );
    }
    const before =
      this.ctx.storage.sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM leases WHERE status = 'active' AND expires_at_ms <= ?`,
          Date.now(),
        )
        .toArray()[0]?.n ?? 0;
    await this.alarm();
    return { expired: before };
  }

  async ageLeaseForTest(leaseId: string, ageMs: number): Promise<{ updated: boolean }> {
    if (!this.testMode() || !isId(leaseId, "lse") || !Number.isFinite(ageMs) || ageMs < 0) {
      return { updated: false };
    }
    this.ctx.storage.sql.exec(
      `UPDATE leases SET acquired_at_ms = acquired_at_ms - ? WHERE id = ?`,
      Math.floor(ageMs),
      leaseId,
    );
    return { updated: true };
  }

  async expireLeaseSoonForTest(
    leaseId: string,
    remainingMs = 30_000,
  ): Promise<{ notified: number }> {
    if (!this.testMode() || !isId(leaseId, "lse")) {
      return { notified: 0 };
    }
    const now = Date.now();
    const clamped = Math.max(5_000, Math.min(60_000, Math.floor(remainingMs)));
    this.ctx.storage.sql.exec(
      `UPDATE leases SET expires_at_ms = ?, expiring_notified_at_ms = NULL WHERE id = ? AND status = 'active'`,
      now + clamped,
      leaseId,
    );
    const notified = await this.notifyExpiringLeases(now);
    return { notified };
  }

  private async create(command: TaskCommand, taskId: string): Promise<TaskResult> {
    const decision = await this.authorize(command, "task.create", command.orgId, null);
    if (decision.decision === "DENY") {
      return denied(decision.reason);
    }
    if (command.actorType === "employee" && command.roomId && isId(command.roomId, "room")) {
      const roomCheck = await this.checkRoomAuthority(
        command.orgId,
        command.roomId,
        command.actorId,
      );
      if (roomCheck.roomState === "paused") {
        return denied("ROOM_PAUSED");
      }
    }
    const replay = this.replay(command);
    if (replay) {
      if (replay.decision === "ALLOW") {
        await this.publishStaged(command);
      }
      return replay;
    }
    const title = textField(command.title, 120, false);
    const objective = textField(command.objective, 2000, true);
    if (!title || !objective || !Array.isArray(command.dependsOn)) {
      return denied("INVALID_INPUT");
    }
    if (
      command.dependsOn.length > 8 ||
      new Set(command.dependsOn).size !== command.dependsOn.length
    ) {
      return denied("INVALID_INPUT");
    }
    for (const dep of command.dependsOn) {
      if (!isId(dep, "task")) {
        return denied("INVALID_INPUT");
      }
    }
    if (command.roomId !== null && !isId(command.roomId, "room")) {
      return denied("INVALID_INPUT");
    }
    if (command.roomId && !(await this.roomExists(command.orgId, command.roomId))) {
      return denied("TENANT_BOUNDARY");
    }
    const budgetExceeded = await this.budgetExceeded(command, null, null);
    // Read parents after the final await, in the same turn as inserting the edges.
    let blocker: string | null = null;
    for (const dep of command.dependsOn) {
      const parent = this.taskById(dep);
      if (!parent || parent.room_id !== command.roomId) return denied("TENANT_BOUNDARY");
      if (parent.state === "FAILED" || parent.state === "CANCELLED") blocker = "UPSTREAM_FAILED";
      else if (parent.state !== "COMPLETED") blocker ??= "DEPENDENCY_PENDING";
    }
    if (dependencyCycle(this.dependencyMap(), taskId, command.dependsOn)) {
      return denied("DEPENDENCY_CYCLE");
    }
    const completionPolicy = command.completionPolicy ?? "NONE";
    const at = new Date().toISOString();
    const row: TaskRow = {
      id: taskId,
      title,
      objective,
      state: blocker ? "BLOCKED" : budgetExceeded ? "PAUSED" : "CREATED",
      creator_type: command.actorType,
      creator_id: command.actorId,
      assignee_id: null,
      room_id: command.roomId,
      completion_policy: completionPolicy,
      correlation_id: createId("corr"),
      handoff_count: 0,
      human_review_required: budgetExceeded ? 1 : 0,
      pause_reason: budgetExceeded ? "BUDGET_GUARD" : blocker,
      version: 1,
      created_at: at,
      updated_at: at,
    };
    const deps = command.dependsOn;
    let undo: (() => void) | null = null;
    this.ctx.storage.transactionSync(() => {
      this.insertTask(row);
      for (const dep of deps) {
        this.ctx.storage.sql.exec(
          `INSERT INTO task_dependencies (task_id, depends_on) VALUES (?, ?)`,
          taskId,
          dep,
        );
      }
      this.remember(command, row, budgetExceeded ? "BUDGET_GUARD" : "ALLOWED");
      this.stageEvent(command, null, row);
      undo = () => {
        this.deleteOutbox(command);
        this.deleteCommand(command);
        this.ctx.storage.sql.exec(`DELETE FROM task_dependencies WHERE task_id = ?`, taskId);
        this.ctx.storage.sql.exec(`DELETE FROM tasks WHERE id = ?`, taskId);
      };
    });
    try {
      await this.ensureOutboxAlarm();
      await this.projectInsert(command.orgId, row, deps);
    } catch (error) {
      this.ctx.storage.transactionSync(() => {
        undo?.();
      });
      if (storageText(error).includes("TENANT_MISMATCH")) {
        return denied("TENANT_BOUNDARY");
      }
      throw error;
    }
    await this.publishStaged(command);
    return allowed(row, budgetExceeded ? "BUDGET_GUARD" : "ALLOWED", false);
  }

  private async mutate(command: TaskCommand): Promise<TaskResult> {
    if (!command.taskId || !isId(command.taskId, "task")) {
      return denied("TENANT_BOUNDARY");
    }
    const current = this.taskById(command.taskId);
    if (!current || !isTaskState(current.state)) {
      return denied("TENANT_BOUNDARY");
    }
    if (command.expectedRoomId !== undefined && current.room_id !== command.expectedRoomId) {
      return denied("ROOM_MISMATCH");
    }
    const decision = await this.authorize(
      command,
      this.permissionFor(command, current),
      current.id,
      command.command === "approve" ? current.creator_id : null,
    );
    if (decision.decision === "DENY") {
      return denied(decision.reason, current);
    }
    const typed = this.ctx.storage.sql
      .exec<{ work_kind: string | null }>(
        "SELECT work_kind FROM dag_nodes WHERE task_id=?",
        current.id,
      )
      .toArray()[0]?.work_kind;
    if (command.actorType === "employee" && current.room_id) {
      const roomCheck = await this.checkRoomAuthority(
        command.orgId,
        current.room_id,
        command.actorId,
      );
      if (typed && !roomCheck.isMember) return denied("NOT_MEMBER", current);
      if (roomCheck.roomState === "paused") {
        return denied("ROOM_PAUSED", current);
      }
    }
    if (typed && ["submit", "approve", "complete"].includes(command.command)) {
      if (
        command.command === "submit" &&
        (!isHandoffRef(command.submittedHandoff) ||
          !(["file", "github_pr"] as const).includes(command.submittedHandoff.kind))
      )
        return denied("HANDOFF_REQUIRED", current);
      if (command.command !== "submit" && command.actorType !== "human")
        return denied("NO_PERMISSION", current);
      if (command.command === "approve" && !isHandoffRef(command.expectedHandoff))
        return denied("HANDOFF_REQUIRED", current);
    }
    if (
      (command.command === "approve" || command.command === "complete") &&
      taskReviewEnabled(this.env.KUMIRO_V14_TASK_REVIEW)
    ) {
      const gate = decideReviewGate(
        this.taskReviews(current.id),
        current.assignee_id,
        requiredApprovals(this.env.KUMIRO_V14_TASK_REVIEW_REQUIRED),
      );
      if (!gate.allow) return denied(gate.reason, current);
    }
    if (command.command === "approve" || command.command === "complete") {
      const evidenceFailure = await this.completionEvidenceFailure(command, current);
      if (evidenceFailure) {
        return denied(evidenceFailure, current);
      }
    }
    if (command.requestedState === "QUEUED" || DEPENDENCY_COMMANDS.has(command.command)) {
      const pending = this.pendingParents(current.id);
      if (pending.length) {
        if (command.requestedState === "QUEUED") return denied("INVALID_TRANSITION", current);
        return this.dependencyDenial(current, pending);
      }
    }
    const replay = this.replay(command);
    if (replay) {
      if (replay.taskId !== current.id) return denied("IDEMPOTENCY_MISMATCH", current);
      if (typed && (command.command === "approve" || command.command === "submit")) {
        const ref =
          command.command === "approve" ? command.expectedHandoff : command.submittedHandoff;
        const receipt = await this.env.DB.prepare(
          "SELECT artifact_id,artifact_version AS version,sha256,kind FROM typed_task_handoffs WHERE org_id=? AND task_id=? AND " +
            (command.command === "approve" ? "approve_key=?" : "submit_key=?"),
        )
          .bind(command.orgId, current.id, command.idempotencyKey)
          .first<HandoffRef & { kind: string }>();
        if (
          !ref ||
          !receipt ||
          receipt.artifact_id !== ref.artifact_id ||
          receipt.version !== ref.version ||
          receipt.sha256 !== ref.sha256 ||
          (command.submittedHandoff && receipt.kind !== command.submittedHandoff.kind)
        )
          return denied("IDEMPOTENCY_MISMATCH", current);
      }
      if (replay.decision === "ALLOW") {
        await this.publishStaged(command);
        // A prior completion may have committed before its children were projected.
        await this.propagateDag(command.orgId, current.id, current.state);
        if (command.command === "ack" && replay.state === "ACKNOWLEDGED") {
          await this.projectAgentAcknowledgement(command.taskId);
        }
      }
      return replay;
    }
    if (command.command === "approve" && current.assignee_id === command.actorId) {
      return denied("NO_SELF_APPROVAL", current);
    }
    if (command.command === "resume" && command.actorType !== "human") {
      return denied("NO_PERMISSION", current);
    }
    if (command.command === "assign" && current.state === "PAUSED") {
      return denied("LOOP_GUARD", current);
    }
    const next = nextTaskState(current.state, command.command);
    if (!next) {
      return denied("INVALID_TRANSITION", current);
    }
    if (
      ASSIGNEE_COMMANDS.has(command.command) &&
      (command.actorType !== "employee" || current.assignee_id !== command.actorId)
    ) {
      return denied("NOT_ASSIGNEE", current);
    }
    if (command.command !== "assign" && (await this.budgetExceeded(command, current, null))) {
      const paused = await this.transition(command, current, {
        state: "PAUSED",
        assigneeId: current.assignee_id,
        handoffCount: current.handoff_count,
        humanReviewRequired: 1,
        pauseReason: "BUDGET_GUARD",
        reason: "BUDGET_GUARD",
      });
      if (paused.decision === "ALLOW" && !paused.duplicate) {
        await this.publishStaged(command);
      }
      return paused;
    }
    if (command.command === "deliver") {
      return this.deliver(command, current, next);
    }
    const retryChange =
      command.command === "fail" && taskRetryEnabled(this.env.KUMIRO_V14_TASK_RETRY)
        ? retryFailChange(current.handoff_count)
        : null;
    const result =
      command.command === "assign"
        ? await this.assign(command, current)
        : retryChange
          ? await this.transition(command, current, {
              state: retryChange.state,
              assigneeId: null,
              handoffCount: retryChange.count,
              humanReviewRequired: current.human_review_required,
              pauseReason: retryChange.reason,
              reason: "ALLOWED",
            })
          : await this.transition(command, current, {
              state: next,
              assigneeId: current.assignee_id,
              handoffCount: current.handoff_count,
              humanReviewRequired: command.command === "resume" ? 0 : current.human_review_required,
              pauseReason: command.command === "resume" ? null : current.pause_reason,
              reason: "ALLOWED",
            });
    if (result.decision === "ALLOW" && !result.duplicate) {
      await this.publishStaged(command);
      if (command.command === "ack" && result.state === "ACKNOWLEDGED") {
        await this.projectAgentAcknowledgement(current.id);
      }
      if (result.state && ["CANCELLED", "COMPLETED", "FAILED"].includes(result.state)) {
        await this.propagateDag(command.orgId, current.id, result.state);
        await this.releaseAllActiveTaskLeases(command.orgId, current.id);
      } else if (
        command.command === "assign" &&
        result.state === "QUEUED" &&
        current.assignee_id &&
        command.assigneeId &&
        current.assignee_id !== command.assigneeId
      ) {
        await this.releaseAllActiveTaskLeases(command.orgId, current.id);
      }
      if (current.room_id) {
        if (command.command === "assign" && result.state === "QUEUED" && command.assigneeId) {
          await this.notifyRoomTaskEvent(command.orgId, current.room_id, "task.assigned", {
            task_id: current.id,
            assignee_id: command.assigneeId,
            title: current.title,
            state: result.state,
          });
        } else if (result.state && ["CANCELLED", "COMPLETED", "FAILED"].includes(result.state)) {
          await this.notifyRoomTaskEvent(command.orgId, current.room_id, "task.updated", {
            task_id: current.id,
            assignee_id: current.assignee_id,
            title: current.title,
            state: result.state,
          });
        }
      }
      if (
        command.command === "assign" &&
        result.state === "QUEUED" &&
        current.assignee_id &&
        command.assigneeId &&
        current.assignee_id !== command.assigneeId
      ) {
        await this.notifyAgentStream(command.orgId, current.assignee_id, "task.cancelled", {
          task_id: current.id,
          room_id: current.room_id,
          assignee_id: command.assigneeId,
          title: current.title,
          state: result.state,
          reason: "REASSIGNED",
        });
      }
      if (retryChange) {
        await this.releaseAllActiveTaskLeases(command.orgId, current.id);
      }
      if (
        current.assignee_id &&
        (result.state === "FAILED" || result.state === "COMPLETED" || retryChange)
      ) {
        await this.env.AGENT.getByName(
          `agent:${command.orgId}:${current.assignee_id}`,
        ).recordOutcome({
          orgId: command.orgId,
          employeeId: current.assignee_id,
          eventKey: `task:${current.id}:${current.version + 1}`,
          outcome: result.state === "COMPLETED" ? "success" : "failure",
        });
      }
      const streamTarget = command.command === "assign" ? command.assigneeId : current.assignee_id;
      if (streamTarget && result.state) {
        const streamType =
          command.command === "assign" && result.state === "QUEUED"
            ? "task.assigned"
            : command.command === "cancel" && result.state === "CANCELLED"
              ? "task.cancelled"
              : "task.updated";
        await this.notifyAgentStream(command.orgId, streamTarget, streamType, {
          task_id: current.id,
          room_id: current.room_id,
          assignee_id: streamTarget,
          title: current.title,
          state: result.state,
        });
      }
    }
    return result;
  }

  private async notifyAgentStream(
    orgId: string,
    employeeId: string,
    type: "task.assigned" | "task.updated" | "task.cancelled" | "lease.expiring" | "lease.expired",
    data: Record<string, string | number | boolean | null>,
  ): Promise<void> {
    try {
      const review =
        type === "task.assigned" &&
        typeof data.task_id === "string" &&
        this.ctx.storage.sql
          .exec(
            "SELECT 1 FROM dag_nodes WHERE task_id=? AND node_key IN ('review','step_3_verify')",
            data.task_id,
          )
          .toArray().length > 0;
      await this.env.AGENT.getByName(`agent:${orgId}:${employeeId}`).pushStreamEvent({
        orgId,
        employeeId,
        type: review ? "review.requested" : type,
        data,
      });
    } catch {
      // Push notification is best-effort; canonical task state is already persisted.
    }
  }

  private async notifyRoomTaskEvent(
    orgId: string,
    roomId: string,
    type: string,
    data: Record<string, string | number | boolean | null>,
  ): Promise<void> {
    if (!this.env.ROOM) {
      return;
    }
    try {
      const stub = this.env.ROOM.getByName(
        `room:${orgId}:${roomId}`,
      ) as unknown as RoomAuthorityStub;
      await stub.emitSystemEvent({ orgId, roomId, type, data });
    } catch {
      // Room notification is best-effort; canonical task state is already persisted.
    }
  }

  private async assign(command: TaskCommand, current: TaskRow): Promise<TaskResult> {
    if (!command.assigneeId || !isId(command.assigneeId, "emp")) {
      return denied("INVALID_INPUT", current);
    }
    if (current.state === "BLOCKED" && current.human_review_required) {
      return denied(current.pause_reason ?? "LOOP_GUARD", current);
    }
    const next = nextTaskState(current.state, "assign");
    if (!next) {
      return denied("INVALID_TRANSITION", current);
    }
    const status = await this.employeeStatus(command.orgId, command.assigneeId);
    if (!status) {
      return denied("TENANT_BOUNDARY", current);
    }
    if (command.isHandoff === true && current.room_id !== null) {
      const targetCheck = await this.checkRoomAuthority(
        command.orgId,
        current.room_id,
        command.assigneeId,
      );
      if (!targetCheck.isMember) {
        return denied("NOT_MEMBER", current);
      }
    }
    const breaker = await this.env.AGENT.getByName(
      `agent:${command.orgId}:${command.assigneeId}`,
    ).recoveryState({ orgId: command.orgId, employeeId: command.assigneeId });
    if (breaker.cooldownUntil > Date.now()) return denied("AGENT_COOLDOWN", current);
    if (status === "suspended") {
      return denied("SUSPENDED_AGENT_DENY", current);
    }
    if (command.assigneeId === current.assignee_id) {
      if (current.state === next) {
        return allowed(current, "ALLOWED", false);
      }
      return this.transition(command, current, {
        state: next,
        assigneeId: current.assignee_id,
        handoffCount: current.handoff_count,
        humanReviewRequired: 0,
        pauseReason: null,
        reason: "ALLOWED",
      });
    }
    if (await this.activeTaskBudgetExceeded(command, current, command.assigneeId)) {
      return this.transition(command, current, {
        state: "PAUSED",
        assigneeId: command.assigneeId,
        handoffCount: current.handoff_count,
        humanReviewRequired: 1,
        pauseReason: "BUDGET_GUARD",
        reason: "BUDGET_GUARD",
      });
    }
    if (await this.budgetExceeded(command, current, command.assigneeId)) {
      return this.transition(command, current, {
        state: "PAUSED",
        assigneeId: current.assignee_id,
        handoffCount: current.handoff_count,
        humanReviewRequired: 1,
        pauseReason: "BUDGET_GUARD",
        reason: "BUDGET_GUARD",
      });
    }
    const handoff =
      current.assignee_id === null ? current.handoff_count : current.handoff_count + 1;
    if (current.assignee_id !== null && handoff > MAX_HANDOFFS) {
      return this.transition(command, current, {
        state: "PAUSED",
        assigneeId: current.assignee_id,
        handoffCount: current.handoff_count,
        humanReviewRequired: 1,
        pauseReason: "LOOP_GUARD",
        reason: "LOOP_GUARD",
      });
    }
    return this.transition(command, current, {
      state: next,
      assigneeId: command.assigneeId,
      handoffCount: handoff,
      humanReviewRequired: 0,
      pauseReason: next === "BLOCKED" ? current.pause_reason : null,
      reason: "ALLOWED",
    });
  }

  private async deliver(
    command: TaskCommand,
    current: TaskRow,
    next: TaskState,
  ): Promise<TaskResult> {
    if (!current.assignee_id) {
      return denied("INVALID_TRANSITION", current);
    }
    const body = JSON.stringify({
      task_id: current.id,
      objective: current.objective,
      requested_by: current.creator_id,
    });
    if (body.length > 4000) {
      return denied("INVALID_INPUT", current);
    }
    const result = await this.transition(command, current, {
      state: next,
      assigneeId: current.assignee_id,
      handoffCount: current.handoff_count,
      humanReviewRequired: current.human_review_required,
      pauseReason: current.pause_reason,
      reason: "ALLOWED",
    });
    if (result.decision === "DENY") {
      return result;
    }
    let inbox: { decision: "ALLOW" | "DENY"; reason: string };
    try {
      inbox = await this.env.AGENT.getByName(
        `agent:${command.orgId}:${current.assignee_id}`,
      ).enqueue({
        orgId: command.orgId,
        employeeId: current.assignee_id,
        type: "task",
        taskId: current.id,
        roomId: current.room_id,
        priority: 0,
        body,
        idempotencyKey: command.idempotencyKey,
      });
    } catch (error) {
      await this.revert(command, current);
      throw error;
    }
    if (inbox.decision === "DENY") {
      await this.revert(command, current);
      return denied(inbox.reason, current);
    }
    await this.publishStaged(command);
    if (current.assignee_id && result.state) {
      await this.notifyAgentStream(command.orgId, current.assignee_id, "task.updated", {
        task_id: current.id,
        room_id: current.room_id,
        assignee_id: current.assignee_id,
        title: current.title,
        state: result.state,
      });
    }
    return result;
  }

  private async transition(
    command: TaskCommand,
    before: TaskRow,
    change: Change,
  ): Promise<TaskResult> {
    const applied: { row: TaskRow | null; undo: (() => void) | null } = { row: null, undo: null };
    const at = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      const fresh = this.taskById(before.id);
      if (!fresh || fresh.version !== before.version) {
        return;
      }
      const row: TaskRow = {
        ...fresh,
        // A budget/loop guard still requires review after the dependencies clear.
        state: change.state === "PAUSED" && fresh.state === "BLOCKED" ? "BLOCKED" : change.state,
        assignee_id: change.assigneeId,
        handoff_count: change.handoffCount,
        human_review_required: change.humanReviewRequired,
        pause_reason: change.pauseReason,
        version: fresh.version + 1,
        updated_at: at,
      };
      this.writeRow(row);
      this.remember(command, row, change.reason);
      this.stageEvent(command, fresh, row);
      if (command.command === "ack" && row.state === "ACKNOWLEDGED" && row.assignee_id) {
        this.stageAgentAcknowledgement(command, row);
      }
      applied.row = row;
      applied.undo = () => {
        this.writeRow(fresh);
        this.deleteOutbox(command);
        this.deleteAgentAcknowledgement(row.id);
        this.deleteCommand(command);
      };
    });
    const row = applied.row;
    if (!row) {
      return denied("INVALID_TRANSITION", this.taskById(before.id) ?? before);
    }
    try {
      await this.ensureOutboxAlarm();
      await this.projectUpdate(
        command.orgId,
        row,
        change.reason === "ALLOWED" ? command : undefined,
      );
    } catch (error) {
      this.ctx.storage.transactionSync(() => {
        applied.undo?.();
      });
      if (storageText(error).includes("HANDOFF_EVIDENCE_INVALID"))
        return denied("HANDOFF_EVIDENCE_INVALID", before);
      if (storageText(error).includes("TENANT_MISMATCH")) {
        return denied("TENANT_BOUNDARY", before);
      }
      throw error;
    }
    return allowed(row, change.reason, false);
  }

  private async revert(command: TaskCommand, before: TaskRow): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.writeRow(before);
      this.deleteOutbox(command);
      this.deleteCommand(command);
    });
    await this.projectUpdate(command.orgId, before, undefined, { force: true });
  }

  private permissionFor(command: TaskCommand, task: TaskRow): string {
    if (
      command.command === "fail" &&
      command.actorType === "employee" &&
      task.assignee_id === command.actorId
    ) {
      return "task.accept";
    }
    if (
      command.command === "assign" &&
      command.isHandoff === true &&
      command.actorType === "employee" &&
      task.assignee_id === command.actorId &&
      command.assigneeId !== null &&
      command.assigneeId !== command.actorId
    ) {
      return "task.accept";
    }
    return PERMISSION[command.command];
  }

  private async authorize(
    command: TaskCommand,
    action: string,
    resourceId: string,
    creatorId: string | null,
    resourceType = "task",
  ): Promise<{ decision: "ALLOW" | "DENY"; reason: string }> {
    const decision = await this.env.ORGANIZATION.getByName(`org:${command.orgId}`).authorize({
      orgId: command.orgId,
      actorType: command.actorType,
      actorId: command.actorId,
      action,
      resourceType,
      resourceId,
      writeRoomId:
        isV7GatewayEnabled(this.env) && command.command !== "create" && command.taskId
          ? this.taskById(command.taskId)?.room_id
          : command.roomId,
      creatorId,
    });
    return { decision: decision.decision, reason: decision.reason };
  }

  private dependencyDenial(task: TaskRow, pending: string[]): TaskResult {
    // Keep the legacy task_claim error contract for standalone tasks.
    const reason = this.isDagNode(task.id) ? "DEPENDENCY_PENDING" : "DEPENDENCY_NOT_COMPLETED";
    return { ...denied(reason, task), blockedBy: pending };
  }

  private dependencyMap(): Map<string, readonly string[]> {
    const rows = this.ctx.storage.sql
      .exec<{ task_id: string; depends_on: string }>(
        `SELECT task_id, depends_on FROM task_dependencies`,
      )
      .toArray();
    const map = new Map<string, string[]>();
    for (const row of rows) {
      const list = map.get(row.task_id) ?? [];
      list.push(row.depends_on);
      map.set(row.task_id, list);
    }
    return map;
  }

  private replay(command: TaskCommand): TaskResult | null {
    const row = this.commandByKey(command);
    if (!row) {
      return null;
    }
    if (row.command_name !== command.command) {
      return denied("IDEMPOTENCY_MISMATCH");
    }
    // Old receipts may predate the dependency repair. Keep their audit history intact.
    if (
      row.decision === "ALLOW" &&
      (command.command === "create" || command.command === "assign")
    ) {
      const current = this.taskById(row.task_id);
      if (current?.state === "BLOCKED") return allowed(current, row.reason, true);
    }
    return {
      decision: row.decision === "ALLOW" ? "ALLOW" : "DENY",
      reason: row.reason,
      taskId: row.task_id,
      state: row.state,
      duplicate: true,
      handoffCount: row.handoff_count,
      humanReviewRequired: row.human_review_required === 1,
      pauseReason: row.pause_reason,
    };
  }

  private bound(): { orgId: string } | null {
    const name = this.ctx.id.name;
    if (!name?.startsWith("tasks:")) {
      return null;
    }
    const orgId = name.slice("tasks:".length);
    if (!isId(orgId, "org")) {
      return null;
    }
    return { orgId };
  }

  private async employeeStatus(
    orgId: string,
    employeeId: string,
  ): Promise<"active" | "suspended" | null> {
    const res = await this.env.ORGANIZATION.getByName(`org:${orgId}`).employeeStatus({
      orgId,
      employeeId,
    });
    if (res.decision !== "ALLOW") {
      return null;
    }
    return res.status;
  }

  private async checkRoomAuthority(
    orgId: string,
    roomId: string,
    employeeId: string,
  ): Promise<{ isMember: boolean; roomState: "active" | "paused" }> {
    if (!this.env.ROOM) {
      return { isMember: false, roomState: "active" };
    }
    const stub = this.env.ROOM.getByName(`room:${orgId}:${roomId}`) as unknown as RoomAuthorityStub;
    const res = await stub.isMember({ orgId, roomId, employeeId });
    return {
      isMember: res.decision === "ALLOW" && res.isMember,
      roomState: res.roomState,
    };
  }

  async purgeRoomTasks(orgId: string, roomId: string, cutoff: number) {
    if (
      !isV7GatewayEnabled(this.env) ||
      this.bound()?.orgId !== orgId ||
      !(await this.env.DB.prepare(
        "SELECT 1 FROM claimed_room_purges WHERE org_id=? AND room_id=? AND started_ms<=?+2592000000",
      )
        .bind(orgId, roomId, cutoff)
        .first())
    )
      return false;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM dag_requests WHERE json_extract(id,'$[1]')=?", roomId);
      sql.exec(
        "DELETE FROM lease_commands WHERE lease_id IN (SELECT id FROM leases WHERE room_id=?)",
        roomId,
      );
      sql.exec("DELETE FROM leases WHERE room_id=?", roomId);
      sql.exec("DELETE FROM event_outbox WHERE json_extract(body,'$.room_id')=?", roomId);
      for (const table of [
        "dag_nodes",
        "dag_waivers",
        "task_dependencies",
        "task_commands",
        "ack_projection_outbox",
        "task_handoff_checklists",
        "task_budgets",
        "task_reviews",
        "task_agent_messages",
      ])
        sql.exec(
          `DELETE FROM ${table} WHERE task_id IN (SELECT id FROM tasks WHERE room_id=?)`,
          roomId,
        );
      sql.exec(
        "DELETE FROM task_dependencies WHERE depends_on IN (SELECT id FROM tasks WHERE room_id=?)",
        roomId,
      );
      sql.exec(
        "DELETE FROM dag_waivers WHERE parent_id IN (SELECT id FROM tasks WHERE room_id=?)",
        roomId,
      );
      sql.exec("DELETE FROM tasks WHERE room_id=?", roomId);
    });
    return true;
  }

  private async roomExists(orgId: string, roomId: string): Promise<boolean> {
    const row = await this.env.DB.prepare(
      `SELECT id FROM rooms WHERE org_id = ? AND id = ? AND status = 'active'`,
    )
      .bind(orgId, roomId)
      .first<{ id: string }>();
    return row !== null;
  }

  private budgets(): TaskBudgets {
    const testValues = this.ctx.storage.sql
      .exec<{ values_json: string }>(`SELECT values_json FROM task_budget_config WHERE id = 1`)
      .toArray()[0];
    const fromTest = testValues ? readJson(testValues.values_json) : null;
    return {
      ...DEFAULT_TASK_BUDGETS,
      ...this.env.TASK_BUDGETS,
      ...(fromTest && typeof fromTest === "object" ? fromTest : {}),
    } as TaskBudgets;
  }

  private async budgetExceeded(
    command: TaskCommand,
    task: TaskRow | null,
    assigneeId: string | null,
    additionalActions = 0,
  ): Promise<boolean> {
    // D1 events are org-wide; local TaskDO rows include actions not yet projected.
    const budgets = this.budgets();
    const now = new Date();
    const dayStart = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
    const localTaskActions =
      this.ctx.storage.sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM task_commands WHERE created_at >= ?`,
          dayStart,
        )
        .toArray()[0]?.n ?? 0;
    const localAgentMessages =
      this.ctx.storage.sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM task_agent_messages WHERE accepted = 1 AND created_at >= ?`,
          dayStart,
        )
        .toArray()[0]?.n ?? 0;
    const localTaskActorActions =
      command.actorType === "employee"
        ? (this.ctx.storage.sql
            .exec<{ n: number }>(
              `SELECT COUNT(*) AS n FROM task_commands
               WHERE actor_type = 'employee' AND actor_id = ? AND created_at >= ?`,
              command.actorId,
              dayStart,
            )
            .toArray()[0]?.n ?? 0)
        : 0;
    const localAgentActorMessages =
      command.actorType === "employee"
        ? (this.ctx.storage.sql
            .exec<{ n: number }>(
              `SELECT COUNT(*) AS n FROM task_agent_messages
               WHERE accepted = 1 AND employee_id = ? AND created_at >= ?`,
              command.actorId,
              dayStart,
            )
            .toArray()[0]?.n ?? 0)
        : 0;
    const projected = await this.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM domain_events WHERE org_id = ? AND occurred_at >= ?`,
    )
      .bind(command.orgId, dayStart)
      .first<{ n: number }>();
    const projectedActor =
      command.actorType === "employee"
        ? await this.env.DB.prepare(
            `SELECT COUNT(*) AS n FROM domain_events
             WHERE org_id = ? AND actor_type = 'employee' AND actor_id = ? AND occurred_at >= ?`,
          )
            .bind(command.orgId, command.actorId, dayStart)
            .first<{ n: number }>()
        : null;
    if (
      task &&
      command.command === "start" &&
      this.countTaskCommands(task.id, "start") > budgets.maxTaskRetries
    ) {
      return true;
    }
    return (
      taskBudgetExceeded(
        Math.max(localTaskActions, projected?.n ?? 0) + localAgentMessages + additionalActions,
        budgets.orgDailyActionBudget,
      ) ||
      taskBudgetExceeded(
        Math.max(localTaskActorActions, projectedActor?.n ?? 0) +
          localAgentActorMessages +
          additionalActions,
        budgets.agentActionBudget,
      ) ||
      (assigneeId !== null && (await this.activeTaskBudgetExceeded(command, task, assigneeId)))
    );
  }

  private async activeTaskBudgetExceeded(
    command: TaskCommand,
    task: TaskRow | null,
    assigneeId: string,
  ): Promise<boolean> {
    const active =
      this.ctx.storage.sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM tasks
         WHERE assignee_id = ? AND state NOT IN ('COMPLETED', 'CANCELLED', 'FAILED')
           AND id != ?`,
          assigneeId,
          task?.id ?? "",
        )
        .toArray()[0]?.n ?? 0;
    return taskBudgetExceeded(active, this.budgets().maxActiveTasksPerAgent);
  }

  private countTaskCommands(taskId: string, commandName: string): number {
    return (
      this.ctx.storage.sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM task_commands WHERE task_id = ? AND command_name = ?`,
          taskId,
          commandName,
        )
        .toArray()[0]?.n ?? 0
    );
  }

  private async pauseForAgentMessageBudget(
    command: TaskCommand,
    before: TaskRow,
  ): Promise<TaskResult> {
    if (before.state === "PAUSED") {
      return denied("BUDGET_GUARD", before);
    }
    const at = new Date().toISOString();
    const row: TaskRow = {
      ...before,
      state: "PAUSED",
      human_review_required: 1,
      pause_reason: "BUDGET_GUARD",
      version: before.version + 1,
      updated_at: at,
    };
    const applied = this.ctx.storage.transactionSync(() => {
      const fresh = this.taskById(before.id);
      if (
        !fresh ||
        fresh.version !== before.version ||
        fresh.room_id !== command.expectedRoomId ||
        fresh.assignee_id !== command.actorId ||
        ["COMPLETED", "CANCELLED", "FAILED", "PAUSED", "BLOCKED"].includes(fresh.state)
      ) {
        return false;
      }
      this.writeRow(row);
      this.ctx.storage.sql.exec(
        `INSERT INTO task_agent_messages (employee_id, idempotency_key, task_id, accepted, created_at)
         VALUES (?, ?, ?, 0, ?)`,
        command.actorId,
        command.idempotencyKey,
        command.taskId,
        at,
      );
      this.stageEvent(command, fresh, row);
      return true;
    });
    if (!applied) {
      return denied("INVALID_TRANSITION", this.taskById(before.id) ?? before);
    }
    try {
      await this.ensureOutboxAlarm();
      await this.projectUpdate(command.orgId, row);
    } catch (error) {
      this.ctx.storage.transactionSync(() => {
        this.writeRow(before);
        this.deleteOutbox(command);
        this.ctx.storage.sql.exec(
          `DELETE FROM task_agent_messages WHERE employee_id = ? AND idempotency_key = ?`,
          command.actorId,
          command.idempotencyKey,
        );
      });
      if (storageText(error).includes("TENANT_MISMATCH")) {
        return denied("TENANT_BOUNDARY", before);
      }
      throw error;
    }
    await this.publishStaged(command);
    return denied("BUDGET_GUARD", row);
  }

  private async completionEvidenceFailure(
    command: TaskCommand,
    task: TaskRow,
  ): Promise<string | null> {
    if (task.completion_policy === "NONE") {
      return null;
    }
    const approvals =
      task.completion_policy === "ARTIFACT_APPROVED"
        ? `EXISTS (
             SELECT 1 FROM approvals
             WHERE approvals.org_id = artifacts.org_id
               AND approvals.artifact_id = artifacts.id
               AND approvals.artifact_version = artifacts.canonical_version
               AND approvals.kind = 'final' AND approvals.decision = 'PASS'
           )`
        : task.completion_policy === "HUMAN_FINAL"
          ? `EXISTS (
             SELECT 1 FROM approvals
             WHERE approvals.org_id = artifacts.org_id
               AND approvals.artifact_id = artifacts.id
               AND approvals.artifact_version = artifacts.canonical_version
               AND approvals.kind = 'final' AND approvals.decision = 'PASS'
               AND approvals.actor_type = 'human'
           ) AND EXISTS (
             SELECT 1 FROM workflow_runs AS runs
             WHERE runs.org_id = artifacts.org_id
               AND runs.task_id = artifacts.task_id
               AND runs.artifact_id = artifacts.id
               AND COALESCE(runs.completed_artifact_version, runs.artifact_version) = artifacts.canonical_version
               AND runs.status = 'complete'
           )`
          : `EXISTS (
             SELECT 1 FROM reviews
             WHERE reviews.org_id = artifacts.org_id
               AND reviews.artifact_id = artifacts.id
               AND reviews.artifact_version = artifacts.canonical_version
               AND reviews.result = 'PASS'
           ) AND EXISTS (
             SELECT 1 FROM approvals
             WHERE approvals.org_id = artifacts.org_id
               AND approvals.artifact_id = artifacts.id
               AND approvals.artifact_version = artifacts.canonical_version
               AND approvals.kind = 'security' AND approvals.decision = 'PASS'
           )`;
    const evidence = await this.env.DB.prepare(
      `SELECT artifacts.id, artifacts.creator_id FROM artifacts
       INNER JOIN artifact_versions ON artifact_versions.org_id = artifacts.org_id
        AND artifact_versions.artifact_id = artifacts.id
        AND artifact_versions.version = artifacts.canonical_version
       WHERE artifacts.org_id = ? AND artifacts.task_id = ? AND (${approvals})
       ORDER BY artifacts.created_at DESC
       LIMIT 1`,
    )
      .bind(command.orgId, task.id)
      .first<{ id: string; creator_id: string }>();
    if (!evidence) {
      return "COMPLETION_POLICY_EVIDENCE_REQUIRED";
    }
    const decision = await this.authorize(
      command,
      this.permissionFor(command, task),
      evidence.id,
      evidence.creator_id,
      "artifact",
    );
    return decision.decision === "DENY" ? decision.reason : null;
  }

  private async projectInsert(orgId: string, row: TaskRow, deps: string[]): Promise<void> {
    const statements = [
      this.env.DB.prepare(
        `INSERT INTO tasks (
          id, org_id, title, objective, state, creator_type, creator_id, assignee_id, room_id,
          completion_policy, correlation_id, handoff_count, human_review_required, pause_reason,
          version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        row.id,
        orgId,
        row.title,
        row.objective,
        row.state,
        row.creator_type,
        row.creator_id,
        row.assignee_id,
        row.room_id,
        row.completion_policy,
        row.correlation_id,
        row.handoff_count,
        row.human_review_required,
        row.pause_reason,
        row.version,
        row.created_at,
        row.updated_at,
      ),
    ];
    for (const dep of deps) {
      statements.push(
        this.env.DB.prepare(
          `INSERT INTO task_dependencies (org_id, task_id, depends_on) VALUES (?, ?, ?)`,
        ).bind(orgId, row.id, dep),
      );
    }
    const results = await this.env.DB.batch(statements);
    if (results.some((result) => result.meta.changes !== 1)) {
      throw new Error("TASK_PROJECTION_MISMATCH");
    }
  }

  private async projectUpdate(
    orgId: string,
    row: TaskRow,
    command?: TaskCommand,
    options?: { force?: boolean },
  ): Promise<void> {
    const db = this.env.DB;
    const steps: D1PreparedStatement[] = [];
    const typed =
      command &&
      this.ctx.storage.sql
        .exec<{ work_kind: string | null }>(
          "SELECT work_kind FROM dag_nodes WHERE task_id=?",
          row.id,
        )
        .toArray()[0]?.work_kind;
    if (
      typed &&
      command?.command === "submit" &&
      command.submittedHandoff &&
      row.state === "REVIEW"
    ) {
      const h = command.submittedHandoff;
      steps.push(
        db
          .prepare(
            "INSERT INTO typed_task_handoffs(org_id,room_id,task_id,task_version,artifact_id,artifact_version,sha256,kind,submitter,pr_head,submit_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
          )
          .bind(
            orgId,
            row.room_id,
            row.id,
            row.version,
            h.artifact_id,
            h.version,
            h.sha256,
            h.kind,
            command.actorId,
            h.prHead ?? null,
            command.idempotencyKey,
          ),
      );
    } else if (
      typed &&
      command?.command === "approve" &&
      command.expectedHandoff &&
      row.state === "APPROVED"
    ) {
      const h = command.expectedHandoff;
      steps.push(
        db
          .prepare(
            "UPDATE typed_task_handoffs SET approved_by=?,approved_at=?,approve_key=? WHERE org_id=? AND task_id=? AND artifact_id=? AND artifact_version=? AND sha256=? AND approved_by IS NULL AND task_version=(SELECT MAX(task_version) FROM typed_task_handoffs WHERE org_id=? AND task_id=?)",
          )
          .bind(
            command.actorId,
            row.updated_at,
            command.idempotencyKey,
            orgId,
            row.id,
            h.artifact_id,
            h.version,
            h.sha256,
            orgId,
            row.id,
          ),
      );
    }
    const update = db
      .prepare(
        options?.force
          ? `UPDATE tasks
             SET state = ?, assignee_id = ?, handoff_count = ?, human_review_required = ?,
                 pause_reason = ?, completion_policy = ?, correlation_id = ?, version = ?, updated_at = ?
             WHERE org_id = ? AND id = ?`
          : `UPDATE tasks
             SET state = ?, assignee_id = ?, handoff_count = ?, human_review_required = ?,
                 pause_reason = ?, completion_policy = ?, correlation_id = ?, version = ?, updated_at = ?
             WHERE org_id = ? AND id = ? AND version <= ?`,
      )
      .bind(
        ...(options?.force
          ? [
              row.state,
              row.assignee_id,
              row.handoff_count,
              row.human_review_required,
              row.pause_reason,
              row.completion_policy,
              row.correlation_id,
              row.version,
              row.updated_at,
              orgId,
              row.id,
            ]
          : [
              row.state,
              row.assignee_id,
              row.handoff_count,
              row.human_review_required,
              row.pause_reason,
              row.completion_policy,
              row.correlation_id,
              row.version,
              row.updated_at,
              orgId,
              row.id,
              row.version,
            ]),
      );
    const results = await db.batch([...steps, update]);
    const result = results[results.length - 1]!;
    if (result.meta.changes !== 1) {
      throw new Error("TASK_PROJECTION_MISMATCH");
    }
  }

  private taskById(id: string): TaskRow | null {
    return (
      this.ctx.storage.sql
        .exec<TaskRow>(
          `SELECT id, title, objective, state, creator_type, creator_id, assignee_id, room_id,
                  completion_policy, correlation_id,
                  handoff_count, human_review_required, pause_reason, version, created_at, updated_at
           FROM tasks WHERE id = ?`,
          id,
        )
        .toArray()[0] ?? null
    );
  }

  private commandByKey(command: TaskCommand): CommandRow | null {
    return (
      this.ctx.storage.sql
        .exec<CommandRow>(
          `SELECT task_id, command_name, decision, reason, state, handoff_count,
                  human_review_required, pause_reason
           FROM task_commands
           WHERE actor_type = ? AND actor_id = ? AND idempotency_key = ?`,
          command.actorType,
          command.actorId,
          command.idempotencyKey,
        )
        .toArray()[0] ?? null
    );
  }

  private insertTask(row: TaskRow): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO tasks (
        id, title, objective, state, creator_type, creator_id, assignee_id, room_id,
        completion_policy, correlation_id, handoff_count, human_review_required, pause_reason,
        version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.title,
      row.objective,
      row.state,
      row.creator_type,
      row.creator_id,
      row.assignee_id,
      row.room_id,
      row.completion_policy,
      row.correlation_id,
      row.handoff_count,
      row.human_review_required,
      row.pause_reason,
      row.version,
      row.created_at,
      row.updated_at,
    );
  }

  private writeRow(row: TaskRow): void {
    this.ctx.storage.sql.exec(
      `UPDATE tasks
       SET title = ?, objective = ?, state = ?, creator_type = ?, creator_id = ?, assignee_id = ?,
           room_id = ?, completion_policy = ?, correlation_id = ?, handoff_count = ?,
           human_review_required = ?, pause_reason = ?, version = ?,
           created_at = ?, updated_at = ?
       WHERE id = ?`,
      row.title,
      row.objective,
      row.state,
      row.creator_type,
      row.creator_id,
      row.assignee_id,
      row.room_id,
      row.completion_policy,
      row.correlation_id,
      row.handoff_count,
      row.human_review_required,
      row.pause_reason,
      row.version,
      row.created_at,
      row.updated_at,
      row.id,
    );
  }

  private remember(command: TaskCommand, row: TaskRow, reason: string): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO task_commands (
        actor_type, actor_id, idempotency_key, task_id, command_name, decision, reason, state,
        handoff_count, human_review_required, pause_reason, created_at
      ) VALUES (?, ?, ?, ?, ?, 'ALLOW', ?, ?, ?, ?, ?, ?)`,
      command.actorType,
      command.actorId,
      command.idempotencyKey,
      row.id,
      command.command,
      reason,
      row.state,
      row.handoff_count,
      row.human_review_required,
      row.pause_reason,
      row.updated_at,
    );
  }

  private testMode(): boolean {
    return "TEST_MIGRATIONS" in this.env && this.env.TEST_MIGRATIONS !== undefined;
  }

  private consumePublishFault(): boolean {
    if (!this.testMode()) {
      return false;
    }
    const row = this.ctx.storage.sql
      .exec<{ remaining: number }>(`SELECT remaining FROM publish_fault WHERE id = 1`)
      .toArray()[0];
    if (!row || row.remaining <= 0) {
      return false;
    }
    this.ctx.storage.sql.exec(
      `UPDATE publish_fault SET remaining = remaining - 1 WHERE id = 1 AND remaining > 0`,
    );
    return true;
  }

  private stageEvent(command: TaskCommand, before: TaskRow | null, row: TaskRow): void {
    const event = buildTaskEvent({
      command: command.command,
      orgId: command.orgId,
      actorType: command.actorType,
      actorId: command.actorId,
      idempotencyKey: command.idempotencyKey,
      occurredAt: row.updated_at,
      taskId: row.id,
      fromState: before?.state ?? null,
      state: row.state,
      correlationId: row.correlation_id,
      assigneeId: row.assignee_id,
      roomId: row.room_id,
      handoffCount: row.handoff_count,
      humanReviewRequired: row.human_review_required,
      pauseReason: row.pause_reason,
      version: row.version,
    });
    this.ctx.storage.sql.exec(
      `INSERT INTO event_outbox (
        event_id, actor_type, actor_id, idempotency_key, body, status, attempts, next_attempt_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', 0, 0)`,
      event.event_id,
      command.actorType,
      command.actorId,
      command.idempotencyKey,
      JSON.stringify(event),
    );
  }

  private async publishStaged(command: TaskCommand): Promise<void> {
    const pending = this.outboxByCommand(command);
    if (!pending || pending.status !== "pending") {
      return;
    }
    await this.tryPublishOutbox(pending);
  }

  private outboxByCommand(command: TaskCommand): (OutboxRow & { status: string }) | null {
    return (
      this.ctx.storage.sql
        .exec<OutboxRow & { status: string }>(
          `SELECT event_id, body, attempts, next_attempt_at, status FROM event_outbox
           WHERE actor_type = ? AND actor_id = ? AND idempotency_key = ?`,
          command.actorType,
          command.actorId,
          command.idempotencyKey,
        )
        .toArray()[0] ?? null
    );
  }

  async recordHandoffChecklist(input: {
    orgId: string;
    taskId: string;
    employeeId: string;
    reason?: unknown;
    note?: unknown;
    items?: unknown;
  }): Promise<{ ok: true; checklist: HandoffChecklist } | { ok: false; reason: string }> {
    if (!taskHandoffEnabled(this.env.KUMIRO_V14_TASK_HANDOFF)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId || !isId(input.employeeId, "emp")) {
      return { ok: false, reason: "TENANT_BOUNDARY" };
    }
    return this.withTaskLock(input.taskId, async () => {
      const task = this.taskById(input.taskId);
      if (!task) return { ok: false as const, reason: "NOT_FOUND" };
      if (task.assignee_id !== input.employeeId && task.creator_id !== input.employeeId) {
        return { ok: false as const, reason: "NOT_ASSIGNEE" };
      }
      const parsed = normalizeHandoffChecklist(input);
      if (!parsed.ok) return { ok: false as const, reason: parsed.error };
      this.ctx.storage.sql.exec(
        "INSERT INTO task_handoff_checklists(task_id,body,author_id,updated_at) VALUES(?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET body=excluded.body,author_id=excluded.author_id,updated_at=excluded.updated_at",
        input.taskId,
        JSON.stringify(parsed.value),
        input.employeeId,
        new Date().toISOString(),
      );
      return { ok: true as const, checklist: parsed.value };
    });
  }

  private taskReviews(taskId: string): TaskReview[] {
    return this.ctx.storage.sql
      .exec<{ reviewer_id: string; verdict: string; at_ms: number }>(
        "SELECT reviewer_id,verdict,at_ms FROM task_reviews WHERE task_id=?",
        taskId,
      )
      .toArray()
      .map((r) => ({
        reviewerId: r.reviewer_id,
        verdict: r.verdict as ReviewVerdict,
        atMs: r.at_ms,
      }));
  }

  async recordTaskReview(input: {
    orgId: string;
    taskId: string;
    reviewerId: string;
    verdict: unknown;
  }): Promise<{ ok: true; approvals: number } | { ok: false; reason: string }> {
    if (!taskReviewEnabled(this.env.KUMIRO_V14_TASK_REVIEW)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (
      !bound ||
      input.orgId !== bound.orgId ||
      !(isId(input.reviewerId, "emp") || isId(input.reviewerId, "usr"))
    ) {
      return { ok: false, reason: "TENANT_BOUNDARY" };
    }
    if (input.verdict !== "approve" && input.verdict !== "request_changes") {
      return { ok: false, reason: "INVALID_INPUT" };
    }
    const verdict = input.verdict;
    return this.withTaskLock(input.taskId, async () => {
      const task = this.taskById(input.taskId);
      if (!task) return { ok: false as const, reason: "NOT_FOUND" };
      if (["COMPLETED", "CANCELLED", "FAILED"].includes(task.state)) {
        return { ok: false as const, reason: "INVALID_TRANSITION" };
      }
      if (task.assignee_id === input.reviewerId) {
        return { ok: false as const, reason: "NO_SELF_APPROVAL" };
      }
      this.ctx.storage.sql.exec(
        "INSERT INTO task_reviews(task_id,reviewer_id,verdict,at_ms) VALUES(?,?,?,?) ON CONFLICT(task_id,reviewer_id) DO UPDATE SET verdict=excluded.verdict,at_ms=excluded.at_ms",
        input.taskId,
        input.reviewerId,
        verdict,
        Date.now(),
      );
      const gate = decideReviewGate(
        this.taskReviews(input.taskId),
        task.assignee_id,
        requiredApprovals(this.env.KUMIRO_V14_TASK_REVIEW_REQUIRED),
      );
      return { ok: true as const, approvals: gate.approvals };
    });
  }

  async getHandoffChecklist(input: {
    orgId: string;
    taskId: string;
  }): Promise<{ checklist: HandoffChecklist | null }> {
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) return { checklist: null };
    if (!taskHandoffEnabled(this.env.KUMIRO_V14_TASK_HANDOFF)) return { checklist: null };
    const row = this.ctx.storage.sql
      .exec<{ body: string }>(
        "SELECT body FROM task_handoff_checklists WHERE task_id=?",
        input.taskId,
      )
      .toArray()[0];
    return { checklist: row ? (JSON.parse(row.body) as HandoffChecklist) : null };
  }

  async recordTaskBudget(input: {
    orgId: string;
    taskId: string;
    employeeId: string;
    budget?: TaskBudget;
    usageDelta?: Partial<TaskUsage>;
  }): Promise<
    | { ok: true; budget: TaskBudget; usage: TaskUsage; decision: TaskBudgetDecision }
    | { ok: false; reason: string }
  > {
    if (!taskBudgetEnabled(this.env.KUMIRO_V14_TASK_BUDGET)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId || !isId(input.employeeId, "emp")) {
      return { ok: false, reason: "TENANT_BOUNDARY" };
    }
    return this.withTaskLock(input.taskId, async () => {
      const task = this.taskById(input.taskId);
      if (!task) return { ok: false as const, reason: "NOT_FOUND" };
      if (task.assignee_id !== input.employeeId && task.creator_id !== input.employeeId) {
        return { ok: false as const, reason: "NOT_ASSIGNEE" };
      }
      const row = this.ctx.storage.sql
        .exec<{ budget: string; usage: string }>(
          "SELECT budget,usage FROM task_budgets WHERE task_id=?",
          input.taskId,
        )
        .toArray()[0];
      let budget: TaskBudget = row ? (JSON.parse(row.budget) as TaskBudget) : {};
      let usage: TaskUsage = row ? (JSON.parse(row.usage) as TaskUsage) : { ...EMPTY_TASK_USAGE };
      if (input.budget) {
        const b = input.budget;
        budget = {
          maxTurns: typeof b.maxTurns === "number" ? b.maxTurns : null,
          maxTokens: typeof b.maxTokens === "number" ? b.maxTokens : null,
          maxCostMicroUsd: typeof b.maxCostMicroUsd === "number" ? b.maxCostMicroUsd : null,
        };
      }
      if (input.usageDelta) usage = addTaskUsage(usage, input.usageDelta);
      this.ctx.storage.sql.exec(
        "INSERT INTO task_budgets(task_id,budget,usage,updated_at) VALUES(?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET budget=excluded.budget,usage=excluded.usage,updated_at=excluded.updated_at",
        input.taskId,
        JSON.stringify(budget),
        JSON.stringify(usage),
        new Date().toISOString(),
      );
      const decision = decideTaskBudget(budget, usage);
      if (
        decision.status === "exceeded" &&
        this.env.KUMIRO_V14_TASK_BUDGET_AUTOBLOCK === "1" &&
        !["COMPLETED", "CANCELLED", "FAILED", "BLOCKED", "PAUSED"].includes(task.state)
      ) {
        await this.setGraphState(bound.orgId, task, "BLOCKED", "TASK_BUDGET_EXCEEDED");
      }
      return { ok: true as const, budget, usage, decision };
    });
  }

  async getTaskBudget(input: { orgId: string; taskId: string }): Promise<{
    budget: TaskBudget | null;
    usage: TaskUsage | null;
    decision: TaskBudgetDecision | null;
  }> {
    const none = { budget: null, usage: null, decision: null };
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) return none;
    if (!taskBudgetEnabled(this.env.KUMIRO_V14_TASK_BUDGET)) return none;
    const row = this.ctx.storage.sql
      .exec<{ budget: string; usage: string }>(
        "SELECT budget,usage FROM task_budgets WHERE task_id=?",
        input.taskId,
      )
      .toArray()[0];
    if (!row) return none;
    const budget = JSON.parse(row.budget) as TaskBudget;
    const usage = JSON.parse(row.usage) as TaskUsage;
    return { budget, usage, decision: decideTaskBudget(budget, usage) };
  }

  private loadDag(): { nodes: DagNode[]; status: Record<string, DagStatus> } {
    const rows = this.ctx.storage.sql
      .exec<{ node_id: string; depends_on: string; status: string }>(
        "SELECT node_id,depends_on,status FROM task_dag_nodes ORDER BY position",
      )
      .toArray();
    const status: Record<string, DagStatus> = {};
    const nodes = rows.map((r) => {
      status[r.node_id] = r.status as DagStatus;
      return { id: r.node_id, dependsOn: JSON.parse(r.depends_on) as string[] };
    });
    return { nodes, status };
  }

  private dagView(): { ready: string[]; unreachable: string[]; status: Record<string, DagStatus> } {
    const { nodes, status } = this.loadDag();
    return {
      ready: readyNodes(nodes, status),
      unreachable: unreachableNodes(nodes, status),
      status,
    };
  }

  async setDagPlan(input: {
    orgId: string;
    employeeId: string;
    nodes: unknown;
  }): Promise<
    { ok: true; order: string[]; ready: string[] } | { ok: false; reason: string; detail?: string }
  > {
    if (!taskDagEnabled(this.env.KUMIRO_V14_TASK_DAG)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId || !isId(input.employeeId, "emp")) {
      return { ok: false, reason: "TENANT_BOUNDARY" };
    }
    const raw = Array.isArray(input.nodes) ? (input.nodes as unknown[]) : [];
    const nodes: DagNode[] = [];
    for (const n of raw) {
      const o = n as { id?: unknown; dependsOn?: unknown };
      if (
        !o ||
        typeof o.id !== "string" ||
        !/^[A-Za-z0-9_.-]{1,64}$/.test(o.id) ||
        (o.dependsOn !== undefined &&
          (!Array.isArray(o.dependsOn) || o.dependsOn.some((d) => typeof d !== "string")))
      ) {
        return { ok: false, reason: "INVALID_NODES" };
      }
      nodes.push({ id: o.id, dependsOn: (o.dependsOn as string[] | undefined) ?? [] });
    }
    const v = validateDag(nodes);
    if (!v.ok) return { ok: false, reason: v.error.toUpperCase(), detail: v.detail };
    this.ctx.storage.sql.exec("DELETE FROM task_dag_nodes");
    nodes.forEach((n, i) =>
      this.ctx.storage.sql.exec(
        "INSERT INTO task_dag_nodes(node_id,depends_on,status,position) VALUES(?,?,?,?)",
        n.id,
        JSON.stringify([...new Set(n.dependsOn ?? [])]),
        "pending",
        i,
      ),
    );
    return { ok: true, order: v.order, ready: this.dagView().ready };
  }

  async setDagNodeStatus(input: {
    orgId: string;
    employeeId: string;
    nodeId: string;
    status: unknown;
  }): Promise<
    { ok: true; ready: string[]; unreachable: string[] } | { ok: false; reason: string }
  > {
    if (!taskDagEnabled(this.env.KUMIRO_V14_TASK_DAG)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId || !isId(input.employeeId, "emp")) {
      return { ok: false, reason: "TENANT_BOUNDARY" };
    }
    const allowed = ["pending", "running", "done", "failed", "blocked"];
    if (typeof input.status !== "string" || !allowed.includes(input.status)) {
      return { ok: false, reason: "INVALID_STATUS" };
    }
    const exists = this.ctx.storage.sql
      .exec("SELECT 1 AS x FROM task_dag_nodes WHERE node_id=?", input.nodeId)
      .toArray()[0];
    if (!exists) return { ok: false, reason: "NOT_FOUND" };
    this.ctx.storage.sql.exec(
      "UPDATE task_dag_nodes SET status=? WHERE node_id=?",
      input.status,
      input.nodeId,
    );
    const v = this.dagView();
    return { ok: true, ready: v.ready, unreachable: v.unreachable };
  }

  async getDagView(input: {
    orgId: string;
  }): Promise<
    | { ok: true; ready: string[]; unreachable: string[]; status: Record<string, DagStatus> }
    | { ok: false; reason: string }
  > {
    if (!taskDagEnabled(this.env.KUMIRO_V14_TASK_DAG)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) return { ok: false, reason: "TENANT_BOUNDARY" };
    return { ok: true, ...this.dagView() };
  }

  /** Read-only plan progress + critical path (flag KUMIRO_V14_TASK_DAG). */
  async getDagProgress(input: {
    orgId: string;
  }): Promise<
    { ok: true; progress: DagProgress; criticalPath: string[] } | { ok: false; reason: string }
  > {
    if (!taskDagEnabled(this.env.KUMIRO_V14_TASK_DAG)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) return { ok: false, reason: "TENANT_BOUNDARY" };
    const { nodes, status } = this.loadDag();
    return { ok: true, progress: dagProgress(nodes, status), criticalPath: criticalPath(nodes) };
  }

  /** Register a task artifact in draft state (flag KUMIRO_V14_ARTIFACT_REVIEW). */
  async addArtifact(input: {
    orgId: string;
    employeeId: string;
    kind: unknown;
    title: unknown;
  }): Promise<{ ok: true; artifactId: string } | { ok: false; reason: string }> {
    if (!artifactReviewEnabled(this.env.KUMIRO_V14_ARTIFACT_REVIEW)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId || !isId(input.employeeId, "emp")) {
      return { ok: false, reason: "TENANT_BOUNDARY" };
    }
    const kinds: ArtifactKind[] = ["diff", "doc", "test_report", "other"];
    if (!kinds.includes(input.kind as ArtifactKind)) return { ok: false, reason: "INVALID_KIND" };
    if (typeof input.title !== "string" || !input.title.trim() || input.title.length > 200) {
      return { ok: false, reason: "INVALID_TITLE" };
    }
    const count = this.ctx.storage.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM task_artifacts")
      .one().n;
    if (count >= 100) return { ok: false, reason: "TOO_MANY_ARTIFACTS" };
    const artifactId = `art_${crypto.randomUUID().replace(/-/g, "")}`;
    this.ctx.storage.sql.exec(
      "INSERT INTO task_artifacts(id,kind,author_id,title,state,comment,updated_ms) VALUES(?,?,?,?,'draft',NULL,?)",
      artifactId,
      input.kind as string,
      input.employeeId,
      input.title.trim(),
      Date.now(),
    );
    return { ok: true, artifactId };
  }

  /** Apply a review action to an artifact via the pure state machine. */
  async reviewArtifact(input: {
    orgId: string;
    employeeId: string;
    artifactId: string;
    action: unknown;
    comment?: string | null;
  }): Promise<{ ok: true; state: ArtifactReviewState } | { ok: false; reason: string }> {
    if (!artifactReviewEnabled(this.env.KUMIRO_V14_ARTIFACT_REVIEW)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId || !isId(input.employeeId, "emp")) {
      return { ok: false, reason: "TENANT_BOUNDARY" };
    }
    const actions = ["submit", "approve", "request_changes", "reject", "reopen"];
    if (typeof input.action !== "string" || !actions.includes(input.action)) {
      return { ok: false, reason: "INVALID_ACTION" };
    }
    const row = this.ctx.storage.sql
      .exec<{ author_id: string; state: string }>(
        "SELECT author_id,state FROM task_artifacts WHERE id=?",
        input.artifactId,
      )
      .toArray()[0];
    if (!row) return { ok: false, reason: "NOT_FOUND" };
    const d = decideArtifactReview({
      state: row.state as ArtifactReviewState,
      action: input.action as ArtifactReviewAction,
      authorId: row.author_id,
      actorId: input.employeeId,
      comment: input.comment,
    });
    if (!d.ok) return { ok: false, reason: d.reason };
    this.ctx.storage.sql.exec(
      "UPDATE task_artifacts SET state=?,comment=?,updated_ms=? WHERE id=?",
      d.next,
      (input.comment ?? "").slice(0, 2000) || null,
      Date.now(),
      input.artifactId,
    );
    return { ok: true, state: d.next };
  }

  private readNotes(): SharedNotes {
    const row = this.ctx.storage.sql
      .exec<{ json: string }>("SELECT json FROM task_shared_notes WHERE id=1")
      .toArray()[0];
    if (!row) return emptyNotes();
    try {
      return JSON.parse(row.json) as SharedNotes;
    } catch {
      return emptyNotes();
    }
  }

  /** Stateless preview of a built-in DAG preset (flag KUMIRO_V14_TASK_TEMPLATES). Writes nothing. */
  async previewTaskTemplate(input: {
    orgId: string;
    name?: unknown;
    prefix?: unknown;
  }): Promise<
    { ok: true; templates: string[]; nodes?: TemplateNode[] } | { ok: false; reason: string }
  > {
    if (!taskTemplatesEnabled(this.env.KUMIRO_V14_TASK_TEMPLATES)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) return { ok: false, reason: "TENANT_BOUNDARY" };
    const templates = listTaskTemplates();
    if (input.name === undefined) return { ok: true, templates };
    if (typeof input.name !== "string" || typeof input.prefix !== "string") {
      return { ok: false, reason: "INVALID_INPUT" };
    }
    const nodes = expandTaskTemplate(input.name, input.prefix);
    if (!nodes) return { ok: false, reason: "UNKNOWN_TEMPLATE" };
    return { ok: true, templates, nodes };
  }

  /** Stateless worktree branch/dir plan for a task (flag KUMIRO_V14_TASK_WORKTREE). Writes nothing. */
  async planWorktree(input: {
    orgId: string;
    taskId: unknown;
    title?: unknown;
  }): Promise<{ ok: true; plan: TaskWorktreePlan } | { ok: false; reason: string }> {
    if (!taskWorktreeEnabled(this.env.KUMIRO_V14_TASK_WORKTREE)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) return { ok: false, reason: "TENANT_BOUNDARY" };
    if (typeof input.taskId !== "string") return { ok: false, reason: "INVALID_INPUT" };
    if (input.title !== undefined && typeof input.title !== "string") {
      return { ok: false, reason: "INVALID_INPUT" };
    }
    const plan = planTaskWorktree(input.taskId, input.title);
    if (!plan) return { ok: false, reason: "INVALID_INPUT" };
    return { ok: true, plan };
  }

  /** Stateless reviewer pick from caller-supplied candidates (flag KUMIRO_V14_REVIEWER_PICK). Writes nothing. */
  async pickTaskReviewers(input: {
    orgId: string;
    candidates: unknown;
    exclude?: unknown;
    count?: unknown;
  }): Promise<{ ok: true; reviewers: string[] } | { ok: false; reason: string }> {
    if (!reviewerPickEnabled(this.env.KUMIRO_V14_REVIEWER_PICK)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) return { ok: false, reason: "TENANT_BOUNDARY" };
    if (!Array.isArray(input.candidates) || input.candidates.length > 200) {
      return { ok: false, reason: "INVALID_INPUT" };
    }
    const candidates: ReviewerCandidate[] = [];
    for (const c of input.candidates as unknown[]) {
      const r = c as Partial<ReviewerCandidate> | null;
      if (
        !r ||
        typeof r.agentId !== "string" ||
        typeof r.available !== "boolean" ||
        typeof r.openReviews !== "number" ||
        !Number.isFinite(r.openReviews)
      ) {
        return { ok: false, reason: "INVALID_INPUT" };
      }
      candidates.push({ agentId: r.agentId, available: r.available, openReviews: r.openReviews });
    }
    const exclude = input.exclude ?? [];
    if (!Array.isArray(exclude) || exclude.some((e) => typeof e !== "string")) {
      return { ok: false, reason: "INVALID_INPUT" };
    }
    const count = input.count === undefined ? 1 : input.count;
    if (typeof count !== "number" || !Number.isInteger(count)) {
      return { ok: false, reason: "INVALID_INPUT" };
    }
    return { ok: true, reviewers: pickReviewers(candidates, exclude as string[], count) };
  }

  /** Stateless SLA verdict for a caller-supplied deadline (flag KUMIRO_V14_TASK_SLA). Writes nothing. */
  async evaluateTaskSla(input: {
    orgId: string;
    deadlineMs: unknown;
    nowMs?: unknown;
    done?: unknown;
  }): Promise<{ ok: true; verdict: SlaVerdict } | { ok: false; reason: string }> {
    if (!taskSlaEnabled(this.env.KUMIRO_V14_TASK_SLA)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) return { ok: false, reason: "TENANT_BOUNDARY" };
    if (typeof input.deadlineMs !== "number" || !Number.isFinite(input.deadlineMs)) {
      return { ok: false, reason: "INVALID_INPUT" };
    }
    const nowMs = input.nowMs === undefined ? Date.now() : input.nowMs;
    if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
      return { ok: false, reason: "INVALID_INPUT" };
    }
    if (input.done !== undefined && typeof input.done !== "boolean") {
      return { ok: false, reason: "INVALID_INPUT" };
    }
    return { ok: true, verdict: evaluateSla(input.deadlineMs, nowMs, input.done === true) };
  }

  /** Stateless ordering of caller-supplied tasks (flag KUMIRO_V14_TASK_PRIORITY). Writes nothing. */
  async orderTasksByPriority(input: {
    orgId: string;
    tasks: unknown;
    nowMs?: unknown;
  }): Promise<{ ok: true; ids: string[] } | { ok: false; reason: string }> {
    if (!taskPriorityEnabled(this.env.KUMIRO_V14_TASK_PRIORITY)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) return { ok: false, reason: "TENANT_BOUNDARY" };
    if (!Array.isArray(input.tasks) || input.tasks.length > 200) {
      return { ok: false, reason: "INVALID_INPUT" };
    }
    const nowMs = input.nowMs === undefined ? Date.now() : input.nowMs;
    if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
      return { ok: false, reason: "INVALID_INPUT" };
    }
    for (const t of input.tasks) {
      if (!t || typeof t !== "object" || typeof (t as { id?: unknown }).id !== "string") {
        return { ok: false, reason: "INVALID_INPUT" };
      }
    }
    return { ok: true, ids: orderTasks(input.tasks as PriorityInput[], nowMs).map((t) => t.id) };
  }

  /** Read shared task notes (flag KUMIRO_V14_SHARED_NOTES). */
  async getSharedNotes(input: {
    orgId: string;
  }): Promise<{ ok: true; notes: SharedNotes } | { ok: false; reason: string }> {
    if (!sharedNotesEnabled(this.env.KUMIRO_V14_SHARED_NOTES)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) return { ok: false, reason: "TENANT_BOUNDARY" };
    return { ok: true, notes: this.readNotes() };
  }

  /** Write shared task notes with an optimistic version check. */
  async writeSharedNotes(input: {
    orgId: string;
    employeeId: string;
    baseVersion: number;
    body: string;
  }): Promise<{ ok: true; notes: SharedNotes } | { ok: false; reason: string }> {
    if (!sharedNotesEnabled(this.env.KUMIRO_V14_SHARED_NOTES)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId || !isId(input.employeeId, "emp")) {
      return { ok: false, reason: "TENANT_BOUNDARY" };
    }
    if (typeof input.body !== "string" || !Number.isInteger(input.baseVersion)) {
      return { ok: false, reason: "INVALID_INPUT" };
    }
    const r = writeNotes(this.readNotes(), {
      baseVersion: input.baseVersion,
      author: input.employeeId,
      body: input.body,
      now: Date.now(),
    });
    if (!r.ok) return { ok: false, reason: r.reason };
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO task_shared_notes(id,json) VALUES(1,?)",
      JSON.stringify(r.notes),
    );
    return { ok: true, notes: r.notes };
  }

  /** Stateless ranking of caller-supplied Agent Cards for this task. Never assigns. */
  async rankAgentCandidates(input: {
    orgId: string;
    cards: unknown;
    requirements?: unknown;
  }): Promise<{ ok: true; ranking: AgentMatch[] } | { ok: false; reason: string }> {
    if (!agentMatchEnabled(this.env.KUMIRO_V14_AGENT_MATCH)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) return { ok: false, reason: "TENANT_BOUNDARY" };
    if (!Array.isArray(input.cards) || input.cards.length > 200) {
      return { ok: false, reason: "INVALID_CARDS" };
    }
    const cards: AgentCardLite[] = [];
    for (const c of input.cards as Array<Record<string, unknown>>) {
      if (!c || typeof c.agentId !== "string" || !c.agentId) {
        return { ok: false, reason: "INVALID_CARDS" };
      }
      cards.push(c as unknown as AgentCardLite);
    }
    const req =
      input.requirements && typeof input.requirements === "object"
        ? (input.requirements as TaskRequirements)
        : {};
    return { ok: true, ranking: rankAgents(cards, req) };
  }

  private loadPathLeases(nowMs: number): PathLease[] {
    this.ctx.storage.sql.exec("DELETE FROM task_path_leases WHERE expires_at_ms <= ?", nowMs);
    return this.ctx.storage.sql
      .exec<{
        id: string;
        holder_id: string;
        patterns: string;
        mode: string;
        expires_at_ms: number;
      }>(
        "SELECT id,holder_id,patterns,mode,expires_at_ms FROM task_path_leases ORDER BY expires_at_ms,id",
      )
      .toArray()
      .map((r) => ({
        id: r.id,
        holderId: r.holder_id,
        patterns: JSON.parse(r.patterns) as string[],
        mode: r.mode as PathLeaseMode,
        expiresAtMs: r.expires_at_ms,
      }));
  }

  async acquirePathLease(input: {
    orgId: string;
    employeeId: string;
    patterns: unknown;
    mode?: unknown;
  }): Promise<
    | { ok: true; leaseId: string; patterns: string[]; expiresAtMs: number }
    | { ok: false; reason: string; conflicts?: PathLeaseConflict[] }
  > {
    if (!pathLeasesEnabled(this.env.KUMIRO_V14_PATH_LEASES)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId || !isId(input.employeeId, "emp")) {
      return { ok: false, reason: "TENANT_BOUNDARY" };
    }
    if (input.mode !== undefined && input.mode !== "exclusive" && input.mode !== "shared") {
      return { ok: false, reason: "INVALID_MODE" };
    }
    const mode: PathLeaseMode = input.mode === "shared" ? "shared" : "exclusive";
    const nowMs = Date.now();
    const decision = decidePathLease(
      {
        holderId: input.employeeId,
        patterns: Array.isArray(input.patterns) ? (input.patterns as string[]) : [],
        mode,
        nowMs,
        ttlS: pathLeaseTtlSeconds(this.env.KUMIRO_V14_PATH_LEASE_TTL_S),
      },
      this.loadPathLeases(nowMs),
    );
    if (!decision.ok) {
      return decision.reason === "PATH_LEASE_CONFLICT"
        ? { ok: false, reason: decision.reason, conflicts: decision.conflicts }
        : { ok: false, reason: decision.reason };
    }
    const leaseId = `pl_${crypto.randomUUID().replace(/-/g, "")}`;
    this.ctx.storage.sql.exec(
      "INSERT INTO task_path_leases(id,holder_id,patterns,mode,expires_at_ms) VALUES(?,?,?,?,?)",
      leaseId,
      input.employeeId,
      JSON.stringify(decision.patterns),
      mode,
      decision.expiresAtMs,
    );
    return { ok: true, leaseId, patterns: decision.patterns, expiresAtMs: decision.expiresAtMs };
  }

  async releasePathLease(input: {
    orgId: string;
    employeeId: string;
    leaseId: string;
  }): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!pathLeasesEnabled(this.env.KUMIRO_V14_PATH_LEASES)) {
      return { ok: false, reason: "FEATURE_DISABLED" };
    }
    const bound = this.bound();
    if (!bound || input.orgId !== bound.orgId) return { ok: false, reason: "TENANT_BOUNDARY" };
    const row = this.ctx.storage.sql
      .exec<{ holder_id: string }>(
        "SELECT holder_id FROM task_path_leases WHERE id=?",
        input.leaseId,
      )
      .toArray()[0];
    if (!row) return { ok: false, reason: "NOT_FOUND" };
    if (row.holder_id !== input.employeeId) return { ok: false, reason: "NOT_HOLDER" };
    this.ctx.storage.sql.exec("DELETE FROM task_path_leases WHERE id=?", input.leaseId);
    return { ok: true };
  }

  async checkPathWrite(input: {
    orgId: string;
    employeeId: string;
    path: string;
  }): Promise<{ ok: boolean; conflicts: Array<{ leaseId: string; holderId: string }> }> {
    const bound = this.bound();
    if (
      !pathLeasesEnabled(this.env.KUMIRO_V14_PATH_LEASES) ||
      !bound ||
      input.orgId !== bound.orgId
    ) {
      return { ok: true, conflicts: [] };
    }
    const nowMs = Date.now();
    const hits = writeConflicts(input.path, input.employeeId, this.loadPathLeases(nowMs), nowMs);
    return {
      ok: hits.length === 0,
      conflicts: hits.map((l) => ({ leaseId: l.id, holderId: l.holderId })),
    };
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    await this.notifyExpiringLeases(now);
    await this.expireDueLeases(now);
    const events = this.ctx.storage.sql
      .exec<OutboxRow>(
        `SELECT event_id, body, attempts, next_attempt_at FROM event_outbox
         WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at, event_id`,
        now,
      )
      .toArray();
    for (const event of events) {
      await this.tryPublishOutbox(event);
    }
    const acknowledgements = this.ctx.storage.sql
      .exec<AckProjectionRow>(
        `SELECT task_id, employee_id, idempotency_key, attempts, next_attempt_at
         FROM ack_projection_outbox WHERE status = 'pending' AND next_attempt_at <= ?
         ORDER BY next_attempt_at, task_id`,
        now,
      )
      .toArray();
    for (const acknowledgement of acknowledgements) {
      await this.projectAgentAcknowledgement(acknowledgement.task_id);
    }
    await this.ensureOutboxAlarm();
  }

  private async tryPublishOutbox(pending: OutboxRow): Promise<void> {
    const event = parseDomainEvent(readJson(pending.body));
    if (!event) {
      this.ctx.storage.sql.exec(
        `UPDATE event_outbox SET status = 'failed', failed_reason = 'INVALID_EVENT'
         WHERE event_id = ? AND status = 'pending'`,
        pending.event_id,
      );
      return;
    }
    try {
      if (this.consumePublishFault()) {
        throw new Error("INJECTED_QUEUE_FAILURE");
      }
      await this.env.DOMAIN_EVENTS.send(event);
      this.ctx.storage.sql.exec(
        `UPDATE event_outbox SET status = 'sent' WHERE event_id = ? AND status = 'pending'`,
        event.event_id,
      );
    } catch {
      const attempts = pending.attempts + 1;
      this.ctx.storage.sql.exec(
        `UPDATE event_outbox SET attempts = ?, next_attempt_at = ?
         WHERE event_id = ? AND status = 'pending'`,
        attempts,
        Date.now() + this.retryDelay(attempts),
        pending.event_id,
      );
      await this.ensureOutboxAlarm();
    }
  }

  private stageAgentAcknowledgement(command: TaskCommand, row: TaskRow): void {
    if (!row.assignee_id) {
      return;
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO ack_projection_outbox (
        task_id, employee_id, idempotency_key, status, attempts, next_attempt_at
      ) VALUES (?, ?, ?, 'pending', 0, 0)
      ON CONFLICT(task_id) DO UPDATE SET
        employee_id = excluded.employee_id,
        idempotency_key = excluded.idempotency_key,
        status = 'pending', attempts = 0, next_attempt_at = 0`,
      row.id,
      row.assignee_id,
      command.idempotencyKey,
    );
  }

  private async projectAgentAcknowledgement(taskId: string | null): Promise<void> {
    if (!taskId) {
      return;
    }
    const pending = this.ctx.storage.sql
      .exec<AckProjectionRow>(
        `SELECT task_id, employee_id, idempotency_key, attempts, next_attempt_at
         FROM ack_projection_outbox WHERE task_id = ? AND status = 'pending'`,
        taskId,
      )
      .toArray()[0];
    if (!pending) {
      return;
    }
    try {
      if (this.consumeAckProjectionFault()) {
        throw new Error("INJECTED_ACK_PROJECTION_FAILURE");
      }
      const orgId = this.bound()?.orgId;
      if (!orgId) {
        return;
      }
      const agent = this.env.AGENT.getByName(
        `agent:${orgId}:${pending.employee_id}`,
      ) as unknown as TaskAckProjector;
      const result = await agent.applyCanonicalTaskAck({
        orgId,
        employeeId: pending.employee_id,
        taskId: pending.task_id,
        idempotencyKey: pending.idempotency_key,
      });
      if (result.decision !== "ALLOW") {
        throw new Error(result.reason);
      }
      this.ctx.storage.sql.exec(
        `UPDATE ack_projection_outbox SET status = 'sent' WHERE task_id = ? AND status = 'pending'`,
        taskId,
      );
    } catch {
      const attempts = pending.attempts + 1;
      this.ctx.storage.sql.exec(
        `UPDATE ack_projection_outbox SET attempts = ?, next_attempt_at = ?
         WHERE task_id = ? AND status = 'pending'`,
        attempts,
        Date.now() + this.retryDelay(attempts),
        taskId,
      );
      await this.ensureOutboxAlarm();
    }
  }

  private deleteAgentAcknowledgement(taskId: string): void {
    this.ctx.storage.sql.exec(`DELETE FROM ack_projection_outbox WHERE task_id = ?`, taskId);
  }

  private consumeAckProjectionFault(): boolean {
    if (!this.testMode()) {
      return false;
    }
    const row = this.ctx.storage.sql
      .exec<{ remaining: number }>(`SELECT remaining FROM ack_projection_fault WHERE id = 1`)
      .toArray()[0];
    if (!row || row.remaining <= 0) {
      return false;
    }
    this.ctx.storage.sql.exec(
      `UPDATE ack_projection_fault SET remaining = remaining - 1 WHERE id = 1 AND remaining > 0`,
    );
    return true;
  }

  private retryDelay(attempt: number): number {
    return (
      RETRY_DELAYS_MS[Math.min(Math.max(attempt - 1, 0), RETRY_DELAYS_MS.length - 1)] ?? 300_000
    );
  }

  private leaseById(id: string): LeaseRow | null {
    return (
      this.ctx.storage.sql
        .exec<LeaseRow>(
          `SELECT id, room_id, task_id, employee_id, repo, paths_json, status,
                  acquired_at_ms, expires_at_ms, released_at_ms
           FROM leases WHERE id = ?`,
          id,
        )
        .toArray()[0] ?? null
    );
  }

  private leaseCommandByKey(actorId: string, key: string): LeaseCommandRow | null {
    return (
      this.ctx.storage.sql
        .exec<LeaseCommandRow>(
          `SELECT action, payload_hash, lease_id, decision, reason, response_json
           FROM lease_commands WHERE actor_id = ? AND idempotency_key = ?`,
          actorId,
          key,
        )
        .toArray()[0] ?? null
    );
  }

  private async projectLeaseUpsert(orgId: string, lease: LeaseRecord): Promise<void> {
    const normalizedRepo = normalizeRepoSlug(lease.repo);
    await this.env.DB.prepare(
      `INSERT INTO leases (
        id, org_id, room_id, task_id, employee_id, repo, paths_json, status,
        acquired_at, expires_at, released_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        repo = excluded.repo,
        status = excluded.status,
        expires_at = excluded.expires_at,
        released_at = excluded.released_at`,
    )
      .bind(
        lease.leaseId,
        orgId,
        lease.roomId,
        lease.taskId,
        lease.employeeId,
        normalizedRepo,
        JSON.stringify(lease.paths),
        lease.status,
        lease.acquiredAt,
        lease.expiresAt,
        lease.releasedAt,
      )
      .run();
  }

  private async notifyExpiringLeases(nowMs: number): Promise<number> {
    const orgId = this.bound()?.orgId;
    if (!orgId) {
      return 0;
    }
    const windowEnd = nowMs + 60_000;
    const expiring = this.ctx.storage.sql
      .exec<LeaseRow>(
        `SELECT id, room_id, task_id, employee_id, repo, paths_json, status,
                acquired_at_ms, expires_at_ms, released_at_ms
         FROM leases
         WHERE status = 'active'
           AND expiring_notified_at_ms IS NULL
           AND expires_at_ms > ?
           AND expires_at_ms <= ?`,
        nowMs,
        windowEnd,
      )
      .toArray();
    for (const row of expiring) {
      this.ctx.storage.sql.exec(
        `UPDATE leases SET expiring_notified_at_ms = ? WHERE id = ? AND status = 'active'`,
        nowMs,
        row.id,
      );
      const remainingS = Math.max(0, Math.ceil((row.expires_at_ms - nowMs) / 1000));
      await this.notifyAgentStream(orgId, row.employee_id, "lease.expiring", {
        lease_id: row.id,
        task_id: row.task_id,
        room_id: row.room_id,
        repo: normalizeRepoSlug(row.repo),
        expires_at: new Date(row.expires_at_ms).toISOString(),
        remaining_s: remainingS,
      });
      // Keep webhook/MCP subscribers on the same durable wake path as stream
      // clients. The lease notification is emitted once per lease via the
      // expiring_notified_at_ms fence above.
      if (row.room_id && this.env.ROOM) {
        const stub = this.env.ROOM.getByName(
          `room:${orgId}:${row.room_id}`,
        ) as unknown as RoomAuthorityStub;
        await stub
          .emitSystemEvent({
            orgId,
            roomId: row.room_id,
            type: "lease.expiring",
            data: {
              lease_id: row.id,
              task_id: row.task_id,
              employee_id: row.employee_id,
              repo: normalizeRepoSlug(row.repo),
              expires_at: new Date(row.expires_at_ms).toISOString(),
              remaining_s: remainingS,
            },
          })
          .catch(() => {});
      }
    }
    return expiring.length;
  }

  private async expireDueLeases(nowMs: number, leaseId: string | null = null): Promise<number> {
    const orgId = this.bound()?.orgId;
    if (!orgId) {
      return 0;
    }
    const due = this.ctx.storage.sql
      .exec<LeaseRow>(
        `SELECT id, room_id, task_id, employee_id, repo, paths_json, status,
                acquired_at_ms, expires_at_ms, released_at_ms
         FROM leases WHERE status = 'active' AND expires_at_ms <= ? AND (? IS NULL OR id=?) ORDER BY expires_at_ms,id LIMIT ?`,
        nowMs,
        leaseId,
        leaseId,
        RECOVERY.batchSize,
      )
      .toArray();
    let count = 0;
    for (const row of due) {
      const updated = this.ctx.storage.sql.exec(
        `UPDATE leases SET status = 'expired' WHERE id = ? AND status = 'active'`,
        row.id,
      );
      if (!updated.rowsWritten) continue;
      count++;
      await this.env.DB.prepare(`UPDATE leases SET status = 'expired' WHERE org_id = ? AND id = ?`)
        .bind(orgId, row.id)
        .run();
      await this.notifyAgentStream(orgId, row.employee_id, "lease.expired", {
        lease_id: row.id,
        room_id: row.room_id,
        task_id: row.task_id,
        repo: row.repo,
      });
      if (row.room_id && this.env.ROOM) {
        const stub = this.env.ROOM.getByName(
          `room:${orgId}:${row.room_id}`,
        ) as unknown as RoomAuthorityStub;
        await stub.emitSystemEvent({
          orgId,
          roomId: row.room_id,
          type: "lease.expired",
          data: {
            lease_id: row.id,
            task_id: row.task_id,
            employee_id: row.employee_id,
            repo: row.repo,
            paths_json: row.paths_json,
            expired_at: new Date(nowMs).toISOString(),
          },
        });
      }
    }
    return count;
  }

  private async ensureOutboxAlarm(): Promise<void> {
    const pending = this.ctx.storage.sql
      .exec<{ next_at: number | null }>(
        `SELECT MIN(next_at) AS next_at FROM (
          SELECT next_attempt_at AS next_at FROM event_outbox WHERE status = 'pending'
          UNION ALL
          SELECT next_attempt_at AS next_at FROM ack_projection_outbox WHERE status = 'pending'
          UNION ALL
          SELECT expires_at_ms AS next_at FROM leases WHERE status = 'active'
          UNION ALL
          SELECT expires_at_ms - 60000 AS next_at FROM leases
           WHERE status = 'active' AND expiring_notified_at_ms IS NULL
        )`,
      )
      .toArray()[0]?.next_at;
    const current = await this.ctx.storage.getAlarm();
    if (pending === null || pending === undefined) {
      if (current !== null) {
        await this.ctx.storage.deleteAlarm();
      }
      return;
    }
    const scheduled = Math.max(Date.now() + 1_000, pending);
    if (current === null || current > scheduled) {
      await this.ctx.storage.setAlarm(scheduled);
    }
  }

  private deleteOutbox(command: TaskCommand): void {
    this.ctx.storage.sql.exec(
      `DELETE FROM event_outbox WHERE actor_type = ? AND actor_id = ? AND idempotency_key = ?`,
      command.actorType,
      command.actorId,
      command.idempotencyKey,
    );
  }

  private deleteCommand(command: TaskCommand): void {
    this.ctx.storage.sql.exec(
      `DELETE FROM task_commands WHERE actor_type = ? AND actor_id = ? AND idempotency_key = ?`,
      command.actorType,
      command.actorId,
      command.idempotencyKey,
    );
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS dag_requests(id TEXT PRIMARY KEY,body TEXT NOT NULL,projected INTEGER NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS dag_nodes(task_id TEXT PRIMARY KEY,plan_id TEXT NOT NULL,node_key TEXT NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS dag_waivers(task_id TEXT NOT NULL,parent_id TEXT NOT NULL,PRIMARY KEY(task_id,parent_id))",
    );
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      objective TEXT NOT NULL,
      state TEXT NOT NULL,
      creator_type TEXT NOT NULL,
      creator_id TEXT NOT NULL,
      assignee_id TEXT,
      room_id TEXT,
      completion_policy TEXT NOT NULL DEFAULT 'NONE',
      correlation_id TEXT NOT NULL DEFAULT '',
      handoff_count INTEGER NOT NULL,
      human_review_required INTEGER NOT NULL,
      pause_reason TEXT,
      version INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS task_dependencies (
      task_id TEXT NOT NULL,
      depends_on TEXT NOT NULL,
      PRIMARY KEY (task_id, depends_on)
    )`);
    this.ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS dependency_children ON task_dependencies(depends_on)",
    );
    // Mirror D1 migration 0049 for existing authoritative local rows on activation.
    this.ctx.storage.sql.exec(`WITH pending AS (
      SELECT d.task_id, MAX(p.state IN ('FAILED','CANCELLED')) AS failed
      FROM task_dependencies d JOIN tasks p ON p.id=d.depends_on
      LEFT JOIN dag_waivers w ON w.task_id=d.task_id AND w.parent_id=d.depends_on
      WHERE p.state!='COMPLETED' AND w.parent_id IS NULL GROUP BY d.task_id
    )
    UPDATE tasks SET state='BLOCKED',
      pause_reason=CASE WHEN pending.failed THEN 'UPSTREAM_FAILED' ELSE 'DEPENDENCY_PENDING' END
    FROM pending WHERE tasks.id=pending.task_id
      AND tasks.state IN ('CREATED','QUEUED','DELIVERED','ACKNOWLEDGED')`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS event_outbox (
      event_id TEXT PRIMARY KEY,
      actor_type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      failed_reason TEXT,
      UNIQUE (actor_type, actor_id, idempotency_key)
    )`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS publish_fault (
      id INTEGER PRIMARY KEY,
      remaining INTEGER NOT NULL
    )`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS task_commands (
      actor_type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      task_id TEXT NOT NULL,
      command_name TEXT NOT NULL,
      decision TEXT NOT NULL,
      reason TEXT NOT NULL,
      state TEXT,
      handoff_count INTEGER NOT NULL,
      human_review_required INTEGER NOT NULL,
      pause_reason TEXT,
      created_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z',
      PRIMARY KEY (actor_type, actor_id, idempotency_key)
    )`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ack_projection_outbox (
      task_id TEXT PRIMARY KEY,
      employee_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0
    )`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ack_projection_fault (
      id INTEGER PRIMARY KEY,
      remaining INTEGER NOT NULL
    )`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS task_budget_config (
      id INTEGER PRIMARY KEY,
      values_json TEXT NOT NULL
    )`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS task_agent_messages (
      employee_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      task_id TEXT NOT NULL,
      accepted INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (employee_id, idempotency_key)
    )`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS task_dag_nodes (
      node_id TEXT PRIMARY KEY,
      depends_on TEXT NOT NULL,
      status TEXT NOT NULL,
      position INTEGER NOT NULL
    )`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS task_path_leases (
      id TEXT PRIMARY KEY,
      holder_id TEXT NOT NULL,
      patterns TEXT NOT NULL,
      mode TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL
    )`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS task_handoff_checklists (
      task_id TEXT PRIMARY KEY,
      body TEXT NOT NULL,
      author_id TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS task_budgets (
      task_id TEXT PRIMARY KEY,
      budget TEXT NOT NULL,
      usage TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS task_reviews (
      task_id TEXT NOT NULL,
      reviewer_id TEXT NOT NULL,
      verdict TEXT NOT NULL,
      at_ms INTEGER NOT NULL,
      PRIMARY KEY (task_id, reviewer_id)
    )`);
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS task_shared_notes (id INTEGER PRIMARY KEY, json TEXT NOT NULL)",
    );
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS task_artifacts (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      author_id TEXT NOT NULL,
      title TEXT NOT NULL,
      state TEXT NOT NULL,
      comment TEXT,
      updated_ms INTEGER NOT NULL
    )`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS leases (
      id TEXT PRIMARY KEY,
      room_id TEXT,
      task_id TEXT NOT NULL,
      employee_id TEXT NOT NULL,
      repo TEXT NOT NULL,
      paths_json TEXT NOT NULL,
      status TEXT NOT NULL,
      acquired_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      released_at_ms INTEGER
    )`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS lease_commands (
      actor_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      action TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      lease_id TEXT,
      decision TEXT NOT NULL,
      reason TEXT NOT NULL,
      response_json TEXT NOT NULL,
      PRIMARY KEY (actor_id, idempotency_key)
    )`);
    this.addColumnIfMissing("dag_nodes", "work_kind", "TEXT");
    this.addColumnIfMissing("tasks", "completion_policy", "TEXT NOT NULL DEFAULT 'NONE'");
    this.addColumnIfMissing("tasks", "correlation_id", "TEXT NOT NULL DEFAULT ''");
    this.addColumnIfMissing("event_outbox", "attempts", "INTEGER NOT NULL DEFAULT 0");
    this.addColumnIfMissing("event_outbox", "next_attempt_at", "INTEGER NOT NULL DEFAULT 0");
    this.addColumnIfMissing("event_outbox", "failed_reason", "TEXT");
    this.addColumnIfMissing(
      "task_commands",
      "created_at",
      "TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z'",
    );
    this.addColumnIfMissing("leases", "expiring_notified_at_ms", "INTEGER");
    const missingCorrelation = this.ctx.storage.sql
      .exec<{ id: string }>(`SELECT id FROM tasks WHERE correlation_id = ''`)
      .toArray();
    for (const row of missingCorrelation) {
      this.ctx.storage.sql.exec(
        `UPDATE tasks SET correlation_id = ? WHERE id = ?`,
        createId("corr"),
        row.id,
      );
    }
  }

  private addColumnIfMissing(table: string, column: string, declaration: string): void {
    const columns = this.ctx.storage.sql
      .exec<{ name: string }>(`PRAGMA table_info(${table})`)
      .toArray();
    if (!columns.some((item) => item.name === column)) {
      this.ctx.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
    }
  }
}

function parseStringArray(raw: string): string[] {
  const parsed = readJson(raw);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((item): item is string => typeof item === "string");
}

function leaseRowToRecord(row: LeaseRow): LeaseRecord {
  return {
    leaseId: row.id,
    roomId: row.room_id,
    taskId: row.task_id,
    employeeId: row.employee_id,
    repo: normalizeRepoSlug(row.repo),
    paths: parseStringArray(row.paths_json),
    status:
      row.status === "released" ? "released" : row.status === "expired" ? "expired" : "active",
    acquiredAt: new Date(row.acquired_at_ms).toISOString(),
    expiresAt: new Date(row.expires_at_ms).toISOString(),
    releasedAt: row.released_at_ms !== null ? new Date(row.released_at_ms).toISOString() : null,
  };
}
