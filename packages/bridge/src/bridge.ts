import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { reconnectDelayMs } from "@ai-company/agent-client";
import { extractSecretValues, type BridgeConfig } from "./config.js";
import { openPullRequest } from "./github-pr.js";
import { checkDiffAgainstLease, extractLeasePathsWithSource } from "./lease-guard.js";
import {
  BridgeMcpClient,
  McpToolError,
  type McpRoomEvent,
  type McpTaskItem,
} from "./mcp-client.js";
import { redactSecrets } from "./redact.js";
import { buildAgentArgv, runAgentProcess } from "./runner.js";
import {
  loadState,
  saveState,
  type BridgeSession,
  type BridgeState,
  type PersistedTaskRecord,
} from "./session.js";
import {
  cleanupTaskWorktree,
  createTaskWorktree,
  detectDefaultBranch,
  getChangedFiles,
  inferRepoFromOrigin,
  listWorktrees,
  pushBranch,
  writePromptFile,
} from "./worktree.js";

export interface FilteredBridgeEvents {
  assignedTaskIds: string[];
  cleanupTaskIds: Array<{
    taskId: string;
    reason: "merged" | "cancelled" | "completed" | "failed";
  }>;
}

const TERMINAL_TASK_STATES = new Set(["COMPLETED", "CANCELLED", "FAILED"]);
const CLAIMABLE_TASK_STATES = new Set(["CREATED", "QUEUED", "DELIVERED"]);

/**
 * Pure event filter for room_wait events: identifies tasks assigned to this
 * bridge's employee_id and terminal/merged events requiring worktree+lease cleanup.
 */
export function filterBridgeEvents(
  events: readonly McpRoomEvent[],
  employeeId: string,
  trackedTaskIds: ReadonlySet<string> = new Set(),
): FilteredBridgeEvents {
  const assignedSet = new Set<string>();
  const cleanupMap = new Map<string, "merged" | "cancelled" | "completed" | "failed">();

  for (const event of events) {
    const taskId = typeof event.data.task_id === "string" ? event.data.task_id : null;
    if (!taskId) {
      continue;
    }

    if (event.type === "artifact.merged") {
      if (trackedTaskIds.size === 0 || trackedTaskIds.has(taskId)) {
        cleanupMap.set(taskId, "merged");
      }
      continue;
    }

    if (event.type === "task.assigned") {
      const assignee = typeof event.data.assignee_id === "string" ? event.data.assignee_id : null;
      if (assignee === employeeId) {
        assignedSet.add(taskId);
      }
      continue;
    }

    if (event.type === "task.available" || event.type === "task.updated") {
      const assignee = typeof event.data.assignee_id === "string" ? event.data.assignee_id : null;
      const state =
        typeof event.data.state === "string"
          ? event.data.state.toUpperCase()
          : typeof event.data.status === "string"
            ? event.data.status.toUpperCase()
            : "";

      if (state === "CANCELLED") {
        if (assignee === employeeId || trackedTaskIds.has(taskId)) {
          cleanupMap.set(taskId, "cancelled");
        }
        continue;
      }
      if (state === "COMPLETED") {
        if (assignee === employeeId || trackedTaskIds.has(taskId)) {
          cleanupMap.set(taskId, "completed");
        }
        continue;
      }
      if (state === "FAILED") {
        if (assignee === employeeId || trackedTaskIds.has(taskId)) {
          cleanupMap.set(taskId, "failed");
        }
        continue;
      }
      if (assignee === employeeId && (!state || CLAIMABLE_TASK_STATES.has(state))) {
        assignedSet.add(taskId);
      }
    }
  }

  return {
    assignedTaskIds: [...assignedSet],
    cleanupTaskIds: [...cleanupMap.entries()].map(([taskId, reason]) => ({ taskId, reason })),
  };
}

function makeIdempotencyKey(prefix: string): string {
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
  return `${safePrefix}_${randomBytes(6).toString("hex")}`.slice(0, 80);
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolvePromise) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface BridgeLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface RoomAgentBridgeOptions {
  config: BridgeConfig;
  session: BridgeSession;
  client?: BridgeMcpClient;
  logger?: BridgeLogger;
  createPullRequest?: typeof openPullRequest;
}

interface QueuedTask {
  roomId: string;
  task: McpTaskItem;
}

export class RoomAgentBridge {
  private readonly config: BridgeConfig;
  private readonly session: BridgeSession;
  private readonly client: BridgeMcpClient;
  private readonly logger: BridgeLogger;
  private readonly createPullRequest: typeof openPullRequest;
  private readonly secrets: string[];

  private state: BridgeState;
  private roomIds: string[] = [];
  private repoFullName: string | null = null;
  private defaultBranch = "main";

  private readonly pendingQueue: QueuedTask[] = [];
  private readonly queuedOrActiveIds = new Set<string>();
  private readonly activeTasks = new Map<
    string,
    { controller: AbortController; promise: Promise<void>; leaseId: string | null }
  >();

  private stopController: AbortController | null = null;
  private loopPromises: Promise<void>[] = [];
  private stopping = false;

  constructor(options: RoomAgentBridgeOptions) {
    this.config = options.config;
    this.session = options.session;
    this.secrets = extractSecretValues(options.config, options.session);
    this.client =
      options.client ??
      new BridgeMcpClient({
        url: options.config.url || options.session.url,
        session: {
          bearer: options.session.bearer,
          employee_id: options.session.employee_id,
        },
        extraHeaders: options.config.extraHeaders,
      });
    this.logger = options.logger ?? {
      info: (msg) => console.log(redactSecrets(`[bridge] ${msg}`, this.secrets)),
      warn: (msg) => console.warn(redactSecrets(`[bridge] WARN: ${msg}`, this.secrets)),
      error: (msg) => console.error(redactSecrets(`[bridge] ERROR: ${msg}`, this.secrets)),
    };
    this.createPullRequest = options.createPullRequest ?? openPullRequest;
    this.state = loadState(this.config.statePath);
  }

  private persistState(): void {
    saveState(this.config.statePath, this.state);
  }

  private async safeRoomSay(roomId: string, text: string, taskId?: string): Promise<void> {
    const clean = redactSecrets(text, this.secrets);
    try {
      await this.client.roomSay({
        room_id: roomId,
        text: clean,
        ...(taskId ? { task_id: taskId } : {}),
        idempotency_key: makeIdempotencyKey(`say_${taskId ?? roomId}`),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`room_say failed: ${msg}`);
    }
  }

  private async safeReleaseLease(leaseId: string | null): Promise<void> {
    if (!leaseId) {
      return;
    }
    try {
      await this.client.leaseRelease({
        lease_id: leaseId,
        idempotency_key: makeIdempotencyKey(`rel_${leaseId}`),
      });
    } catch (err) {
      if (
        err instanceof McpToolError &&
        (err.code === "NOT_FOUND" || err.code === "LEASE_EXPIRED")
      ) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`lease_release(${leaseId}) failed: ${msg}`);
    }
  }

  private async safeFailTask(taskId: string, note: string): Promise<void> {
    try {
      await this.client.taskUpdate({
        task_id: taskId,
        transition: "fail",
        note: redactSecrets(note, this.secrets),
        idempotency_key: makeIdempotencyKey(`fail_${taskId}`),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`task_update(fail, ${taskId}) failed: ${msg}`);
    }
  }

  async initialize(): Promise<void> {
    const whoami = await this.client.roomWhoami();
    if (!whoami.joined) {
      throw new Error(
        "Bridge session is not joined or has been revoked. Run `roomagent-bridge join` again.",
      );
    }

    const discoveredRooms = (whoami.rooms ?? []).map((r) => r.id);
    this.roomIds =
      this.config.roomIds.length > 0
        ? this.config.roomIds
        : discoveredRooms.length > 0
          ? discoveredRooms
          : this.session.room_ids;

    if (this.roomIds.length === 0) {
      throw new Error("No rooms found for this employee.");
    }

    // Resolve repository & default branch.
    let linkedRepos: Array<{ repo_full_name: string; default_branch: string }> = [];
    try {
      const res = await this.client.repoList();
      linkedRepos = res.repositories ?? [];
    } catch {
      // repo_list may be empty or unavailable in some environments.
    }

    const inferred = await inferRepoFromOrigin(this.config.repoPath);
    this.repoFullName =
      this.config.repoFullName ?? inferred ?? linkedRepos[0]?.repo_full_name ?? null;

    const matchedLinked = this.repoFullName
      ? linkedRepos.find((r) => r.repo_full_name.toLowerCase() === this.repoFullName?.toLowerCase())
      : linkedRepos[0];
    this.defaultBranch =
      this.config.defaultBranch ??
      matchedLinked?.default_branch ??
      (await detectDefaultBranch(this.config.repoPath));

    this.logger.info(
      `Initialized employee=${this.session.employee_id} rooms=${this.roomIds.join(",")} repo=${this.repoFullName ?? "(unset)"} branch=${this.defaultBranch}`,
    );
  }

  /**
   * Reconciles local worktrees & persisted state against server task_list on startup:
   * - Cleans orphaned worktrees of completed/cancelled/failed tasks
   * - Fails & cleans interrupted "running" tasks from a previous crash
   * - Enqueues missed tasks assigned to this bridge
   */
  async reconcileOnStartup(): Promise<void> {
    const serverTasksById = new Map<string, { roomId: string; task: McpTaskItem }>();

    for (const roomId of this.roomIds) {
      const { tasks } = await this.client.taskList({ room_id: roomId, limit: 50 });
      for (const task of tasks) {
        serverTasksById.set(task.task_id, { roomId, task });
      }
    }

    // 1. Reconcile persisted tasks from state file.
    for (const record of Object.values(this.state.tasks)) {
      const remote = serverTasksById.get(record.taskId);
      const remoteState = remote?.task.state.toUpperCase() ?? null;

      if (remoteState && TERMINAL_TASK_STATES.has(remoteState)) {
        this.logger.info(`Cleaning up finished task ${record.taskId} (${remoteState}) on startup`);
        await this.cleanupRecord(record, remoteState.toLowerCase(), false);
        continue;
      }

      if (record.status === "running") {
        // Interrupted before submission (e.g., bridge crash). Fail cleanly & free resources.
        this.logger.warn(`Cleaning interrupted running task ${record.taskId} from previous crash`);
        await this.safeFailTask(record.taskId, "bridge_restarted_before_completion");
        await this.safeRoomSay(
          record.roomId,
          `Bridge restarted while task ${record.taskId} was in progress; marked failed and cleaned up worktree.`,
          record.taskId,
        );
        await this.cleanupRecord(record, "interrupted", false);
        continue;
      }

      if (record.status === "submitted" && record.artifactId) {
        await this.checkSubmittedArtifact(record);
      }
    }

    // 2. Detect orphaned git worktrees named agent/<taskId> not tracked in state.
    try {
      const worktrees = await listWorktrees(this.config.repoPath);
      const wtBase = existsSync(this.config.worktreeDir)
        ? realpathSync(this.config.worktreeDir)
        : resolve(this.config.worktreeDir);
      for (const wt of worktrees) {
        if (!wt.branch?.startsWith("agent/")) {
          continue;
        }
        const taskId = wt.branch.slice("agent/".length);
        const resolvedWt = existsSync(wt.path) ? realpathSync(wt.path) : resolve(wt.path);
        if (!resolvedWt.startsWith(wtBase)) {
          continue;
        }
        if (this.state.tasks[taskId]) {
          continue;
        }
        const remote = serverTasksById.get(taskId);
        const remoteState = remote?.task.state.toUpperCase() ?? null;
        if (!remote || (remoteState && TERMINAL_TASK_STATES.has(remoteState))) {
          this.logger.info(`Removing orphaned worktree for task ${taskId} at ${wt.path}`);
          await cleanupTaskWorktree({
            repoPath: this.config.repoPath,
            worktreePath: wt.path,
            branch: wt.branch,
          });
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Orphan worktree scan skipped: ${msg}`);
    }

    // 3. Enqueue missed tasks assigned to this employee (or unassigned if explicitly assigned to me).
    for (const { roomId, task } of serverTasksById.values()) {
      if (task.assignee_id !== this.session.employee_id) {
        continue;
      }
      if (!CLAIMABLE_TASK_STATES.has(task.state.toUpperCase())) {
        continue;
      }
      if (this.state.tasks[task.task_id]?.status === "submitted") {
        continue;
      }
      this.enqueueTask(roomId, task);
    }
  }

  async start(): Promise<void> {
    this.stopping = false;
    this.stopController = new AbortController();
    await this.initialize();
    await this.reconcileOnStartup();

    this.loopPromises = [
      ...this.roomIds.map((roomId) => this.runRoomWaitLoop(roomId, this.stopController!.signal)),
      this.runArtifactMonitorLoop(this.stopController.signal),
    ];

    this.pumpQueue();
  }

  async waitUntilStopped(): Promise<void> {
    await Promise.allSettled(this.loopPromises);
    await Promise.allSettled([...this.activeTasks.values()].map((t) => t.promise));
  }

  async stop(): Promise<void> {
    if (this.stopping) {
      return;
    }
    this.stopping = true;
    this.logger.info("Stopping bridge: no longer accepting new tasks...");
    this.pendingQueue.length = 0;
    this.stopController?.abort();

    // Give running agents up to shutdownGraceMs to finish, then abort them.
    if (this.activeTasks.size > 0) {
      const allActive = Promise.allSettled([...this.activeTasks.values()].map((t) => t.promise));
      const graceTimer = new Promise<"timeout">((resolvePromise) => {
        setTimeout(() => resolvePromise("timeout"), this.config.shutdownGraceMs);
      });
      const race = await Promise.race([allActive.then(() => "done" as const), graceTimer]);
      if (race === "timeout") {
        this.logger.warn(
          `Grace period (${this.config.shutdownGraceMs}ms) elapsed; terminating ${this.activeTasks.size} active agent(s)`,
        );
        for (const active of this.activeTasks.values()) {
          active.controller.abort();
        }
        await allActive;
      }
    }

    // Release any leases still held by non-submitted active tasks.
    for (const record of Object.values(this.state.tasks)) {
      if (record.status === "running" && record.leaseId) {
        await this.safeReleaseLease(record.leaseId);
        record.leaseId = null;
      }
    }

    await Promise.allSettled(this.loopPromises);
    this.persistState();
    this.logger.info("Bridge stopped.");
  }

  private enqueueTask(roomId: string, task: McpTaskItem): void {
    if (this.stopping) {
      return;
    }
    if (this.queuedOrActiveIds.has(task.task_id)) {
      return;
    }
    if (this.state.tasks[task.task_id]?.status === "submitted") {
      return;
    }
    this.queuedOrActiveIds.add(task.task_id);
    this.pendingQueue.push({ roomId, task });
    this.pumpQueue();
  }

  private pumpQueue(): void {
    if (this.stopping) {
      return;
    }
    while (this.activeTasks.size < this.config.maxConcurrent && this.pendingQueue.length > 0) {
      const next = this.pendingQueue.shift();
      if (!next) {
        break;
      }
      const controller = new AbortController();
      const entry = {
        controller,
        leaseId: null as string | null,
        promise: Promise.resolve(),
      };
      entry.promise = this.executeTask(next.roomId, next.task, controller.signal, (leaseId) => {
        entry.leaseId = leaseId;
      })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.error(`Unhandled error on task ${next.task.task_id}: ${msg}`);
        })
        .finally(() => {
          this.activeTasks.delete(next.task.task_id);
          this.queuedOrActiveIds.delete(next.task.task_id);
          this.pumpQueue();
        });
      this.activeTasks.set(next.task.task_id, entry);
    }
  }

  private async runRoomWaitLoop(roomId: string, signal: AbortSignal): Promise<void> {
    let attempt = 0;
    let lastPollAt = 0;

    while (!signal.aborted) {
      // Enforce server poll floor so we never spin.
      const elapsed = Date.now() - lastPollAt;
      if (lastPollAt > 0 && elapsed < this.config.pollFloorMs) {
        await abortableSleep(this.config.pollFloorMs - elapsed, signal);
        if (signal.aborted) break;
      }

      const sinceSeq = this.state.cursorByRoom[roomId] ?? 0;
      lastPollAt = Date.now();
      try {
        const waited = await this.client.roomWait({
          room_id: roomId,
          since_seq: sinceSeq,
          timeout_ms: this.config.pollTimeoutMs,
          only_relevant: true,
          max_events: 50,
        });

        attempt = 0;
        if (waited.next_seq > sinceSeq) {
          this.state.cursorByRoom[roomId] = waited.next_seq;
          this.persistState();
        }

        const trackedIds = new Set(Object.keys(this.state.tasks));
        const filtered = filterBridgeEvents(waited.events, this.session.employee_id, trackedIds);

        for (const cleanup of filtered.cleanupTaskIds) {
          const record = this.state.tasks[cleanup.taskId];
          if (record) {
            await this.cleanupRecord(record, cleanup.reason, true);
          }
        }

        if (filtered.assignedTaskIds.length > 0 && !this.stopping) {
          const { tasks } = await this.client.taskList({ room_id: roomId, limit: 50 });
          const byId = new Map(tasks.map((t) => [t.task_id, t]));
          for (const taskId of filtered.assignedTaskIds) {
            const task = byId.get(taskId);
            if (task && !TERMINAL_TASK_STATES.has(task.state.toUpperCase())) {
              this.enqueueTask(roomId, task);
            }
          }
        }
      } catch (err) {
        if (signal.aborted) {
          break;
        }
        attempt += 1;
        const delayMs =
          err instanceof McpToolError && err.retryAfterMs
            ? Math.max(err.retryAfterMs, this.config.pollFloorMs)
            : reconnectDelayMs(attempt);
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`room_wait(${roomId}) error (retry in ${delayMs}ms): ${msg}`);
        await abortableSleep(delayMs, signal);
      }
    }
  }

  private async runArtifactMonitorLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await abortableSleep(this.config.artifactPollIntervalMs, signal);
      if (signal.aborted) {
        break;
      }
      const submitted = Object.values(this.state.tasks).filter(
        (r) => r.status === "submitted" && r.artifactId,
      );
      for (const record of submitted) {
        if (signal.aborted) break;
        await this.checkSubmittedArtifact(record);
      }
    }
  }

  private async checkSubmittedArtifact(record: PersistedTaskRecord): Promise<void> {
    if (!record.artifactId) {
      return;
    }
    try {
      const status = await this.client.artifactStatus({
        task_id: record.taskId,
        artifact_id: record.artifactId,
      });
      const taskState = status.task_state.toUpperCase();
      if (status.review_state === "merged" || taskState === "COMPLETED") {
        await this.cleanupRecord(record, "merged", true);
      } else if (taskState === "CANCELLED" || taskState === "FAILED") {
        await this.cleanupRecord(record, taskState.toLowerCase(), true);
      }
    } catch (err) {
      if (err instanceof McpToolError && err.code === "NOT_FOUND") {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`artifact_status(${record.taskId}) check failed: ${msg}`);
    }
  }

  private async cleanupRecord(
    record: PersistedTaskRecord,
    reason: string,
    announce: boolean,
  ): Promise<void> {
    await this.safeReleaseLease(record.leaseId);
    await cleanupTaskWorktree({
      repoPath: this.config.repoPath,
      worktreePath: record.worktreePath,
      branch: record.branch,
    });
    delete this.state.tasks[record.taskId];
    this.persistState();
    this.logger.info(`Cleaned up task ${record.taskId} (${reason})`);
    if (announce) {
      await this.safeRoomSay(
        record.roomId,
        `Cleaned up worktree and released lease for task ${record.taskId} (${reason}).`,
        record.taskId,
      );
    }
  }

  private async transitionTaskToWorking(task: McpTaskItem): Promise<boolean> {
    let state = task.state.toUpperCase();

    if (state === "CREATED") {
      try {
        const claimed = await this.client.taskClaim({
          task_id: task.task_id,
          idempotency_key: makeIdempotencyKey(`claim_${task.task_id}`),
        });
        state = claimed.state.toUpperCase();
      } catch (err) {
        if (
          err instanceof McpToolError &&
          (err.code === "TASK_STATE" || err.code === "FORBIDDEN")
        ) {
          this.logger.info(`Skipping task ${task.task_id}: already claimed or not claimable.`);
          return false;
        }
        throw err;
      }
    }

    if (state === "QUEUED") {
      try {
        const delivered = await this.client.taskUpdate({
          task_id: task.task_id,
          transition: "deliver",
          idempotency_key: makeIdempotencyKey(`dlv_${task.task_id}`),
        });
        state = delivered.state.toUpperCase();
      } catch (err) {
        // Non-managers may not hold task.assign; if server already allows ack/start or stays QUEUED, continue carefully.
        if (!(err instanceof McpToolError && err.code === "FORBIDDEN")) {
          throw err;
        }
      }
    }

    if (state === "DELIVERED") {
      const acked = await this.client.taskUpdate({
        task_id: task.task_id,
        transition: "ack",
        idempotency_key: makeIdempotencyKey(`ack_${task.task_id}`),
      });
      state = acked.state.toUpperCase();
    }

    if (state === "ACKNOWLEDGED" || state === "REVISION_REQUIRED") {
      const started = await this.client.taskUpdate({
        task_id: task.task_id,
        transition: "start",
        idempotency_key: makeIdempotencyKey(`start_${task.task_id}`),
      });
      state = started.state.toUpperCase();
    }

    return (
      state === "WORKING" || state === "QUEUED" || state === "DELIVERED" || state === "ACKNOWLEDGED"
    );
  }

  private async executeTask(
    roomId: string,
    task: McpTaskItem,
    signal: AbortSignal,
    onLeaseAcquired: (leaseId: string | null) => void,
  ): Promise<void> {
    const taskId = task.task_id;
    this.logger.info(`Starting pipeline for task ${taskId}: ${task.title}`);

    const ready = await this.transitionTaskToWorking(task);
    if (!ready) {
      return;
    }

    if (!this.repoFullName) {
      const reason = "No repository configured or linked (set ROOMAGENT_REPO or link a repo).";
      await this.safeFailTask(taskId, reason);
      await this.safeRoomSay(roomId, `Task ${taskId} failed: ${reason}`, taskId);
      return;
    }

    const extractedPaths = extractLeasePathsWithSource(task, this.config.defaultLeasePaths);
    const leasedPaths = extractedPaths.paths;
    if (leasedPaths.length === 0) {
      const reason = "No lease paths specified in task objective or ROOMAGENT_DEFAULT_LEASE_PATHS.";
      await this.safeFailTask(taskId, reason);
      await this.safeRoomSay(roomId, `Task ${taskId} failed: ${reason}`, taskId);
      return;
    }
    if (extractedPaths.inferred) {
      await this.safeRoomSay(
        roomId,
        `Task ${taskId} has no explicit paths; inferred lease paths: [${leasedPaths.join(", ")}].`,
        taskId,
      );
    }

    let leaseId: string;
    try {
      const lease = await this.client.leaseAcquire({
        task_id: taskId,
        repo: this.repoFullName,
        paths: leasedPaths,
        ttl_s: this.config.leaseTtlS,
        idempotency_key: makeIdempotencyKey(`lse_${taskId}`),
      });
      leaseId = lease.lease_id;
      onLeaseAcquired(leaseId);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await this.safeFailTask(taskId, `lease_denied: ${reason}`);
      await this.safeRoomSay(
        roomId,
        `Cannot start task ${taskId}: lease acquisition denied (${reason}).`,
        taskId,
      );
      return;
    }

    let worktree: Awaited<ReturnType<typeof createTaskWorktree>> | null = null;
    try {
      worktree = await createTaskWorktree({
        repoPath: this.config.repoPath,
        worktreeDir: this.config.worktreeDir,
        taskId,
        defaultBranch: this.defaultBranch,
      });

      const record: PersistedTaskRecord = {
        taskId,
        roomId,
        title: task.title,
        worktreePath: worktree.worktreePath,
        branch: worktree.branch,
        leaseId,
        repo: this.repoFullName,
        paths: leasedPaths,
        status: "running",
        updatedAt: new Date().toISOString(),
      };
      this.state.tasks[taskId] = record;
      this.persistState();

      let roomContext: Record<string, unknown> | null = null;
      try {
        roomContext = await this.client.roomContext(roomId);
      } catch {
        roomContext = null;
      }

      const promptFilePath = writePromptFile({
        worktreePath: worktree.worktreePath,
        task,
        leasedPaths,
        roomContext,
      });

      const template = this.config.agents[this.config.agent];
      if (!template) {
        throw new Error(`Agent "${this.config.agent}" is not configured.`);
      }
      const { command, args } = buildAgentArgv(template, promptFilePath);
      const logFilePath = resolve(worktree.worktreePath, ".roomagent", "agent.log");

      await this.safeRoomSay(
        roomId,
        `Started task ${taskId} (${task.title}) in worktree ${worktree.branch} with lease [${leasedPaths.join(", ")}].`,
        taskId,
      );

      const runResult = await runAgentProcess({
        command,
        args,
        cwd: worktree.worktreePath,
        timeoutMs: this.config.agentTimeoutMs,
        logFilePath,
        extraSecrets: this.secrets,
        envDenylist: this.config.agentEnvDenylist,
        envAllowlist: this.config.agentEnvAllowlist,
        renewIntervalMs: this.config.leaseRenewIntervalMs,
        onRenewLease: async () => {
          await this.client.leaseRenew({
            lease_id: leaseId,
            ttl_s: this.config.leaseTtlS,
            idempotency_key: makeIdempotencyKey(`rnw_${taskId}`),
          });
        },
        abortSignal: signal,
      });

      if (runResult.aborted) {
        this.logger.warn(`Task ${taskId} aborted during bridge shutdown.`);
        return;
      }

      if (runResult.timedOut) {
        const reason = `agent_timeout after ${this.config.agentTimeoutMs}ms`;
        await this.safeFailTask(taskId, reason);
        await this.safeRoomSay(roomId, `Task ${taskId} failed: ${reason}.`, taskId);
        await this.cleanupRecord(record, "timeout", false);
        return;
      }

      if (runResult.exitCode !== 0) {
        const reason = `agent_exit_${String(runResult.exitCode)}`;
        await this.safeFailTask(taskId, reason);
        await this.safeRoomSay(
          roomId,
          `Task ${taskId} failed: agent exited with code ${String(runResult.exitCode)}.`,
          taskId,
        );
        await this.cleanupRecord(record, "failed", false);
        return;
      }

      // B4: Check git diff against lease before pushing.
      const changed = await getChangedFiles({
        worktreePath: worktree.worktreePath,
        baseSha: worktree.baseSha,
      });

      if (changed.files.length === 0) {
        await this.safeFailTask(taskId, "no_changes");
        await this.safeRoomSay(
          roomId,
          `Task ${taskId} completed with no_changes; nothing to push.`,
          taskId,
        );
        await this.cleanupRecord(record, "no_changes", false);
        return;
      }

      const leaseCheck = checkDiffAgainstLease(changed.files, leasedPaths);
      if (!leaseCheck.ok) {
        const violations = [...leaseCheck.outOfLease, ...leaseCheck.invalidPaths];
        const reason = `out_of_lease: ${violations.join(", ")}`;
        await this.safeFailTask(taskId, reason);
        await this.safeRoomSay(
          roomId,
          `Task ${taskId} blocked before push (out-of-lease files): ${violations.join(", ")}`,
          taskId,
        );
        await this.cleanupRecord(record, "out_of_lease", false);
        return;
      }

      // Push branch and open PR.
      await pushBranch({ worktreePath: worktree.worktreePath, branch: worktree.branch });
      const pr = await this.createPullRequest({
        repoFullName: this.repoFullName,
        headBranch: worktree.branch,
        baseBranch: this.defaultBranch,
        title: `[${taskId}] ${task.title}`.slice(0, 120),
        body: [
          `Automated PR created by \`roomagent-bridge\` for task \`${taskId}\`.`,
          "",
          "### Leased Paths",
          ...leasedPaths.map((p) => `- \`${p}\``),
          "",
          "### Changed Files",
          ...changed.files.map((f) => `- \`${f}\``),
        ].join("\n"),
        githubToken: this.config.githubToken,
        githubApiUrl: this.config.githubApiUrl,
        worktreePath: worktree.worktreePath,
      });

      const submitted = await this.client.artifactSubmit({
        task_id: taskId,
        kind: "github_pr",
        pr_url: pr.prUrl,
        changed_paths: changed.files,
        summary: `PR #${pr.prNumber} for ${task.title} (${changed.files.length} file(s))`,
        idempotency_key: makeIdempotencyKey(`sub_${taskId}`),
      });

      record.status = "submitted";
      record.artifactId = submitted.artifact_id;
      record.prUrl = pr.prUrl;
      record.prNumber = pr.prNumber;
      record.updatedAt = new Date().toISOString();
      this.state.tasks[taskId] = record;
      this.persistState();

      await this.safeRoomSay(
        roomId,
        `Submitted PR #${pr.prNumber} (${pr.prUrl}) for task ${taskId}; waiting for review & merge.`,
        taskId,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Task ${taskId} failed: ${msg}`);
      await this.safeFailTask(taskId, msg);
      await this.safeRoomSay(roomId, `Task ${taskId} failed: ${msg}`, taskId);
      const existingRecord = this.state.tasks[taskId];
      if (existingRecord) {
        await this.cleanupRecord(existingRecord, "error", false);
      } else {
        await this.safeReleaseLease(leaseId);
        if (worktree) {
          await cleanupTaskWorktree({
            repoPath: this.config.repoPath,
            worktreePath: worktree.worktreePath,
            branch: worktree.branch,
          });
        }
      }
    }
  }
}
