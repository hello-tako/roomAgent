import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, it, expect } from "vitest";
import { loadConfig } from "../src/config.js";
import { RoomAgentBridge } from "../src/bridge.js";
import { BridgeMcpClient, type ArtifactSubmitResult } from "../src/mcp-client.js";
import { createTempGitRepoFixture } from "./git-fixture.js";

describe("local Worker → MCP → bridge → real disposable runner", () => {
  it("claims only opted-in room plan nodes; each server completion releases the next node", async () => {
    const dir = await createTempGitRepoFixture();
    const api = resolve(import.meta.dirname, "../../../apps/api");
    const wrangler = resolve(api, "node_modules/wrangler/bin/wrangler.js");
    const state = resolve(dir.rootDir, "worker-state");
    const env = {
      PATH: process.env.PATH,
      HOME: dir.rootDir,
      CI: "true",
      WRANGLER_SEND_METRICS: "false",
    };
    const req = createRequire(resolve(api, "package.json"));
    const sdk = req("wrangler") as {
      unstable_getMiniflareWorkerOptions: (name: string) => {
        workerOptions: object;
        externalWorkers: object[];
      };
      unstable_splitSqlQuery: (sql: string) => string[];
    };
    const { Miniflare, convertV4MiniflareOptions } = createRequire(req.resolve("wrangler"))(
      "miniflare",
    ) as {
      convertV4MiniflareOptions: (opts: object) => object;
      Miniflare: new (options: object) => {
        ready: Promise<URL>;
        dispose(): Promise<void>;
        getD1Database: (name: string) => Promise<{
          prepare: (sql: string) => unknown;
          batch: (stmts: unknown[]) => Promise<unknown>;
        }>;
      };
    };
    const options = sdk.unstable_getMiniflareWorkerOptions(resolve(api, "wrangler.local.jsonc"));
    execFileSync(
      process.execPath,
      [wrangler, "deploy", "--dry-run", "--config", "wrangler.local.jsonc", "--outdir", state],
      { cwd: api, env, stdio: "pipe", timeout: 60000 },
    );
    const bundle = readdirSync(state).find((p) => p.endsWith(".js"));
    if (!bundle) throw Error("Worker bundle missing");
    const worker = new Miniflare(
      convertV4MiniflareOptions({
        host: "127.0.0.1",
        port: 0,
        workers: [
          {
            ...options.workerOptions,
            rootPath: state,
            modulesRoot: state,
            modulesRules: undefined,
            modules: [
              {
                type: "ESModule",
                path: resolve(state, bundle),
                contents: readFileSync(resolve(state, bundle), "utf8"),
              },
            ],
          },
          ...options.externalWorkers,
        ],
      }),
    );
    const base = (await worker.ready).origin;
    const request = async (path: string, init: RequestInit = {}) => {
      const res = await fetch(base + path, init);
      if (!res.ok) {
        const data = (await res.json()) as { error?: { code?: string; message?: string } };
        throw Error(
          path + " HTTP " + res.status + " " + data.error?.code + " " + data.error?.message,
        );
      }
      return res.json();
    };
    const idem = () => crypto.randomUUID();
    const post = (path: string, headers: Record<string, string>, body?: unknown) =>
      request(path, {
        method: "POST",
        headers: { ...headers, "x-idempotency-key": idem(), "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    let bridge: RoomAgentBridge | undefined;
    try {
      const db = await worker.getD1Database("DB");
      const migrations = resolve(api, "../../migrations");
      for (const f of readdirSync(migrations)
        .filter((p) => p.endsWith(".sql"))
        .sort()) {
        await db.batch(
          sdk
            .unstable_splitSqlQuery(readFileSync(resolve(migrations, f), "utf8"))
            .map((sql) => db.prepare(sql)),
        );
      }
      expect((await fetch(base + "/health")).ok).toBe(true);
      const fx = await post("/local/product-fixture", {});
      const org = String(fx.organization.id),
        room = String(fx.rooms[0].id);
      const human = { authorization: "Bearer " + String(fx.human.token) };
      const employee = fx.employees.find(
        (e: { display_name: string }) => e.display_name === "Wes Adler",
      );
      const join = await post("/orgs/" + org + "/employees/" + employee.id + "/join-codes", human, {
        scopes: [
          "room.read",
          "room.message.send",
          "task.create",
          "task.read",
          "task.accept",
          "artifact.create",
          "artifact.read",
        ],
        ttl_seconds: 600,
      });
      const client = new BridgeMcpClient({ url: base + "/mcp" });
      const joined = await client.roomJoin({ join_code: join.code, display_name: "Local bridge" });
      if (!joined.bearer) throw Error("Synthetic join failed");
      const bearer = joined.bearer;
      client.setSession({ bearer, employee_id: employee.id });
      const auth = { authorization: "Bearer " + bearer, "x-employee-id": String(employee.id) };
      const order: string[] = [];
      // Only the external GitHub publication boundary is substituted. The file
      // submission travels through the real ArtifactDO, R2, MCP and TaskDO.
      client.artifactSubmit = async (input) => {
        const stored = await request("/orgs/" + org + "/rooms/" + room + "/artifacts", {
          method: "POST",
          headers: {
            ...auth,
            "x-idempotency-key": idem(),
            "x-task-id": input.task_id,
            "content-type": "text/plain",
          },
          body: "Local test evidence for " + input.task_id,
        });
        const result = await client.callTool<ArtifactSubmitResult>("artifact_submit", {
          kind: "file",
          task_id: input.task_id,
          artifact_id: stored.artifact_id,
          version: stored.version,
          idempotency_key: idem(),
          summary: "Local proof",
        });
        order.push(input.task_id);
        return result;
      };
      const config = loadConfig({ cwd: dir.repoDir, homeDir: dir.rootDir, env: {} });
      const errors: string[] = [];
      bridge = new RoomAgentBridge({
        config: {
          ...config,
          url: base + "/mcp",
          roomIds: [room],
          dagClaimRooms: [room],
          repoPath: dir.repoDir,
          repoFullName: "example/local",
          worktreeDir: dir.worktreeDir,
          statePath: dir.statePath,
          defaultBranch: "main",
          maxConcurrent: 1,
          pollTimeoutMs: 1000,
          pollFloorMs: 250,
          artifactPollIntervalMs: 60_000,
          agent: "fixture",
          executionMode: "autonomous",
          agents: {
            fixture: [
              process.execPath,
              resolve(import.meta.dirname, "fixtures/mock-agent.mjs"),
              "ok",
              "{prompt_file}",
            ],
          },
        },
        session: {
          url: base + "/mcp",
          bearer,
          employee_id: employee.id,
          org_id: org,
          role: "employee",
          display_name: "Local bridge",
          room_ids: [room],
          joined_at: new Date().toISOString(),
        },
        client,
        enableStream: false,
        logger: {
          info: (m) => errors.push(m),
          warn: (m) => errors.push(m),
          error: (m) => errors.push(m),
        },
        createPullRequest: async (i) => ({
          prNumber: 1,
          prUrl: "https://github.com/example/local/pull/1",
          repoFullName: i.repoFullName,
        }),
      });
      const ordinary = await client.callTool<{ task_id: string }>("task_create", {
        room_id: room,
        title: "Unassigned ordinary work",
        objective: "Do not claim",
        idempotency_key: idem(),
      });
      const mixed = await client.callTool<{ tasks: { id: string }[] }>("task_plan", {
        room_id: room,
        idempotency_key: idem(),
        tasks: ["media", "support"].map((work_kind) => ({
          key: work_kind,
          title: "Do not execute with the coding bridge",
          objective: "Non-coding handoff",
          depends_on: [],
          suggested_paths: [],
          work_kind,
        })),
      });
      await bridge.start();
      const tasks = ["one", "two", "three"].map((key, i, a) => ({
        key,
        title: key,
        objective: "Update module",
        suggested_paths: [i === 1 ? "src/beta/**" : "src/alpha/**"],
        depends_on: i ? [a[i - 1]] : [],
      }));
      const plan = await client.callTool<{ tasks: { key: string; id: string }[] }>("task_plan", {
        room_id: room,
        tasks,
        idempotency_key: idem(),
      });
      const ids = tasks.map((t) => plan.tasks.find((n) => n.key === t.key)!.id);
      for (const [index, id] of ids.entries()) {
        for (let i = 0; order.length <= index && i < 100; i++) await delay(100);
        expect(order, errors.slice(-3).join(" ")).toEqual(ids.slice(0, index + 1));
        const observed = await client.taskList({ room_id: room });
        expect(observed.tasks.find((t) => t.task_id === ordinary.task_id)?.assignee_id).toBeNull();
        for (const { id } of mixed.tasks)
          expect(observed.tasks.find((t) => t.task_id === id)?.assignee_id).toBeNull();
        for (const later of ids.slice(index + 1))
          expect(observed.tasks.find((t) => t.task_id === later)?.state).toBe("BLOCKED");
        // Explicit human review advances the server; no fabricated ready events.
        for (const command of ["approve", "complete"])
          await post("/orgs/" + org + "/tasks/" + id + "/commands", human, {
            command,
            assignee_id: null,
          });
      }
      expect(
        (await client.taskList({ room_id: room })).tasks
          .filter((t) => ids.includes(t.task_id))
          .every((t) => t.state === "COMPLETED"),
      ).toBe(true);
    } finally {
      try {
        await bridge?.stop();
      } finally {
        await worker.dispose();
        await rm(dir.rootDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    }
  }, 150_000);
});
