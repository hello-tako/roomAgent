import { expect, it, vi } from "vitest";
import { McpClient, WakeDispatcher, WakeStore, LlmApiAdapter, pollRoom } from "../src/index.js";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliProcessAdapter } from "../src/index.js";
import type { WakeEvent } from "@ai-company/wake-core";

it("AC-02/07 planner, coder and reviewer use one JSON-RPC poller and stop on approval", async () => {
  vi.useFakeTimers();
  const store = new WakeStore();
  const turns: string[] = [];
  const events: WakeEvent[] = [];
  const add = (actor_id: string, type: string, data: Record<string, unknown>) =>
    events.push({
      room_id: "r",
      seq: events.length + 1,
      type,
      data: { actor_id, actor_type: actor_id === "user" ? "human" : "employee", ...data },
    });
  add("user", "task.assigned", { state: "QUEUED", assignee_id: "plan" });
  const actions: Record<string, Record<string, unknown>> = {
    task_create: { assignee_id: "plan" },
    task_handoff: { to_employee_id: "code" },
    artifact_submit: { task_id: "t" },
    review_submit: { verdict: "approve" },
  };
  const secrets = "never-show-this-bearer";
  const rpc: typeof fetch = async (_url, init) => {
    const id = new Headers(init?.headers).get("x-employee-id")!;
    expect(new Headers(init?.headers).get("authorization")).toEqual("Bearer " + secrets);
    const {
      method,
      params: { name, arguments: args },
    } = JSON.parse(String(init?.body));
    let result: unknown = {};
    if (method === "tools/list")
      result = {
        tools: Object.keys({
          ...actions,
          room_say: {},
          room_wait: {},
          session_end: {},
          breaker_reset: {},
        }).map((name) => ({
          name,
          inputSchema: { properties: { session: {}, idempotency_key: {} } },
        })),
      };
    else if (name === "room_wait") {
      expect(id).toBe("plan");
      expect(args.only_relevant).toBe(false);
      result = { events: events.slice(args.since_seq), next_seq: events.length };
    } else if (name === "room_context") result = { summary: secrets };
    else {
      expect(args.idempotency_key).toMatch(/^[\w-]{8,80}$/);
      if (name === "task_create") add(id, "task.created", { state: "CREATED", assignee_id: id });
      else if (name === "task_handoff") add(id, "task.handoff_note", args);
      else if (name === "artifact_submit") add(id, "artifact.submitted", args);
      else if (name === "room_say") add(id, "message.created", args);
      else if (name === "review_submit")
        add(id, "review.submitted", { verdict: "approved", assignee_id: "code" });
      else throw Error("unexpected");
    }
    return Response.json({
      result: method === "tools/list" ? result : { structuredContent: result },
    });
  };
  const runners = new Map(
    ["plan", "code", "review"].map((id, i) => {
      const client = new McpClient({
        mcpUrl: "https://example.test/mcp",
        employeeId: id,
        bearer: secrets,
        fetchImpl: rpc,
      });
      const provider = (["openai", "gemini", "anthropic"] as const)[i]!;
      const fetchImpl: typeof fetch = async (_url, init) => {
        const raw = String(init?.body);
        expect(raw).not.toMatch(
          /never-show-this-bearer|session_end|breaker_reset|"session"|"name":"room_wait"/,
        );
        const first =
          (JSON.parse(raw).input ?? JSON.parse(raw).contents ?? JSON.parse(raw).messages).length ===
          1;
        if (first) turns.push(id);
        const names = first
          ? [
              ["task_create", "task_handoff", "room_say"],
              ["artifact_submit", "room_say"],
              ["review_submit"],
            ][i]!
          : [];
        const calls = names.map((name) => ({
          name,
          args: actions[name] ?? { text: "next", mentions: [i ? "review" : "code"] },
        }));
        return Response.json(
          i === 0
            ? {
                output: calls.map(({ name, args }) => ({
                  type: "function_call",
                  name,
                  arguments: JSON.stringify(args),
                  call_id: name,
                })),
              }
            : i === 1
              ? {
                  candidates: [
                    {
                      content: {
                        role: "model",
                        parts: calls.map((functionCall) => ({ functionCall })),
                      },
                    },
                  ],
                }
              : {
                  content: calls.map(({ name, args }) => ({
                    type: "tool_use",
                    id: name,
                    name,
                    input: args,
                  })),
                },
        );
      };
      return [
        id,
        {
          client,
          adapter: new LlmApiAdapter({ provider, apiKey: "key", model: "test", fetchImpl }),
        },
      ];
    }),
  );
  const d = new WakeDispatcher(store, "r", runners);
  try {
    for (let i = 0; i < 5; i++) {
      const controller = new AbortController();
      await pollRoom(runners.get("plan")!.client, store, "r", "plan", {
        signal: controller.signal,
        onEvents: (ev, state, next) => {
          d.ingest(ev, { ...state, reviewer_employee_id: "review" }, "plan", next);
          controller.abort();
        },
      });
      await vi.advanceTimersByTimeAsync(1500);
    }
    expect(turns).toEqual(["plan", "code", "review"]);
    expect(events.at(-1)?.data.verdict).toBe("approved");
    const audit = store.db.prepare("select * from wake_audit_log").all();
    expect(audit.map((r) => r.status)).toEqual(["COMPLETED", "COMPLETED", "COMPLETED"]);
    expect(JSON.stringify(audit)).not.toContain(secrets);
  } finally {
    await d.stop();
    store.close();
    vi.useRealTimers();
  }
});
it("creates and reuses a real git worktree with an isolated CLI", async () => {
  const root = await mkdtemp(join(tmpdir(), "wake-test-"));
  try {
    const repo = join(root, "repo");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", [
      "-C",
      repo,
      "-c",
      "user.email=test@example.test",
      "-c",
      "user.name=test",
      "commit",
      "--allow-empty",
      "-qm",
      "init",
    ]);
    const cli = new CliProcessAdapter({
      command: process.execPath,
      args: ["-e", 'process.stdin.pipe(require("fs").createWriteStream("input"))', "--"],
      repoRoot: repo,
      worktreeDir: root,
    });
    for (const prompt of ["one", "two"])
      await cli.run({
        batch: {
          room_id: "r",
          employee_id: "A",
          turn_id: "t",
          events: [],
          from_seq: 1,
          to_seq: 1,
          hop_number: 0,
        },
        prompt,
        client: new McpClient({
          mcpUrl: "https://example.test/mcp",
          bearer: "hidden",
          employeeId: "A",
        }),
      });
    expect(await readFile(join(root, "A/r/input"), "utf8")).toBe("two");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
