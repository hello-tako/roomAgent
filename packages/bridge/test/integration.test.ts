import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { RoomAgentBridge } from "../src/bridge.js";
import type { BridgeConfig } from "../src/config.js";
import { saveState, type BridgeSession } from "../src/session.js";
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
});
