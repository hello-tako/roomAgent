import {
  BridgeMcpClient,
  McpToolError,
  type ArtifactStatusResult,
  type ArtifactSubmitResult,
  type LeaseItem,
  type McpRoomEvent,
  type McpTaskItem,
  type RepoListItem,
  type RoomWaitResult,
  type RoomWhoamiResult,
} from "../src/mcp-client.js";

export class MockMcpServerClient extends BridgeMcpClient {
  readonly roomId = "room_" + "1".repeat(32);
  readonly employeeId = "emp_" + "2".repeat(32);
  readonly orgId = "org_" + "3".repeat(32);
  readonly repoFullName = "hello-tako/mock-repo";

  seq = 0;
  readonly events: McpRoomEvent[] = [];
  readonly tasks = new Map<string, McpTaskItem>();
  readonly leases = new Map<string, LeaseItem>();
  readonly artifacts = new Map<
    string,
    {
      artifactId: string;
      taskId: string;
      prUrl: string;
      prNumber: number;
      merged: boolean;
    }
  >();
  readonly messages: Array<{ roomId: string; text: string; taskId?: string }> = [];
  readonly taskNotes: Array<{ taskId: string; transition: string; note?: string }> = [];
  leaseCounter = 0;
  artifactCounter = 0;
  private waiters: Array<() => void> = [];

  constructor() {
    super({ url: "https://mock-mcp.example.test/mcp" });
  }

  pushEvent(type: string, data: Record<string, unknown>): McpRoomEvent {
    this.seq += 1;
    const ev: McpRoomEvent = {
      v: 1,
      type,
      event_id: `evt_${this.seq}`,
      seq: this.seq,
      data,
    };
    this.events.push(ev);
    for (const wake of this.waiters.splice(0)) {
      wake();
    }
    return ev;
  }

  addAssignedTask(input: {
    taskId: string;
    title: string;
    objective: string;
    paths?: string[];
  }): void {
    const now = new Date().toISOString();
    this.tasks.set(input.taskId, {
      task_id: input.taskId,
      title: input.title,
      objective: input.objective,
      state: "QUEUED",
      assignee_id: this.employeeId,
      handoff_count: 0,
      human_review_required: false,
      pause_reason: null,
      created_at: now,
      updated_at: now,
      ...(input.paths ? { paths: input.paths } : {}),
    });
    this.pushEvent("task.assigned", {
      task_id: input.taskId,
      assignee_id: this.employeeId,
      title: input.title,
      state: "QUEUED",
    });
  }

  markArtifactMerged(taskId: string): void {
    const art = [...this.artifacts.values()].find((a) => a.taskId === taskId);
    if (!art) {
      throw new Error(`No artifact found for ${taskId}`);
    }
    art.merged = true;
    const task = this.tasks.get(taskId);
    if (task) {
      task.state = "COMPLETED";
    }
    this.pushEvent("artifact.merged", {
      artifact_id: art.artifactId,
      task_id: taskId,
      pr_number: art.prNumber,
    });
  }

  override async roomHeartbeat(input: Parameters<BridgeMcpClient["roomHeartbeat"]>[0]) {
    return { ok: true, state: input.state ?? "online" };
  }

  override async roomWhoami(): Promise<RoomWhoamiResult> {
    return {
      joined: true,
      employee_id: this.employeeId,
      org_id: this.orgId,
      role: "employee",
      scopes: ["room.read", "room.message.send", "task.read", "task.accept", "artifact.create"],
      rooms: [{ id: this.roomId, name: "Engineering" }],
    };
  }

  override async repoList(): Promise<{ repositories: RepoListItem[] }> {
    return {
      repositories: [{ repo_full_name: this.repoFullName, default_branch: "main" }],
    };
  }

  override async roomWait(input: {
    room_id: string;
    since_seq: number;
    timeout_ms?: number;
  }): Promise<RoomWaitResult> {
    const available = this.events.filter((e) => e.seq > input.since_seq);
    if (available.length > 0) {
      return {
        events: available,
        next_seq: available[available.length - 1]!.seq,
        room_state: "active",
        truncated: false,
      };
    }
    await new Promise<void>((resolveWait) => {
      const timer = setTimeout(resolveWait, Math.min(input.timeout_ms ?? 200, 150));
      this.waiters.push(() => {
        clearTimeout(timer);
        resolveWait();
      });
    });
    const after = this.events.filter((e) => e.seq > input.since_seq);
    return {
      events: after,
      next_seq: after.length > 0 ? after[after.length - 1]!.seq : input.since_seq,
      room_state: "active",
      truncated: false,
    };
  }

  override async roomContext(): Promise<Record<string, unknown>> {
    return { room: { id: this.roomId, name: "Engineering", status: "active" } };
  }

  override async roomSay(input: {
    room_id: string;
    text: string;
    task_id?: string;
    idempotency_key: string;
  }): Promise<{ seq: number; event_id: string }> {
    this.messages.push({
      roomId: input.room_id,
      text: input.text,
      ...(input.task_id ? { taskId: input.task_id } : {}),
    });
    this.seq += 1;
    return { seq: this.seq, event_id: `evt_say_${this.seq}` };
  }

  override async taskList(): Promise<{ tasks: McpTaskItem[] }> {
    return { tasks: [...this.tasks.values()] };
  }

  override async taskClaim(input: {
    task_id: string;
    idempotency_key: string;
  }): Promise<{ task_id: string; state: string; assignee_id: string; duplicate: boolean }> {
    const task = this.tasks.get(input.task_id);
    if (!task) {
      throw new McpToolError("NOT_FOUND", "Task not found");
    }
    task.state = "DELIVERED";
    task.assignee_id = this.employeeId;
    return {
      task_id: task.task_id,
      state: task.state,
      assignee_id: this.employeeId,
      duplicate: false,
    };
  }

  override async taskUpdate(input: {
    task_id: string;
    transition:
      "deliver" | "ack" | "start" | "submit" | "request_revision" | "complete" | "fail" | "cancel";
    note?: string;
    idempotency_key: string;
  }): Promise<{ task_id: string; state: string; duplicate: boolean }> {
    const task = this.tasks.get(input.task_id);
    if (!task) {
      throw new McpToolError("NOT_FOUND", "Task not found");
    }
    this.taskNotes.push({
      taskId: input.task_id,
      transition: input.transition,
      ...(input.note ? { note: input.note } : {}),
    });
    const map: Record<string, string> = {
      deliver: "DELIVERED",
      ack: "ACKNOWLEDGED",
      start: "WORKING",
      submit: "REVIEW",
      complete: "COMPLETED",
      fail: "FAILED",
      cancel: "CANCELLED",
    };
    task.state = map[input.transition] ?? task.state;
    return { task_id: task.task_id, state: task.state, duplicate: false };
  }

  override async leaseAcquire(input: {
    task_id: string;
    repo: string;
    paths: string[];
    ttl_s?: number;
    idempotency_key: string;
  }): Promise<LeaseItem & { duplicate: boolean }> {
    this.leaseCounter += 1;
    const lease: LeaseItem = {
      lease_id: `lse_${String(this.leaseCounter).padStart(32, "0")}`,
      task_id: input.task_id,
      room_id: this.roomId,
      employee_id: this.employeeId,
      repo: input.repo,
      paths: input.paths,
      status: "active",
      acquired_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + (input.ttl_s ?? 600) * 1000).toISOString(),
    };
    this.leases.set(lease.lease_id, lease);
    return { ...lease, duplicate: false };
  }

  override async leaseRenew(input: {
    lease_id: string;
    ttl_s?: number;
    idempotency_key: string;
  }): Promise<LeaseItem & { duplicate: boolean }> {
    const lease = this.leases.get(input.lease_id);
    if (!lease) {
      throw new McpToolError("NOT_FOUND", "Lease not found");
    }
    lease.expires_at = new Date(Date.now() + (input.ttl_s ?? 600) * 1000).toISOString();
    return { ...lease, duplicate: false };
  }

  override async leaseRelease(input: {
    lease_id: string;
    idempotency_key: string;
  }): Promise<{ lease_id: string; status: string; duplicate: boolean }> {
    const lease = this.leases.get(input.lease_id);
    if (!lease) {
      throw new McpToolError("NOT_FOUND", "Lease not found");
    }
    lease.status = "released";
    return { lease_id: lease.lease_id, status: "released", duplicate: false };
  }

  override async artifactSubmit(input: {
    task_id: string;
    kind: "github_pr";
    pr_url: string;
    changed_paths?: string[];
    summary: string;
    idempotency_key: string;
  }): Promise<ArtifactSubmitResult> {
    this.artifactCounter += 1;
    const artifactId = `art_${String(this.artifactCounter).padStart(32, "0")}`;
    const prNum = Number(/\/pull\/(\d+)$/.exec(input.pr_url)?.[1] ?? this.artifactCounter);
    this.artifacts.set(artifactId, {
      artifactId,
      taskId: input.task_id,
      prUrl: input.pr_url,
      prNumber: prNum,
      merged: false,
    });
    const task = this.tasks.get(input.task_id);
    if (task) {
      task.state = "REVIEW";
    }
    return {
      task_id: input.task_id,
      state: "REVIEW",
      kind: "github_pr",
      artifact_id: artifactId,
      version: 1,
      pr_url: input.pr_url,
      repo: this.repoFullName,
      pr_number: prNum,
      changed_paths: input.changed_paths ?? [],
    };
  }

  override async artifactStatus(input: {
    task_id: string;
    artifact_id: string;
  }): Promise<ArtifactStatusResult> {
    const art = this.artifacts.get(input.artifact_id);
    const task = this.tasks.get(input.task_id);
    if (!art || !task) {
      throw new McpToolError("NOT_FOUND", "Artifact not found");
    }
    return {
      task_id: input.task_id,
      task_state: task.state,
      artifact_id: art.artifactId,
      repo: this.repoFullName,
      pr_number: art.prNumber,
      pr_url: art.prUrl,
      head_sha: "a".repeat(40),
      ci_state: "success",
      review_state: art.merged ? "merged" : "unknown",
      mergeable: true,
      lease_check: "ok",
      violation_paths: [],
      total_violation_paths: 0,
      updated_at: new Date().toISOString(),
    };
  }
}
