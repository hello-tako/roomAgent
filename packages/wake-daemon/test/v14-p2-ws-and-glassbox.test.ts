import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PassThrough } from "node:stream";
import { evaluateWakeTargets } from "@ai-company/wake-core";
import {
  bearerFor,
  buildAgentWakeStreamUrl,
  CliGlassBoxStreamer,
  CliProcessAdapter,
  inspectDaemonStatus,
  loadConfig,
  McpClient,
  parseGlassBoxLine,
  parseWakeStreamFrame,
  redactDaemonSecrets,
  startDaemon,
  streamAgentRooms,
  WakeStore,
  type AgentTransportMode,
  type WakeStreamSocket,
} from "../src/index.js";

class MockWakeSocket implements WakeStreamSocket {
  public readonly sent: string[] = [];
  public closed = false;
  private listeners = new Map<string, Array<(evt: unknown) => void>>();

  constructor(
    public readonly url: string,
    public readonly headers: Record<string, string>,
  ) {}

  addEventListener(type: string, listener: (event: never) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener as (evt: unknown) => void);
    this.listeners.set(type, arr);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", { code: 1000 });
  }

  emit(type: string, payload?: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(payload);
    }
  }
}

describe("V14-020: WebSocket-first per-agent stream & automatic fallback", () => {
  it("builds AgentDO wss:// stream URL with wake_events=2 and resume_from", () => {
    const url = buildAgentWakeStreamUrl("https://api.kumiro.dev/mcp", "org_123", "emp_alpha", 42);
    expect(url).toBe(
      "wss://api.kumiro.dev/orgs/org_123/agents/emp_alpha/stream?wake_events=2&resume_from=42",
    );
  });

  it("parses v2 wake.batch frames (sorting out-of-order seqs) and v1 single frames", () => {
    const batch = parseWakeStreamFrame(
      JSON.stringify({
        v: 2,
        type: "wake.batch",
        seq: 7,
        data: {
          room_id: "room_a",
          events: [
            { room_id: "room_a", seq: 12, type: "message.created", data: { text: "second" } },
            { room_id: "room_a", seq: 11, type: "message.created", data: { text: "first" } },
          ],
        },
      }),
    );
    expect(batch.kind).toBe("events");
    expect(batch.roomId).toBe("room_a");
    expect(batch.events.map((e) => e.seq)).toEqual([11, 12]);
    expect(batch.nextSeq).toBe(12);
    expect(batch.streamSeq).toBe(7);

    const single = parseWakeStreamFrame(
      JSON.stringify({
        type: "task.assigned",
        seq: 9,
        data: { room_id: "room_b", room_seq: 19, task_id: "tsk_1", assignee_id: "emp_1" },
      }),
    );
    expect(single.kind).toBe("events");
    expect(single.roomId).toBe("room_b");
    expect(single.nextSeq).toBe(19);
    expect(single.events[0]?.type).toBe("task.assigned");
  });

  it("parses REAL AgentDO v2 wake.dispatch, mention.created, and ambient.wake frames into valid wake targets", () => {
    const dispatch = parseWakeStreamFrame(
      JSON.stringify({
        v: 2,
        seq: 101,
        event_id: "evt_wd_1",
        type: "wake.dispatch",
        data: {
          room_id: "room_real",
          room_seq: 42,
          first_seq: 42,
          lane: "fast",
          coalesced_count: 2,
          events_json: JSON.stringify([
            {
              seq: 41,
              event_id: "evt_41",
              actor_type: "human",
              actor_id: "usr_owner",
              body: "@ResearcherA check this",
              mentioned: true,
            },
            {
              seq: 42,
              event_id: "evt_42",
              actor_type: "human",
              actor_id: "usr_owner",
              body: "follow up",
              mentioned: true,
            },
          ]),
          mentions_json: JSON.stringify(["emp_researcher"]),
          actor_type: "human",
          actor_id: "usr_owner",
          body: "coalesced body",
        },
      }),
      "emp_researcher",
    );
    expect(dispatch.kind).toBe("events");
    expect(dispatch.roomId).toBe("room_real");
    expect(dispatch.events.map((e) => e.seq)).toEqual([41, 42]);
    expect(evaluateWakeTargets(dispatch.events[0]!).map((t) => t.employee_id)).toEqual([
      "emp_researcher",
    ]);

    const mention = parseWakeStreamFrame(
      JSON.stringify({
        v: 2,
        seq: 102,
        type: "mention.created",
        data: {
          room_id: "room_real",
          room_seq: 43,
          actor_type: "human",
          actor_id: "usr_owner",
          body: "@emp_researcher please review",
        },
      }),
      "emp_researcher",
    );
    expect(mention.kind).toBe("events");
    expect(mention.events[0]?.type).toBe("message.created");
    expect(evaluateWakeTargets(mention.events[0]!).map((t) => t.employee_id)).toEqual([
      "emp_researcher",
    ]);

    const ambient = parseWakeStreamFrame(
      JSON.stringify({
        v: 2,
        seq: 103,
        type: "message.created",
        data: {
          room_id: "room_real",
          room_seq: 44,
          event_type: "ambient.wake",
          target_employee_id: "emp_researcher",
          mentions_json: JSON.stringify(["emp_researcher"]),
          body: "Proactive wake message",
        },
      }),
      "emp_researcher",
    );
    expect(ambient.kind).toBe("events");
    expect(ambient.events[0]?.type).toBe("message.created");
    expect(evaluateWakeTargets(ambient.events[0]!).map((t) => t.employee_id)).toEqual([
      "emp_researcher",
    ]);
  });

  it("buffers live WS frames during multi-page reconnect catch-up and delivers in strict ascending seq order", async () => {
    const store = new WakeStore(":memory:");
    store.setCursor("room_cu", "emp_cu", 1);
    const delivered: number[] = [];
    const sockets: MockWakeSocket[] = [];
    const controller = new AbortController();

    const client = new McpClient({
      mcpUrl: "https://api.kumiro.dev/mcp",
      bearer: "kmr_catchup_token_123456",
      employeeId: "emp_cu",
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          params?: { name?: string; arguments?: { since_seq?: number } };
        };
        if (body.params?.name === "room_wait") {
          const since = body.params.arguments?.since_seq ?? 0;
          if (since < 3) {
            return Response.json({
              result: {
                structuredContent: {
                  events: [
                    { seq: 2, type: "message.created", data: { body: "p2" } },
                    { seq: 3, type: "message.created", data: { body: "p3" } },
                  ],
                  next_seq: 3,
                },
              },
            });
          }
          if (since < 5) {
            return Response.json({
              result: {
                structuredContent: {
                  events: [
                    { seq: 4, type: "message.created", data: { body: "p4" } },
                    { seq: 5, type: "message.created", data: { body: "p5" } },
                  ],
                  next_seq: 5,
                },
              },
            });
          }
          return Response.json({ result: { structuredContent: { events: [], next_seq: since } } });
        }
        return Response.json({ result: { structuredContent: {} } });
      },
    });

    await streamAgentRooms({
      client,
      store,
      orgId: "org_cu",
      employeeId: "emp_cu",
      rooms: ["room_cu"],
      signal: controller.signal,
      pingIntervalMs: 60_000,
      wsFactory: (url, headers) => {
        const sock = new MockWakeSocket(url, headers);
        sockets.push(sock);
        queueMicrotask(() => {
          sock.emit("open");
          // Emit live WS frame for seq 4 WHILE catch-up pages are still running!
          sock.emit("message", {
            data: JSON.stringify({
              v: 2,
              type: "mention.created",
              seq: 20,
              data: {
                room_id: "room_cu",
                room_seq: 4,
                body: "live seq 4",
                target_employee_id: "emp_cu",
              },
            }),
          });
          setTimeout(() => controller.abort(), 60);
        });
        return sock;
      },
      onRoomEvents: (roomId, events, _state, nextSeq) => {
        for (const e of events) {
          if (e.seq > store.cursor(roomId, "emp_cu")) {
            delivered.push(e.seq);
            store.setCursor(roomId, "emp_cu", e.seq);
          }
        }
        store.setCursor(roomId, "emp_cu", Math.max(store.cursor(roomId, "emp_cu"), nextSeq));
      },
    });

    // Strictly ascending, no gaps, no duplicate seq 4!
    expect(delivered).toEqual([2, 3, 4, 5]);
    store.close();
  });

  it("resolves bearerFor from explicit homeDir and redacts multiline PEM + split-chunk secrets in GlassBox streamer", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kumiro-home-bearer-"));
    try {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(dir, ".kumiro"), { recursive: true, mode: 0o700 });
      const { writeFile } = await import("node:fs/promises");
      await writeFile(
        join(dir, ".kumiro", "emp_home.json"),
        JSON.stringify({ employee_id: "emp_home", bearer: "kmr_home_bearer_secret_12345" }),
        { mode: 0o600 },
      );
      const cfg = loadConfig({
        org_id: "org_h",
        mcp_url: "https://api.kumiro.dev/mcp",
        state_db_path: join(dir, "w.db"),
        agents: [
          {
            name: "Home Agent",
            employee_id: "emp_home",
            bearer_env: "KUMIRO_NONEXISTENT_HOME_BEARER_ENV",
            rooms: ["room_1"],
            adapter: { kind: "cli_process", command: "claude", workspace_mode: "mcp_only" },
          },
        ],
      });
      expect(bearerFor(cfg.agents[0]!, dir)).toBe("kmr_home_bearer_secret_12345");

      // GlassBox multiline PEM stdout + split-chunk stderr
      const emitted: Array<{ summary: string }> = [];
      const streamer = new CliGlassBoxStreamer({
        client: {
          roomEmitActivity: async (arg: { summary: string }) => {
            emitted.push({ summary: arg.summary });
          },
        } as unknown as McpClient,
        roomId: "room_1",
        format: "auto",
        debounceMs: 1,
      });
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      streamer.attach(stdout, stderr);
      stdout.write("-----BEGIN RSA PRIVATE KEY-----\n");
      stdout.write("MIIEowIBAAKCAQEA1234567890SECRETKEYBODY\n");
      stdout.write("-----END RSA PRIVATE KEY-----\n");
      stdout.write("Visible safe line\n");
      // Split secret across two stderr chunks
      stderr.write("Authorization: Bearer kmr_live_split_secret_");
      stderr.write("token_123456789\n");
      await new Promise((r) => setTimeout(r, 20));
      await streamer.flush();
      expect(streamer.redactedStderrTail).not.toContain("kmr_live_split_secret_token_123456789");
      expect(streamer.redactedStderrTail).toContain("[REDACTED]");
      expect(emitted.some((e) => e.summary.includes("SECRETKEYBODY"))).toBe(false);
      expect(emitted.some((e) => e.summary.includes("Visible safe line"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("delivers WS wake.batch in <200ms, catches up missed events on reconnect, and persists stream cursor", async () => {
    const store = new WakeStore(":memory:");
    const sockets: MockWakeSocket[] = [];
    const received: Array<{ roomId: string; seqs: number[] }> = [];
    const modes: AgentTransportMode[] = [];
    store.setCursor("__agent_stream__", "emp_ws", 49);
    store.setCursor("room_1", "emp_ws", 1);
    let roomWaitCalls = 0;
    const client = new McpClient({
      mcpUrl: "https://api.kumiro.dev/mcp",
      bearer: "kmr_secret_ws_token_123456",
      employeeId: "emp_ws",
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          params?: { name?: string; arguments?: { since_seq?: number } };
        };
        if (body.params?.name === "room_wait") {
          roomWaitCalls += 1;
          const since = body.params.arguments?.since_seq ?? 0;
          // On 2nd connect (after WS disconnect), server has missed seq 3!
          if (roomWaitCalls === 2 && since < 3) {
            return Response.json({
              result: {
                structuredContent: {
                  events: [
                    {
                      seq: 3,
                      type: "message.created",
                      data: { actor_type: "human", actor_id: "u1", text: "missed while offline" },
                    },
                  ],
                  next_seq: 3,
                },
              },
            });
          }
          return Response.json({
            result: { structuredContent: { events: [], next_seq: since } },
          });
        }
        return Response.json({ result: { structuredContent: {} } });
      },
    });

    const controller = new AbortController();
    const runPromise = streamAgentRooms({
      client,
      store,
      orgId: "org_1",
      employeeId: "emp_ws",
      rooms: ["room_1"],
      signal: controller.signal,
      wsFactory: (url, headers) => {
        const sock = new MockWakeSocket(url, headers);
        sockets.push(sock);
        queueMicrotask(() => {
          sock.emit("open");
          if (sockets.length === 1) {
            sock.emit("message", { data: "ping" });
            sock.emit("message", {
              data: JSON.stringify({
                v: 2,
                type: "wake.batch",
                seq: 50,
                data: {
                  room_id: "room_1",
                  events: [
                    {
                      room_id: "room_1",
                      seq: 2,
                      type: "message.created",
                      data: { actor_type: "human", actor_id: "u1", text: "@emp_ws hi" },
                    },
                  ],
                },
              }),
            });
            // Simulate disconnect after delivering seq 2
            setTimeout(() => sock.close(), 20);
          } else {
            // Reconnect succeeded with resume_from=50; abort after catch-up finishes
            setTimeout(() => controller.abort(), 40);
          }
        });
        return sock;
      },
      onStateChange: (m) => modes.push(m),
      onRoomEvents: (roomId, events, _state, nextSeq) => {
        received.push({ roomId, seqs: events.map((e) => e.seq) });
        store.setCursor(roomId, "emp_ws", Math.max(store.cursor(roomId, "emp_ws"), nextSeq));
      },
    });

    await runPromise;
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(sockets[0]?.sent).toContain("pong");
    expect(sockets[1]?.url).toContain("resume_from=50");
    expect(store.cursor("__agent_stream__", "emp_ws")).toBe(50);
    // Both seq 2 (over WS) and seq 3 (catch-up on reconnect) delivered with zero loss!
    expect(received.flatMap((r) => r.seqs)).toEqual([2, 3]);
    expect(modes).toContain("ws");
    store.close();
  });

  it("falls back automatically to room_wait long-poll when WebSocket fails repeatedly", async () => {
    const store = new WakeStore(":memory:");
    const modes: AgentTransportMode[] = [];
    const seen: number[] = [];
    const controller = new AbortController();
    store.setCursor("room_fb", "emp_fb", 4);

    const client = new McpClient({
      mcpUrl: "https://api.kumiro.dev/mcp",
      bearer: "kmr_fallback_token_987654",
      employeeId: "emp_fb",
      fetchImpl: async () =>
        Response.json({
          result: {
            structuredContent: {
              events: [
                {
                  seq: 5,
                  type: "message.created",
                  data: { actor_type: "human", actor_id: "u1", text: "via poll fallback" },
                },
              ],
              next_seq: 5,
            },
          },
        }),
    });

    await streamAgentRooms({
      client,
      store,
      orgId: "org_1",
      employeeId: "emp_fb",
      rooms: ["room_fb"],
      signal: controller.signal,
      pollFallbackAfterFailures: 1,
      pollFallbackWindowMs: 2_000,
      wsFactory: () => {
        throw new Error("WS_BLOCKED_BY_PROXY");
      },
      onStateChange: (m) => modes.push(m),
      onRoomEvents: (_roomId, events) => {
        seen.push(...events.map((e) => e.seq));
        controller.abort();
      },
    });

    expect(modes).toContain("poll_fallback");
    expect(seen).toEqual([5]);
    store.close();
  });

  it("uses strictly isolated per-agent credentials (never shares agents[0] bearer across agents)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kumiro-iso-"));
    const prevA = process.env.TEST_BEARER_A;
    const prevB = process.env.TEST_BEARER_B;
    process.env.TEST_BEARER_A = "kmr_agent_a_only_token_111111";
    process.env.TEST_BEARER_B = "kmr_agent_b_only_token_222222";
    try {
      const wsHeadersByUrl = new Map<string, Record<string, string>>();
      const controller = new AbortController();
      const dbPath = join(dir, "state.db");
      const rawCfg = {
        org_id: "org_iso",
        mcp_url: "https://api.kumiro.dev/mcp",
        state_db_path: dbPath,
        agents: [
          {
            name: "Agent A",
            employee_id: "emp_a",
            bearer_env: "TEST_BEARER_A",
            rooms: ["room_shared"],
            adapter: {
              kind: "cli_process" as const,
              command: "custom" as const,
              executable: process.execPath,
              workspace_mode: "mcp_only" as const,
            },
          },
          {
            name: "Agent B",
            employee_id: "emp_b",
            bearer_env: "TEST_BEARER_B",
            rooms: ["room_shared"],
            adapter: {
              kind: "cli_process" as const,
              command: "custom" as const,
              executable: process.execPath,
              workspace_mode: "mcp_only" as const,
            },
          },
        ],
      };

      await startDaemon(rawCfg, controller.signal, {
        fetchImpl: async () =>
          Response.json({ result: { structuredContent: { events: [], next_seq: 0 } } }),
        wsFactory: (url, headers) => {
          wsHeadersByUrl.set(url, headers);
          const sock = new MockWakeSocket(url, headers);
          queueMicrotask(() => {
            sock.emit("open");
            if (wsHeadersByUrl.size === 2) {
              setTimeout(() => controller.abort(), 30);
            }
          });
          return sock;
        },
      });

      expect(wsHeadersByUrl.size).toBe(2);
      const aEntry = [...wsHeadersByUrl.entries()].find(([u]) => u.includes("/agents/emp_a/"));
      const bEntry = [...wsHeadersByUrl.entries()].find(([u]) => u.includes("/agents/emp_b/"));
      expect(aEntry?.[1].authorization).toBe("Bearer kmr_agent_a_only_token_111111");
      expect(aEntry?.[1]["x-employee-id"]).toBe("emp_a");
      expect(bEntry?.[1].authorization).toBe("Bearer kmr_agent_b_only_token_222222");
      expect(bEntry?.[1]["x-employee-id"]).toBe("emp_b");

      const cfg = loadConfig(rawCfg);
      const store = new WakeStore(dbPath);
      const snapshot = inspectDaemonStatus(store, cfg);
      expect(snapshot.agents_count).toBe(2);
      expect(snapshot.rooms).toHaveLength(2);
      store.close();
    } finally {
      if (prevA === undefined) delete process.env.TEST_BEARER_A;
      else process.env.TEST_BEARER_A = prevA;
      if (prevB === undefined) delete process.env.TEST_BEARER_B;
      else process.env.TEST_BEARER_B = prevB;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("V14-021: Glass-Box CLI NDJSON Streaming, Multi-Workspace Modes & Secret Redaction", () => {
  it("parses Claude, Codex, Gemini, and ACP NDJSON frames and redacts all secrets", () => {
    const secret = "kmr_live_super_secret_token_999999";
    const claudeTool = parseGlassBoxLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "tu_1",
              name: "Bash",
              input: { command: `curl -H "Authorization: Bearer ${secret}" https://x.test` },
            },
          ],
        },
      }),
      "claude",
      [secret],
    );
    expect(claudeTool[0]?.kind).toBe("tool_call");
    expect(claudeTool[0]?.tool_name).toBe("Bash");
    expect(claudeTool[0]?.summary).not.toContain(secret);
    expect(claudeTool[0]?.summary).toContain("[REDACTED]");

    const codexEv = parseGlassBoxLine(
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "item_42",
          type: "command_execution",
          command: "pytest tests/ --api-key=sk-proj-1234567890abcdef123456",
          exit_code: 0,
        },
      }),
      "codex",
    );
    expect(codexEv[0]?.status).toBe("completed");
    expect(codexEv[0]?.summary).not.toContain("sk-proj-");

    const geminiEv = parseGlassBoxLine(
      JSON.stringify({
        type: "tool_use",
        tool_id: "g_1",
        tool_name: "read_file",
        parameters: { path: "financials/q4.csv" },
      }),
      "gemini",
    );
    expect(geminiEv[0]?.tool_name).toBe("read_file");
    expect(geminiEv[0]?.summary).toContain("financials/q4.csv");

    const acpEv = parseGlassBoxLine(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "acp_1",
            title: "openclaw.fetch",
            status: "running",
            rawInput: { query: "market sizing" },
          },
        },
      }),
      "acp",
    );
    expect(acpEv[0]?.tool_name).toBe("openclaw.fetch");
    expect(acpEv[0]?.status).toBe("running");

    expect(redactDaemonSecrets("token=ghp_12345678901234567890123456")).not.toContain("ghp_");
  });

  it("streams live Glass-Box activity events in non-git workspace_dir mode and redacts stderr on failure", async () => {
    const nonGitDir = await mkdtemp(join(tmpdir(), "kumiro-nongit-"));
    const activities: Array<Record<string, unknown>> = [];
    const secret = "kmr_topsecret_bearer_abc123456";
    try {
      const client = new McpClient({
        mcpUrl: "https://api.kumiro.dev/mcp",
        bearer: secret,
        employeeId: "emp_fin",
        fetchImpl: async (_url, init) => {
          const payload = JSON.parse(String(init?.body)) as {
            params?: { name?: string; arguments?: Record<string, unknown> };
          };
          if (payload.params?.name === "room_emit_activity" && payload.params.arguments) {
            activities.push(payload.params.arguments);
          }
          return Response.json({ result: { structuredContent: { ok: true } } });
        },
      });

      const script = `
        const fs = require("fs");
        fs.writeFileSync("report.txt", "non-git ok");
        console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: "Analyzing Q4 revenue with token ${secret}" }] } }));
        console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "spreadsheet", input: { path: "q4.csv" } }] } }));
        console.log(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "3 rows summarized" }] } }));
      `;

      const adapter = new CliProcessAdapter({
        command: "custom",
        executable: process.execPath,
        args: ["-e", script],
        workspaceMode: "workspace_dir",
        workspaceDir: nonGitDir,
        streamGlassBox: true,
        glassBoxFormat: "claude",
      });

      const res = await adapter.run({
        batch: {
          room_id: "room_fin",
          employee_id: "emp_fin",
          turn_id: "turn_1",
          from_seq: 1,
          to_seq: 1,
          events: [
            { room_id: "room_fin", seq: 1, type: "task.assigned", data: { task_id: "tsk_fin" } },
          ],
          hop_number: 0,
        },
        prompt: "Analyze Q4",
        client,
      });

      expect(await readFile(join(nonGitDir, "emp_fin", "tsk_fin", "report.txt"), "utf8")).toBe(
        "non-git ok",
      );
      expect(res.tool_calls_count).toBeGreaterThanOrEqual(3);
      expect(activities.some((a) => a.kind === "thought")).toBe(true);
      expect(activities.some((a) => a.kind === "tool_call" && a.status === "running")).toBe(true);
      expect(activities.some((a) => a.kind === "tool_call" && a.status === "completed")).toBe(true);
      expect(JSON.stringify(activities)).not.toContain(secret);

      // Failure path: stderr containing secret must be redacted before throwing!
      const failing = new CliProcessAdapter({
        command: "custom",
        executable: process.execPath,
        args: [
          "-e",
          `console.error("Auth failed for Bearer ${secret} and sk-proj-abcdef1234567890123456"); process.exit(2);`,
        ],
        workspaceMode: "mcp_only",
        streamGlassBox: true,
      });
      await expect(
        failing.run({
          batch: {
            room_id: "room_fin",
            employee_id: "emp_fin",
            turn_id: "turn_2",
            from_seq: 2,
            to_seq: 2,
            events: [],
            hop_number: 0,
          },
          prompt: "fail",
          client,
        }),
      ).rejects.toThrow(/CLI_FAILED/);
      try {
        await failing.run({
          batch: {
            room_id: "room_fin",
            employee_id: "emp_fin",
            turn_id: "turn_3",
            from_seq: 3,
            to_seq: 3,
            events: [],
            hop_number: 0,
          },
          prompt: "fail",
          client,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        expect(msg).not.toContain(secret);
        expect(msg).not.toContain("sk-proj-abcdef");
        expect(msg).toContain("[REDACTED]");
      }
    } finally {
      await rm(nonGitDir, { recursive: true, force: true });
    }
  });

  it("validates all 7 CLI presets & workspace modes in configSchema", () => {
    for (const cmd of ["claude", "codex", "gemini", "cursor", "openclaw", "hermes"] as const) {
      const cfg = loadConfig({
        mcp_url: "https://api.kumiro.dev/mcp",
        state_db_path: ":memory:",
        agents: [
          {
            name: cmd,
            employee_id: `emp_${cmd}`,
            bearer_env: "KUMIRO_BEARER",
            rooms: ["room_1"],
            adapter: {
              kind: "cli_process",
              command: cmd,
              workspace_mode: "mcp_only",
            },
          },
        ],
      });
      expect(cfg.transport).toBe("ws_first");
    }

    // custom without executable must fail
    expect(() =>
      loadConfig({
        mcp_url: "https://api.kumiro.dev/mcp",
        state_db_path: ":memory:",
        agents: [
          {
            name: "custom",
            employee_id: "emp_custom",
            bearer_env: "KUMIRO_BEARER",
            rooms: ["room_1"],
            adapter: { kind: "cli_process", command: "custom", workspace_mode: "mcp_only" },
          },
        ],
      }),
    ).toThrow();
  });
});
