import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { RoomAgentBridge } from "../src/bridge.js";
import type { BridgeConfig } from "../src/config.js";
import { loadState, saveState, type BridgeSession } from "../src/session.js";
import type { AgentStreamSocket } from "../src/stream-client.js";
import { createTaskWorktree, runGit } from "../src/worktree.js";
import { createTempGitRepoFixture, type TempGitRepoFixture } from "./git-fixture.js";
import { MockMcpServerClient } from "./mock-mcp.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT_SCRIPT = resolve(HERE, "fixtures", "mock-agent.mjs");

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

async function waitFor(check: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function makeConfig(
  fixture: TempGitRepoFixture,
  agentMode: "ok" | "out_of_lease" | "sleep",
  overrides: Partial<BridgeConfig> = {},
): BridgeConfig {
  return {
    url: "https://mock-mcp.example.test/mcp",
    repoPath: fixture.repoDir,
    worktreeDir: fixture.worktreeDir,
    maxConcurrent: 2,
    agent: "mock",
    executionMode: "autonomous",
    agents: {
      mock: `${process.execPath} ${MOCK_AGENT_SCRIPT} ${agentMode} {prompt_file}`,
    },
    extraHeaders: {},
    agentTimeoutMs: 10_000,
    leaseTtlS: 300,
    leaseRenewIntervalMs: 5_000,
    pollTimeoutMs: 150,
    pollFloorMs: 50,
    artifactPollIntervalMs: 100,
    shutdownGraceMs: 1_000,
    roomIds: [],
    repoFullName: "hello-tako/mock-repo",
    defaultBranch: "main",
    defaultLeasePaths: [],
    githubToken: null,
    githubApiUrl: "https://api.github.example.test",
    sessionPath: resolve(fixture.rootDir, "bridge.json"),
    statePath: fixture.statePath,
    agentEnvDenylist: [],
    agentEnvAllowlist: [],
    ...overrides,
  };
}

function makeSession(mock: MockMcpServerClient): BridgeSession {
  return {
    url: "https://mock-mcp.example.test/mcp",
    bearer: "b".repeat(64),
    employee_id: mock.employeeId,
    org_id: mock.orgId,
    role: "employee",
    display_name: "bridge-test",
    room_ids: [mock.roomId],
    joined_at: new Date().toISOString(),
  };
}

describe("roomagent-bridge integration", () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    for (const root of tempRoots.splice(0)) {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("consumes a three-node local task_plan, respects cooldown and runs only dependency-ready nodes", async () => {
    const fixture = await createTempGitRepoFixture();
    tempRoots.push(fixture.rootDir);
    const mock = new MockMcpServerClient();
    const ids = ["a", "b", "c"].map((c) => "tsk_" + c.repeat(32));
    // Local MCP contract fixture, real child process, local Git remote and disposable worktrees.
    const plan = (tasks: Array<{ key: string; depends_on: string[] }>) =>
      tasks.map((n) => {
        mock.addAssignedTask({
          taskId: n.key,
          title: n.key,
          objective: "Update module.\npaths: src/alpha/**",
        });
        mock.tasks.get(n.key)!.blocked_by = n.depends_on;
        return n.key;
      });
    const [a, b, c] = ids as [string, string, string];
    plan([
      { key: a, depends_on: [] },
      { key: b, depends_on: [a] },
      { key: c, depends_on: [b] },
    ]);
    mock.tasks.get(a)!.blocked_by = ["pending"];
    const bridge = new RoomAgentBridge({
      config: makeConfig(fixture, "ok"),
      session: makeSession(mock),
      client: mock,
      enableStream: false,
      logger: silentLogger,
      createPullRequest: async (i) => ({
        prNumber: 42,
        prUrl: "https://github.com/example/demo/pull/42",
        repoFullName: i.repoFullName,
      }),
    });
    await bridge.start();
    try {
      mock.pushEvent("AGENT_COOLDOWN", {
        cooldown_until: new Date(Date.now() + 500).toISOString(),
      });
      await waitFor(
        () => (bridge as unknown as { cooldownUntil: number }).cooldownUntil > Date.now(),
      );
      for (const [i, id] of ids.entries()) {
        if (i > 0) mock.markArtifactMerged(ids[i - 1]!);
        mock.tasks.get(id)!.blocked_by = [];
        mock.pushEvent("task.updated", {
          task_id: id,
          state: "QUEUED",
          room_id: mock.roomId,
          assignee_id: mock.employeeId,
        });
        if (!i) {
          await new Promise((r) => setTimeout(r, 80));
          expect(mock.leases.size).toBe(0);
        }
        await waitFor(() => mock.artifacts.size === i + 1);
        expect([...mock.artifacts.values()].map((x) => x.taskId)).toEqual(ids.slice(0, i + 1));
      }
    } finally {
      await bridge.stop();
    }
  }, 30000);

  it("runs 2 concurrent tasks in separate worktrees, submits 2 PRs, and cleans up after merge", async () => {
    const fixture = await createTempGitRepoFixture();
    tempRoots.push(fixture.rootDir);

    const mock = new MockMcpServerClient();
    let prCounter = 100;
    const createdPrHeads: string[] = [];

    const taskA = "tsk_" + "a".repeat(32);
    const taskB = "tsk_" + "b".repeat(32);
    mock.addAssignedTask({
      taskId: taskA,
      title: "Update alpha module",
      objective: "Edit alpha files.\npaths: src/alpha/**",
    });
    mock.addAssignedTask({
      taskId: taskB,
      title: "Update beta module",
      objective: "Edit beta files.\npaths: src/beta/**",
    });

    const bridge = new RoomAgentBridge({
      config: makeConfig(fixture, "ok"),
      session: makeSession(mock),
      client: mock,
      logger: silentLogger,
      createPullRequest: async (input) => {
        prCounter += 1;
        createdPrHeads.push(input.headBranch);
        return {
          prNumber: prCounter,
          prUrl: ["https:", "", "github.com", input.repoFullName, "pull", String(prCounter)].join(
            "/",
          ),
          repoFullName: input.repoFullName,
        };
      },
    });

    await bridge.start();
    try {
      await waitFor(() => mock.artifacts.size === 2);

      expect(createdPrHeads.sort()).toEqual([`agent/${taskA}`, `agent/${taskB}`].sort());
      expect(existsSync(resolve(fixture.worktreeDir, taskA))).toBe(true);
      expect(existsSync(resolve(fixture.worktreeDir, taskB))).toBe(true);

      const remoteHeads = await runGit(["branch", "--list"], fixture.bareDir);
      expect(remoteHeads).toContain(`agent/${taskA}`);
      expect(remoteHeads).toContain(`agent/${taskB}`);

      mock.markArtifactMerged(taskA);
      mock.markArtifactMerged(taskB);

      await waitFor(
        () =>
          !existsSync(resolve(fixture.worktreeDir, taskA)) &&
          !existsSync(resolve(fixture.worktreeDir, taskB)),
      );

      for (const lease of mock.leases.values()) {
        expect(lease.status).toBe("released");
      }
    } finally {
      await bridge.stop();
    }
  });

  it("blocks push and fails task when agent edits files outside lease", async () => {
    const fixture = await createTempGitRepoFixture();
    tempRoots.push(fixture.rootDir);

    const mock = new MockMcpServerClient();
    let prCalls = 0;

    const taskId = "tsk_" + "c".repeat(32);
    mock.addAssignedTask({
      taskId,
      title: "Alpha only task",
      objective: "Only touch src/alpha/**\npaths: src/alpha/**",
    });

    const bridge = new RoomAgentBridge({
      config: makeConfig(fixture, "out_of_lease"),
      session: makeSession(mock),
      client: mock,
      logger: silentLogger,
      createPullRequest: async () => {
        prCalls += 1;
        throw new Error("Should not create PR for out-of-lease edit");
      },
    });

    await bridge.start();
    try {
      await waitFor(
        () =>
          mock.tasks.get(taskId)?.state === "FAILED" &&
          !existsSync(resolve(fixture.worktreeDir, taskId)),
      );

      expect(prCalls).toBe(0);
      expect(mock.artifacts.size).toBe(0);

      const failNote = mock.taskNotes.find((n) => n.taskId === taskId && n.transition === "fail");
      expect(failNote?.note).toContain("README.md");

      const remoteHeads = await runGit(["branch", "--list"], fixture.bareDir);
      expect(remoteHeads).not.toContain(`agent/${taskId}`);
      expect(existsSync(resolve(fixture.worktreeDir, taskId))).toBe(false);
    } finally {
      await bridge.stop();
    }
  });

  it("kills agent and fails task when execution exceeds timeout", async () => {
    const fixture = await createTempGitRepoFixture();
    tempRoots.push(fixture.rootDir);

    const mock = new MockMcpServerClient();
    const taskId = "tsk_" + "d".repeat(32);
    mock.addAssignedTask({
      taskId,
      title: "Slow task",
      objective: "paths: src/alpha/**",
    });

    const bridge = new RoomAgentBridge({
      config: makeConfig(fixture, "sleep", { agentTimeoutMs: 250 }),
      session: makeSession(mock),
      client: mock,
      logger: silentLogger,
    });

    await bridge.start();
    try {
      await waitFor(
        () =>
          mock.tasks.get(taskId)?.state === "FAILED" &&
          !existsSync(resolve(fixture.worktreeDir, taskId)),
      );
      const failNote = mock.taskNotes.find((n) => n.taskId === taskId && n.transition === "fail");
      expect(failNote?.note).toContain("agent_timeout");
      expect(existsSync(resolve(fixture.worktreeDir, taskId))).toBe(false);
    } finally {
      await bridge.stop();
    }
  });

  it("cleans up orphaned worktrees and interrupted running tasks on startup", async () => {
    const fixture = await createTempGitRepoFixture();
    tempRoots.push(fixture.rootDir);

    const mock = new MockMcpServerClient();

    const orphanTaskId = "tsk_" + "e".repeat(32);
    const orphanWt = await createTaskWorktree({
      repoPath: fixture.repoDir,
      worktreeDir: fixture.worktreeDir,
      taskId: orphanTaskId,
      defaultBranch: "main",
    });

    const crashedTaskId = "tsk_" + "f".repeat(32);
    mock.addAssignedTask({
      taskId: crashedTaskId,
      title: "Interrupted task",
      objective: "paths: src/beta/**",
    });
    const crashedWt = await createTaskWorktree({
      repoPath: fixture.repoDir,
      worktreeDir: fixture.worktreeDir,
      taskId: crashedTaskId,
      defaultBranch: "main",
    });
    const lease = await mock.leaseAcquire({
      task_id: crashedTaskId,
      repo: mock.repoFullName,
      paths: ["src/beta/**"],
      idempotency_key: "seed_lease_crash_1",
    });

    saveState(fixture.statePath, {
      cursorByRoom: {},
      tasks: {
        [crashedTaskId]: {
          taskId: crashedTaskId,
          roomId: mock.roomId,
          title: "Interrupted task",
          worktreePath: crashedWt.worktreePath,
          branch: crashedWt.branch,
          leaseId: lease.lease_id,
          repo: mock.repoFullName,
          paths: ["src/beta/**"],
          status: "running",
          updatedAt: new Date().toISOString(),
        },
      },
    });

    const bridge = new RoomAgentBridge({
      config: makeConfig(fixture, "ok"),
      session: makeSession(mock),
      client: mock,
      logger: silentLogger,
    });

    await bridge.initialize();
    await bridge.reconcileOnStartup();

    expect(existsSync(orphanWt.worktreePath)).toBe(false);
    expect(existsSync(crashedWt.worktreePath)).toBe(false);
    expect(mock.tasks.get(crashedTaskId)?.state).toBe("FAILED");
    expect(mock.leases.get(lease.lease_id)?.status).toBe("released");
  });

  it("receives pushed task via WebSocket stream in < 2s without room_wait and falls back to room_wait on WS error", async () => {
    const fixture = await createTempGitRepoFixture();
    tempRoots.push(fixture.rootDir);

    const mock = new MockMcpServerClient();
    let roomWaitCalls = 0;
    const origRoomWait = mock.roomWait.bind(mock);
    mock.roomWait = async (params) => {
      roomWaitCalls += 1;
      return origRoomWait(params);
    };

    const createdSockets: Array<{
      url: string;
      headers: Record<string, string>;
      sent: string[];
      emitOpen: () => void;
      emitMessage: (payload: unknown) => void;
      emitError: () => void;
      emitClose: (code?: number) => void;
    }> = [];

    const socketFactory = (url: string, headers: Record<string, string>): AgentStreamSocket => {
      const listeners = new Map<string, Array<(ev?: unknown) => void>>();
      const sent: string[] = [];
      const ctrl = {
        url,
        headers,
        sent,
        emitOpen: () => {
          for (const fn of listeners.get("open") ?? []) fn();
        },
        emitMessage: (payload: unknown) => {
          const data = typeof payload === "string" ? payload : JSON.stringify(payload);
          for (const fn of listeners.get("message") ?? []) fn({ data });
        },
        emitError: () => {
          for (const fn of listeners.get("error") ?? []) fn(new Error("ws_err"));
        },
        emitClose: (code = 1006) => {
          for (const fn of listeners.get("close") ?? []) fn({ code });
        },
      };
      createdSockets.push(ctrl);
      if (createdSockets.length === 1) {
        queueMicrotask(() => ctrl.emitOpen());
      } else {
        // Subsequent reconnect attempts fail immediately to exercise room_wait fallback
        queueMicrotask(() => {
          ctrl.emitError();
          ctrl.emitClose(1006);
        });
      }
      return {
        send: (data: string) => {
          sent.push(data);
        },
        close: (code?: number) => {
          ctrl.emitClose(code ?? 1000);
        },
        addEventListener: (type: string, listener: (ev?: unknown) => void) => {
          const list = listeners.get(type) ?? [];
          list.push(listener);
          listeners.set(type, list);
        },
      } as AgentStreamSocket;
    };

    let prNum = 500;
    const bridge = new RoomAgentBridge({
      config: makeConfig(fixture, "ok"),
      session: makeSession(mock),
      client: mock,
      logger: silentLogger,
      streamSocketFactory: socketFactory,
      streamReconnectDelayFn: () => 200,
      createPullRequest: async (input) => {
        prNum += 1;
        return {
          prNumber: prNum,
          prUrl: `https://github.com/${input.repoFullName}/pull/${prNum}`,
          repoFullName: input.repoFullName,
        };
      },
    });

    await bridge.start();
    try {
      await waitFor(() => createdSockets.length >= 1);
      const firstSocket = createdSockets[0]!;
      expect(firstSocket.url).toContain(`/orgs/${mock.orgId}/agents/${mock.employeeId}/stream`);
      expect(firstSocket.headers["x-employee-id"]).toBe(mock.employeeId);
      expect(firstSocket.headers.Authorization).toBe(`Bearer ${"b".repeat(64)}`);

      // Heartbeat ping -> bridge responds with pong
      firstSocket.emitMessage({ v: 1, type: "ping", data: { ts: Date.now() } });
      expect(firstSocket.sent.some((s) => s.includes('"type":"pong"'))).toBe(true);

      // Push task.assigned via WS stream -> bridge picks it up in < 2s without room_wait
      const pushedTaskId = "tsk_" + "9".repeat(32);
      mock.addAssignedTask({
        taskId: pushedTaskId,
        title: "Pushed via WS",
        objective: "paths: src/alpha/**",
      });
      const pushStart = Date.now();
      firstSocket.emitMessage({
        v: 1,
        type: "task.assigned",
        seq: 1,
        data: { task_id: pushedTaskId, room_id: mock.roomId, state: "QUEUED" },
      });

      await waitFor(() => mock.artifacts.size === 1, 2_000);
      expect(Date.now() - pushStart).toBeLessThan(2_000);
      expect(roomWaitCalls).toBe(0);
      expect(loadState(fixture.statePath).streamSeq).toBe(1);

      // Disconnect WS -> bridge falls back to room_wait and processes a second task
      firstSocket.emitError();
      firstSocket.emitClose(1006);

      const fallbackTaskId = "tsk_" + "8".repeat(32);
      mock.addAssignedTask({
        taskId: fallbackTaskId,
        title: "Fallback via room_wait",
        objective: "paths: src/beta/**",
      });

      await waitFor(() => mock.artifacts.size === 2 && roomWaitCalls > 0);
      expect(roomWaitCalls).toBeGreaterThan(0);
    } finally {
      await bridge.stop();
    }
  });

  it("reconnects from the last committed cursor when a stream handler fails", async () => {
    const fixture = await createTempGitRepoFixture();
    tempRoots.push(fixture.rootDir);
    const mock = new MockMcpServerClient();
    const originalTaskList = mock.taskList.bind(mock);
    let failTaskList = false;
    mock.taskList = async () => {
      if (failTaskList) {
        failTaskList = false;
        throw new Error("synthetic task_list failure");
      }
      return originalTaskList();
    };

    const createdSockets: Array<{
      url: string;
      emitMessage: (payload: unknown) => void;
      emitOpen: () => void;
    }> = [];
    const socketFactory = (url: string, headers: Record<string, string>): AgentStreamSocket => {
      void headers;
      const listeners = new Map<string, Array<(ev?: unknown) => void>>();
      const ctrl = {
        url,
        emitOpen: () => {
          for (const fn of listeners.get("open") ?? []) fn();
        },
        emitMessage: (payload: unknown) => {
          const data = typeof payload === "string" ? payload : JSON.stringify(payload);
          for (const fn of listeners.get("message") ?? []) fn({ data });
        },
      };
      createdSockets.push(ctrl);
      queueMicrotask(() => ctrl.emitOpen());
      return {
        send: () => {},
        close: () => {
          for (const fn of listeners.get("close") ?? []) fn({ code: 1011 });
        },
        addEventListener: (type: string, listener: (ev?: unknown) => void) => {
          const list = listeners.get(type) ?? [];
          list.push(listener);
          listeners.set(type, list);
        },
      } as AgentStreamSocket;
    };

    const bridge = new RoomAgentBridge({
      config: makeConfig(fixture, "ok"),
      session: makeSession(mock),
      client: mock,
      logger: silentLogger,
      streamSocketFactory: socketFactory,
      streamReconnectDelayFn: () => 20,
    });
    await bridge.start();
    try {
      await waitFor(() => createdSockets.length >= 1);
      createdSockets[0]!.emitMessage({
        v: 1,
        type: "task.assigned",
        seq: 1,
        data: { task_id: "tsk_" + "e".repeat(32), room_id: mock.roomId, state: "QUEUED" },
      });
      await waitFor(() => loadState(fixture.statePath).streamSeq === 1);
      failTaskList = true;
      createdSockets[0]!.emitMessage({
        v: 1,
        type: "task.assigned",
        seq: 42,
        data: { task_id: "tsk_" + "f".repeat(32), room_id: mock.roomId, state: "QUEUED" },
      });
      createdSockets[0]!.emitMessage({ type: "task.updated", seq: 43, data: {} });
      await waitFor(() => createdSockets.length >= 2, 2_000);
      expect(createdSockets[1]!.url).toContain("resume_from=1");
      expect(loadState(fixture.statePath).streamSeq).toBe(1);
      createdSockets[1]!.emitMessage({
        v: 1,
        type: "task.assigned",
        seq: 42,
        data: { task_id: "tsk_" + "f".repeat(32), room_id: mock.roomId, state: "QUEUED" },
      });
      await waitFor(() => loadState(fixture.statePath).streamSeq === 42);
      failTaskList = true;
      createdSockets[1]!.emitMessage({ type: "resync_required", data: { latest_seq: 55 } });
      await waitFor(() => createdSockets.length >= 3);
      expect(createdSockets[2]!.url).toContain("resume_from=42");
      createdSockets[2]!.emitMessage({ type: "resync_required", data: { latest_seq: 55 } });
      await waitFor(() => loadState(fixture.statePath).streamSeq === 55);
    } finally {
      await bridge.stop();
    }
  });

  it("does not silently ignore review.requested for a normal REVIEW task", async () => {
    const fixture = await createTempGitRepoFixture();
    tempRoots.push(fixture.rootDir);
    const mock = new MockMcpServerClient();
    const taskId = "tsk_" + "r".repeat(32);
    mock.addAssignedTask({ taskId, title: "Human review task", objective: "paths: src/alpha/**" });
    mock.tasks.get(taskId)!.state = "REVIEW";

    const bridge = new RoomAgentBridge({
      config: makeConfig(fixture, "ok", { pollFloorMs: 10 }),
      session: makeSession(mock),
      client: mock,
      enableStream: false,
      logger: silentLogger,
    });
    await bridge.start();
    try {
      mock.pushEvent("review.requested", {
        task_id: taskId,
        room_id: mock.roomId,
        assignee_id: mock.employeeId,
        state: "REVIEW",
      });
      await waitFor(() => mock.messages.some((m) => m.taskId === taskId));
      expect(mock.messages.find((m) => m.taskId === taskId)?.text).toContain(
        "does not support human-review actions",
      );
      expect(mock.tasks.get(taskId)?.state).toBe("REVIEW");
      expect(mock.leases.size).toBe(0);
    } finally {
      await bridge.stop();
    }
  });
});
