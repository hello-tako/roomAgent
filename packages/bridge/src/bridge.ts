import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { reconnectDelayMs } from "@ai-company/agent-client";
import { RoomReplyGuard, runChatReplyTurn, shouldReplyToRoomMessage } from "./chat-reply.js";
import { assertAgentCommandAllowed, extractSecretValues, type BridgeConfig } from "./config.js";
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
  buildAgentStreamUrl,
  committedStreamSeq,
  defaultWebSocketFactory,
  parseAgentStreamFrame,
  streamReconnectDelayMs,
  type AgentStreamFrame,
  type AgentStreamSocket,
  type AgentStreamSocketFactory,
} from "./stream-client.js";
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

    if (event.type === "task.cancelled") {
      cleanupMap.set(taskId, "cancelled");
      continue;
    }
    if (event.type === "task.assigned" || event.type === "review.requested") {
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
      if (
        (assignee === employeeId || (!assignee && event.data.dag_update === true)) &&
        (!state || CLAIMABLE_TASK_STATES.has(state))
      ) {
        assignedSet.add(taskId);
      }
    }
  }

  return {
    assignedTaskIds: [...assignedSet],
    cleanupTaskIds: [...cleanupMap.entries()].map(([taskId, reason]) => ({ taskId, reason })),
  };
}

export function makeIdempotencyKey(prefix: string): string {
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
  // The operation prefix contains the logical recipient/side effect identity.
  // Never add per-attempt randomness: a timeout followed by a retry must address
  // the same server-side operation.
  const digest = createHash("sha256").update(prefix).digest("hex").slice(0, 24);
  return `${safePrefix}_${digest}`.slice(0, 80);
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
  summarizeRoom?: (context: Record<string, unknown>) => Promise<string>;
  config: BridgeConfig;
  session: BridgeSession;
  client?: BridgeMcpClient;
  logger?: BridgeLogger;
  createPullRequest?: typeof openPullRequest;
  streamSocketFactory?: AgentStreamSocketFactory;
  enableStream?: boolean;
  streamReconnectDelayFn?: (attempt: number) => number;
}

interface QueuedTask {
  roomId: string;
  task: McpTaskItem;
}

export class RoomAgentBridge {
  private readonly summarizeRoom: RoomAgentBridgeOptions["summarizeRoom"];
  private cooldownUntil = 0;
  private cooldownTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly config: BridgeConfig;
  private readonly session: BridgeSession;
  private readonly client: BridgeMcpClient;
  private readonly logger: BridgeLogger;
  private readonly createPullRequest: typeof openPullRequest;
  private readonly streamSocketFactory: AgentStreamSocketFactory;
  private readonly enableStream: boolean;
  private readonly streamReconnectDelayFn: (attempt: number) => number;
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
  private streamConnected = false;
  private activeStreamSocket: AgentStreamSocket | null = null;
  private streamDisconnectWaiters: Array<() => void> = [];
  private initialStreamAttemptDone: Promise<void> = Promise.resolve();
  private resolveInitialStreamAttempt: (() => void) | null = null;
  private readonly seenMessageSeqs = new Set<string>();
  private readonly replyChainByRoom = new Map<string, Promise<void>>();
  private readonly replyGuard = new RoomReplyGuard();

  constructor(options: RoomAgentBridgeOptions) {
    this.summarizeRoom = options.summarizeRoom;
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
    this.streamSocketFactory = options.streamSocketFactory ?? defaultWebSocketFactory;
    this.enableStream = options.enableStream ?? true;
    this.streamReconnectDelayFn = options.streamReconnectDelayFn ?? streamReconnectDelayMs;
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
    const tpl = this.config.agents[this.config.agent];
    if (tpl) {
      const { command, args } = buildAgentArgv(tpl, "{prompt_file}");
      assertAgentCommandAllowed([command, ...args], this.config.executionMode ?? "readonly");
    }
    if ((this.config.executionMode ?? "readonly") === "autonomous") {
      this.logger.warn(
        "WARNING: Bridge is running in autonomous executionMode; unattended local commands/edits are enabled.",
      );
    }
  }

  private async heartbeat(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      for (const roomId of this.roomIds) {
        if (signal.aborted) return;
        const active = Object.values(this.state.tasks).filter(
          (t) => t.roomId === roomId && t.status === "running",
        ).length;
        await this.client
          .roomHeartbeat({
            room_id: roomId,
            state: active ? "online" : "idle",
            active_work_count: active,
            delivery_mode: "bridge",
          })
          .catch(() => this.logger.warn("Bridge heartbeat unavailable for " + roomId));
      }
      await abortableSleep(30_000, signal);
    }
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
      if (this.activeTasks.has(record.taskId)) continue;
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
        if (this.activeTasks.has(taskId) || this.state.tasks[taskId]) {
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
      if (!this.eligible(roomId, task)) {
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

  private setStreamConnected(connected: boolean): void {
    this.streamConnected = connected;
    if (!connected && this.streamDisconnectWaiters.length > 0) {
      const waiters = this.streamDisconnectWaiters;
      this.streamDisconnectWaiters = [];
      for (const resolveWaiter of waiters) {
        resolveWaiter();
      }
    }
  }

  private settleInitialStreamAttempt(): void {
    if (this.resolveInitialStreamAttempt) {
      const resolveFn = this.resolveInitialStreamAttempt;
      this.resolveInitialStreamAttempt = null;
      resolveFn();
    }
  }

  private waitForStreamDisconnect(signal: AbortSignal): Promise<void> {
    if (!this.streamConnected || signal.aborted) {
      return Promise.resolve();
    }
    return new Promise<void>((resolvePromise) => {
      const onDone = () => {
        signal.removeEventListener("abort", onDone);
        resolvePromise();
      };
      this.streamDisconnectWaiters.push(onDone);
      signal.addEventListener("abort", onDone, { once: true });
    });
  }

  async start(): Promise<void> {
    this.stopping = false;
    this.stopController = new AbortController();
    await this.initialize();
    await this.reconcileOnStartup();

    if (this.enableStream) {
      this.initialStreamAttemptDone = new Promise<void>((resolvePromise) => {
        this.resolveInitialStreamAttempt = resolvePromise;
      });
    } else {
      this.initialStreamAttemptDone = Promise.resolve();
      this.resolveInitialStreamAttempt = null;
    }

    this.loopPromises = [
      ...(this.enableStream ? [this.runStreamLoop(this.stopController.signal)] : []),
      ...this.roomIds.map((roomId) => this.runRoomWaitLoop(roomId, this.stopController!.signal)),
      this.heartbeat(this.stopController.signal),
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
    if (this.cooldownTimer) clearTimeout(this.cooldownTimer);
    this.logger.info("Stopping bridge: no longer accepting new tasks...");
    this.pendingQueue.length = 0;
    this.stopController?.abort();
    try {
      this.activeStreamSocket?.close(1000, "bridge_stopping");
    } catch {
      // Ignore close errors during shutdown.
    }
    this.activeStreamSocket = null;
    this.setStreamConnected(false);
    this.settleInitialStreamAttempt();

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

  private eligible(roomId: string, task: McpTaskItem): boolean {
    return (
      (task.work_kind === undefined || task.work_kind === "coding") &&
      this.roomIds.includes(roomId) &&
      !task.blocked_by?.length &&
      CLAIMABLE_TASK_STATES.has(task.state.toUpperCase()) &&
      (task.assignee_id === this.session.employee_id ||
        (task.assignee_id === null &&
          task.state === "QUEUED" &&
          Boolean(task.plan_id) &&
          Boolean(this.config.dagClaimRooms?.includes(roomId))))
    );
  }
  private enqueueTask(roomId: string, task: McpTaskItem): void {
    if (this.stopping) {
      return;
    }
    if (!this.eligible(roomId, task)) return;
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
    if (Date.now() < this.cooldownUntil) return;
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
          if (err instanceof McpToolError && err.code === "AGENT_COOLDOWN") {
            this.pauseClaims(Date.now() + (err.retryAfterMs ?? 60000));
            this.pendingQueue.push(next);
            return;
          }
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

  private pauseClaims(until: number) {
    if (!Number.isFinite(until) || until <= Date.now()) return;
    this.cooldownUntil = Math.max(until, this.cooldownUntil);
    if (this.cooldownTimer) clearTimeout(this.cooldownTimer);
    this.cooldownTimer = setTimeout(
      () => this.pumpQueue(),
      Math.min(this.cooldownUntil - Date.now() + 1, 2147483647),
    );
    this.cooldownTimer.unref();
  }
  private async handleStreamEvent(frame: AgentStreamFrame): Promise<void> {
    const data = frame.data;
    const taskId = typeof data.task_id === "string" ? data.task_id : null;

    if (frame.type === "AGENT_COOLDOWN") {
      this.pauseClaims(Date.parse(String(data.cooldown_until)));
      return;
    }
    if (frame.type === "memory.summary_due") {
      const room = typeof data.room_id === "string" ? data.room_id : null;
      if (!this.summarizeRoom || !room || !this.roomIds.includes(room)) return;
      const text = await this.summarizeRoom(await this.client.roomContext(room));
      if (
        !text.trim() ||
        Buffer.byteLength(text) > 4096 ||
        redactSecrets(text, this.secrets) !== text
      )
        return;
      await this.client.roomNote(
        room,
        text,
        ("summary_" + String(frame.event_id ?? data.source_event_from)).slice(0, 80),
      );
      return;
    }
    if (frame.type === "task.cancelled" && taskId) {
      const idx = this.pendingQueue.findIndex((n) => n.task.task_id === taskId);
      if (idx !== -1) {
        this.pendingQueue.splice(idx, 1);
        this.queuedOrActiveIds.delete(taskId);
      }
      const active = this.activeTasks.get(taskId);
      if (active) {
        active.controller.abort();
        await active.promise;
      }
      const record = this.state.tasks[taskId];
      if (record) {
        await this.cleanupRecord(record, "cancelled", true);
      }
      return;
    }

    if (frame.type === "artifact.status" && taskId) {
      const record = this.state.tasks[taskId];
      if (!record) {
        return;
      }
      const reviewState = typeof data.review_state === "string" ? data.review_state : "";
      const taskState = typeof data.task_state === "string" ? data.task_state.toUpperCase() : "";
      if (reviewState === "merged" || taskState === "COMPLETED") {
        await this.cleanupRecord(record, "merged", true);
      } else if (taskState === "CANCELLED" || taskState === "FAILED") {
        await this.cleanupRecord(record, taskState.toLowerCase(), true);
      } else {
        await this.checkSubmittedArtifact(record);
      }
      return;
    }

    if (frame.type === "lease.expiring") {
      const leaseId = typeof data.lease_id === "string" ? data.lease_id : null;
      if (leaseId && taskId) {
        const active = this.activeTasks.get(taskId);
        if (active && active.leaseId === leaseId) {
          try {
            await this.client.leaseRenew({
              lease_id: leaseId,
              ttl_s: this.config.leaseTtlS,
              idempotency_key: makeIdempotencyKey(`rnw_push_${taskId}`),
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.logger.warn(`Proactive lease renew on lease.expiring failed: ${msg}`);
          }
        }
      }
      return;
    }

    if (
      frame.type === "task.assigned" ||
      frame.type === "task.updated" ||
      frame.type === "review.requested"
    ) {
      if (!taskId) {
        return;
      }
      const state = typeof data.state === "string" ? data.state.toUpperCase() : "";
      if (TERMINAL_TASK_STATES.has(state)) {
        const record = this.state.tasks[taskId];
        if (record) {
          await this.cleanupRecord(record, state.toLowerCase(), true);
        }
        return;
      }
      if (this.stopping) {
        return;
      }
      const targetRoomIds =
        typeof data.room_id === "string" && data.room_id.length > 0 ? [data.room_id] : this.roomIds;
      for (const roomId of targetRoomIds) {
        if (!this.roomIds.includes(roomId)) continue;
        const { tasks } = await this.client.taskList({ room_id: roomId, limit: 50 });
        const task = tasks.find((t) => t.task_id === taskId);
        if (task) {
          if (TERMINAL_TASK_STATES.has(task.state.toUpperCase())) {
            const record = this.state.tasks[taskId];
            if (record) {
              await this.cleanupRecord(record, task.state.toLowerCase(), true);
            }
          } else if (frame.type === "review.requested" && task.state.toUpperCase() === "REVIEW") {
            this.logger.warn(`Unsupported REVIEW task ${taskId}: bridge requires human review.`);
            await this.safeRoomSay(
              roomId,
              `Review requested for task ${taskId}, but this bridge does not support human-review actions; no automatic transition was made.`,
              taskId,
            );
          } else if (
            (task.assignee_id === this.session.employee_id ||
              (!task.assignee_id && data.dag_update === true)) &&
            CLAIMABLE_TASK_STATES.has(task.state.toUpperCase())
          ) {
            this.enqueueTask(roomId, task);
          }
          break;
        }
      }
      return;
    }

    if (
      (frame.type === "room.message" ||
        frame.type === "message.created" ||
        frame.type === "mention.created") &&
      this.config.replyToMessages &&
      !this.stopping
    ) {
      const roomId = typeof data.room_id === "string" ? data.room_id : "";
      const rawSeq = typeof data.room_seq === "number" ? data.room_seq : frame.seq;
      const body = typeof data.body === "string" ? data.body : "";
      const actorType = typeof data.actor_type === "string" ? data.actor_type : "";
      const actorId = typeof data.actor_id === "string" ? data.actor_id : "";
      const actorRole = typeof data.actor_role === "string" ? data.actor_role : undefined;
      const bridgeAllowAgentTrigger = data.bridge_allow_agent_trigger === true;
      const replyDepth = typeof data.reply_depth === "number" ? data.reply_depth : undefined;
      if (!this.roomIds.includes(roomId) || typeof rawSeq !== "number" || rawSeq < 1) return;
      const key = `${roomId}:${rawSeq}`;
      if (this.seenMessageSeqs.has(key)) return;
      this.seenMessageSeqs.add(key);
      if (this.seenMessageSeqs.size > 500) {
        const first = this.seenMessageSeqs.values().next().value;
        if (first) this.seenMessageSeqs.delete(first);
      }
      this.replyGuard.observeRoomEvent(roomId, actorType);
      if (data.agent_turn_paused === true) return;
      let mentions = data.mentions;
      if (typeof data.mentions_json === "string") {
        try {
          mentions = JSON.parse(data.mentions_json);
        } catch {
          return;
        }
      }
      if (
        mentions !== undefined &&
        (!Array.isArray(mentions) || !mentions.every((id) => typeof id === "string"))
      )
        return;
      const trigger = this.config.replyTrigger ?? "mention";
      if (
        !shouldReplyToRoomMessage({
          body,
          mentions,
          actorType,
          actorId,
          actorRole,
          bridgeAllowAgentTrigger,
          allowExternalChatTrigger: this.config.allowExternalChatTrigger,
          allowAllRoomMembersTrigger: this.config.allowAllRoomMembersTrigger,
          replyDepth,
          maxReplyDepth: this.config.replyMaxDepth ?? 4,
          employeeId: this.session.employee_id,
          displayName: this.session.display_name,
          trigger,
        })
      ) {
        return;
      }
      const guard = this.replyGuard.canTriggerAndRecord({
        roomId,
        actorType,
        maxDepth: this.config.replyMaxDepth ?? 4,
        maxPerMinute: this.config.replyRateLimitPerMinute ?? 6,
      });
      if (!guard.allowed) {
        this.logger.warn(`Bridge reply suppressed (${roomId}#${rawSeq}): ${guard.reason}`);
        return;
      }
      const agentTemplate = this.config.agents[this.config.agent];
      if (!agentTemplate) return;
      const prev = this.replyChainByRoom.get(roomId) ?? Promise.resolve();
      const next = prev
        .then(() =>
          runChatReplyTurn({
            client: this.client,
            roomId,
            seq: rawSeq,
            senderId: actorId || actorType || "user",
            body,
            employeeId: this.session.employee_id,
            agentTemplate,
            executionMode: this.config.executionMode ?? "readonly",
            cwd: this.config.repoPath,
            timeoutMs: Math.min(this.config.agentTimeoutMs, 180_000),
            secrets: this.secrets,
            envDenylist: this.config.agentEnvDenylist,
            envAllowlist: this.config.agentEnvAllowlist,
          }),
        )
        .then((result) => {
          if (!result.replied)
            this.logger.warn(`Bridge reply failed (${roomId}#${rawSeq}): ${result.reason}`);
        });
      this.replyChainByRoom.set(
        roomId,
        next.catch(() => {}),
      );
      try {
        await next;
      } catch (err) {
        this.seenMessageSeqs.delete(key);
        throw err;
      }
    }
  }

  private async runStreamLoop(signal: AbortSignal): Promise<void> {
    let attempt = 0;

    while (!signal.aborted) {
      const url = buildAgentStreamUrl(
        this.config.url || this.session.url,
        this.session.org_id,
        this.session.employee_id,
        this.state.streamSeq,
      );
      const headers: Record<string, string> = {
        ...this.config.extraHeaders,
        Authorization: `Bearer ${this.session.bearer}`,
        "x-employee-id": this.session.employee_id,
      };

      let opened = false;
      try {
        await new Promise<void>((resolveClosed) => {
          let settled = false;
          let chain = Promise.resolve();
          const finish = () => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", onAbort);
            this.activeStreamSocket = null;
            this.setStreamConnected(false);
            this.settleInitialStreamAttempt();
            void chain.then(resolveClosed);
          };
          let socket: AgentStreamSocket;
          try {
            socket = this.streamSocketFactory(url, headers);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.logger.warn(`Agent stream socket creation failed: ${msg}`);
            this.settleInitialStreamAttempt();
            resolveClosed();
            return;
          }
          this.activeStreamSocket = socket;

          const onAbort = () => {
            try {
              socket.close(1000, "bridge_stopping");
            } catch {
              // ignore
            }
            finish();
          };

          signal.addEventListener("abort", onAbort, { once: true });

          socket.addEventListener("open", () => {
            if (settled) return;
            opened = true;
            attempt = 0;
            this.setStreamConnected(true);
            this.settleInitialStreamAttempt();
            this.logger.info(`Connected to real-time agent stream (${this.session.employee_id}).`);
          });

          socket.addEventListener("message", (event) => {
            const frame = parseAgentStreamFrame(event.data);
            if (!frame) {
              return;
            }
            if (frame.type === "ping") {
              try {
                socket.send(JSON.stringify({ type: "pong", ts: Date.now() }));
              } catch {
                // ignore
              }
              return;
            }
            chain = chain
              .then(async () => {
                if (settled || signal.aborted) return;
                const resync = frame.type === "resync_required";
                if (frame.type === "stream.ready") {
                  if (
                    this.state.streamSeq === undefined &&
                    typeof frame.data.latest_seq === "number" &&
                    Number.isSafeInteger(frame.data.latest_seq) &&
                    frame.data.latest_seq >= 0
                  ) {
                    saveState(this.config.statePath, {
                      ...this.state,
                      streamSeq: frame.data.latest_seq,
                    });
                    this.state.streamSeq = frame.data.latest_seq;
                  }
                  return;
                }
                const seq = resync ? frame.data.latest_seq : frame.seq;
                if (
                  seq !== undefined &&
                  (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0)
                ) {
                  throw new Error("Invalid stream sequence");
                }
                const current = this.state.streamSeq;
                if (!resync && seq !== undefined && current !== undefined && seq <= current) return;
                if (resync) {
                  if (seq === undefined) throw new Error("Missing resync cursor");
                  await this.reconcileOnStartup();
                } else {
                  await this.handleStreamEvent(frame);
                }
                if (signal.aborted) return;
                // Only an explicit resync can reset a future cursor after a server reset.
                const committed = resync ? seq : committedStreamSeq(current, seq);
                if (committed !== undefined && committed !== current) {
                  saveState(this.config.statePath, { ...this.state, streamSeq: committed });
                  this.state.streamSeq = committed;
                }
              })
              .catch((err: unknown) => {
                // Fence queued frames even if close is delayed or throws.
                finish();
                try {
                  socket.close(4000, "stream.handler_failed");
                } catch {
                  /* already closed */
                }
                this.logger.warn(
                  `Stream handler failed (${frame.type}): ${err instanceof Error ? err.message : String(err)}`,
                );
              });
          });

          socket.addEventListener("error", () => {
            if (!opened) {
              this.logger.warn("Agent stream connection error; falling back to room_wait.");
            }
          });

          socket.addEventListener("close", (ev) => {
            if (opened && !signal.aborted) {
              this.logger.warn(
                `Agent stream disconnected (code=${String(ev.code ?? "unknown")}); falling back to room_wait while reconnecting.`,
              );
            }
            finish();
          });
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Agent stream loop error: ${msg}`);
        this.setStreamConnected(false);
        this.settleInitialStreamAttempt();
      }

      if (signal.aborted) {
        break;
      }
      attempt += 1;
      const delayMs = this.streamReconnectDelayFn(attempt);
      await abortableSleep(delayMs, signal);
    }
  }

  private async runRoomWaitLoop(roomId: string, signal: AbortSignal): Promise<void> {
    let attempt = 0;
    let lastPollAt = 0;

    // Give primary WebSocket stream a brief chance to establish before initial fallback poll.
    if (this.enableStream) {
      await Promise.race([this.initialStreamAttemptDone, abortableSleep(1_500, signal)]);
    }

    while (!signal.aborted) {
      // Pause room_wait fallback while the real-time WebSocket stream is connected.
      if (this.enableStream && this.streamConnected) {
        await this.waitForStreamDisconnect(signal);
        continue;
      }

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

        if (signal.aborted) break;
        const trackedIds = new Set(Object.keys(this.state.tasks));
        const filtered = filterBridgeEvents(waited.events, this.session.employee_id, trackedIds);

        for (const event of waited.events) {
          if (
            event.type === "memory.summary_due" ||
            event.type === "AGENT_COOLDOWN" ||
            event.type === "review.requested"
          ) {
            await this.handleStreamEvent(event);
          } else if (
            (event.type === "message.created" ||
              event.type === "room.message" ||
              event.type === "mention.created") &&
            this.config.replyToMessages
          ) {
            await this.handleStreamEvent({
              ...event,
              data: { ...event.data, room_id: roomId, room_seq: event.seq },
            });
          }
        }
        for (const cleanup of filtered.cleanupTaskIds) {
          if (cleanup.reason === "cancelled") {
            await this.handleStreamEvent({
              type: "task.cancelled",
              data: { task_id: cleanup.taskId },
            });
            continue;
          }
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
        // room_wait has the same at-least-once contract as the WebSocket.
        // Advance the cursor only after every event in the batch was handled.
        if (!signal.aborted && waited.next_seq > sinceSeq) {
          const cursorByRoom = { ...this.state.cursorByRoom, [roomId]: waited.next_seq };
          saveState(this.config.statePath, { ...this.state, cursorByRoom });
          this.state.cursorByRoom = cursorByRoom;
        }
        attempt = 0;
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

    if (state === "CREATED" || (state === "QUEUED" && !task.assignee_id)) {
      try {
        const claimed = await this.client.taskClaim({
          task_id: task.task_id,
          idempotency_key: makeIdempotencyKey(`claim_${task.task_id}`),
        });
        state = claimed.state.toUpperCase();
      } catch (err) {
        if (
          err instanceof McpToolError &&
          (err.code === "TASK_STATE" ||
            err.code === "FORBIDDEN" ||
            err.code === "DEPENDENCY_PENDING")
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

    if (state === "ACKNOWLEDGED" || state === "REVISION") {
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

    if (signal.aborted || task.blocked_by?.length) return;
    const ready = await this.transitionTaskToWorking(task);
    if (!ready || signal.aborted) {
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

      if (signal.aborted) return;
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
      const { command, args, useStdin } = buildAgentArgv(template, promptFilePath);
      assertAgentCommandAllowed([command, ...args], this.config.executionMode);
      const stdinContent = useStdin ? readFileSync(promptFilePath, "utf8") : undefined;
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
        ...(stdinContent !== undefined ? { stdinContent } : {}),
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

      if (runResult.aborted || signal.aborted) {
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
