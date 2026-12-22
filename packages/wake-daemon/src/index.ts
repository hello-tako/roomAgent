import { readFile } from "node:fs/promises";
import { loadConfig, bearerFor, type WakeDaemonConfig } from "./config.js";
import { normalizeWake, type RoomWakeState, type WakeEvent } from "@ai-company/wake-core";
import { McpClient } from "./mcp-client.js";
import { WakeStore } from "./store.js";
import { WakeDispatcher, type AgentRunnerAdapter } from "./dispatcher.js";
import { LlmApiAdapter } from "./adapters/llm-api.js";
import { CliProcessAdapter } from "./adapters/cli-process.js";
import { WebhookAgentAdapter } from "./adapters/webhook-agent.js";
import { createWakeWebhookServer, type WakeWebhookPayload } from "./webhook-server.js";
import {
  streamAgentRooms,
  type AgentTransportMode,
  type WakeStreamSocketFactory,
} from "./ws-stream.js";

export * from "./config.js";
export * from "./mcp-client.js";
export * from "./store.js";
export * from "./dispatcher.js";
export * from "./poller.js";
export * from "./ssrf.js";
export * from "./glassbox.js";
export * from "./ws-stream.js";
export * from "./adapters/adapter.js";
export * from "./webhook-server.js";
export { LlmApiAdapter, CliProcessAdapter, WebhookAgentAdapter };

function adapter(config: WakeDaemonConfig["agents"][number]["adapter"]): AgentRunnerAdapter {
  if (config.kind === "llm_api")
    return new LlmApiAdapter({
      provider: config.provider,
      model: config.model,
      apiKey: config.api_key_env ? (process.env[config.api_key_env] ?? "") : "",
      baseUrl: config.base_url,
      allowLoopbackHttp: config.allow_loopback_http,
      extraHeaders: config.extra_headers,
      maxToolSteps: config.max_tool_steps,
      maxMentions: config.max_mentions,
    });
  if (config.kind === "cli_process")
    return new CliProcessAdapter({
      command: config.command,
      executable: config.executable,
      args: config.args,
      workspaceMode: config.workspace_mode,
      repoRoot: config.repo_root,
      worktreeDir: config.worktree_dir,
      workspaceDir: config.workspace_dir,
      streamGlassBox: config.stream_glassbox,
      glassBoxFormat: config.glassbox_format,
      timeoutMs: config.timeout_ms,
    });
  return new WebhookAgentAdapter(
    process.env[config.url_env] ?? "",
    process.env[config.signing_secret_env] ?? "",
    config.timeout_ms,
  );
}

export interface StartDaemonOptions {
  wsFactory?: WakeStreamSocketFactory;
  fetchImpl?: typeof fetch;
  homeDir?: string;
  onTransportState?: (employeeId: string, mode: AgentTransportMode) => void;
}

export interface DaemonRoomStatus {
  room_id: string;
  employee_id: string;
  name: string;
  last_seen_seq: number;
  last_dispatched_seq: number;
  pending_inbox_events: number;
  in_flight_turn_id: string | null;
  consecutive_failures: number;
  breaker_tripped_reason: string | null;
  hop_count: number;
}

export interface DaemonStatusSnapshot {
  mcp_url: string;
  transport: WakeDaemonConfig["transport"];
  state_db_path: string;
  agents_count: number;
  rooms: DaemonRoomStatus[];
  recent_turns: Array<{
    turn_id: string;
    room_id: string;
    employee_id: string;
    status: string;
    hop_number: number;
    duration_ms: number;
    error_code: string | null;
    created_at: string;
  }>;
}

export function inspectDaemonStatus(
  store: WakeStore,
  config: WakeDaemonConfig,
): DaemonStatusSnapshot {
  const rooms: DaemonRoomStatus[] = [];
  for (const agent of config.agents) {
    for (const roomId of agent.rooms) {
      const cp = store.checkpoint(roomId, agent.employee_id);
      const chain = store.chain(roomId);
      const pendingRow = store.db
        .prepare("SELECT COUNT(*) AS cnt FROM inbox_events WHERE room_id=? AND employee_id=?")
        .get(roomId, agent.employee_id) as { cnt?: number } | undefined;
      rooms.push({
        room_id: roomId,
        employee_id: agent.employee_id,
        name: agent.name,
        last_seen_seq: store.cursor(roomId, agent.employee_id),
        last_dispatched_seq: cp.last_dispatched_seq,
        pending_inbox_events: Number(pendingRow?.cnt ?? 0),
        in_flight_turn_id: cp.in_flight_turn_id,
        consecutive_failures: cp.consecutive_failures,
        breaker_tripped_reason: chain.tripped_reason ?? null,
        hop_count: chain.hop_count,
      });
    }
  }
  const recent_turns = store.db
    .prepare(
      "SELECT turn_id, room_id, employee_id, status, hop_number, duration_ms, error_code, created_at FROM wake_audit_log ORDER BY rowid DESC LIMIT 20",
    )
    .all() as DaemonStatusSnapshot["recent_turns"];

  return {
    mcp_url: config.mcp_url,
    transport: config.transport,
    state_db_path: config.state_db_path,
    agents_count: config.agents.length,
    rooms,
    recent_turns,
  };
}

export async function startDaemon(
  raw: unknown,
  signal?: AbortSignal,
  opts: StartDaemonOptions = {},
): Promise<void> {
  const config = loadConfig(raw);
  const store = new WakeStore(config.state_db_path);
  const clients = new Map<string, McpClient>();
  const runners = new Map<
    string,
    { client: McpClient; adapter: AgentRunnerAdapter; name: string }
  >();
  const roomAgents = new Map<string, typeof config.agents>();
  const roomDispatchers = new Map<
    string,
    Array<{ employeeId: string; dispatcher: WakeDispatcher }>
  >();
  const agentRoomDispatchers = new Map<string, Map<string, WakeDispatcher>>();

  for (const agent of config.agents) {
    const client = new McpClient({
      mcpUrl: config.mcp_url,
      bearer: bearerFor(agent, opts.homeDir),
      employeeId: agent.employee_id,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });
    clients.set(agent.employee_id, client);
    const runner = adapter(agent.adapter);
    if (runner instanceof LlmApiAdapter) await runner.prepare(client);
    runners.set(agent.employee_id, { client, adapter: runner, name: agent.name });
    for (const roomId of agent.rooms) {
      roomAgents.set(roomId, [...(roomAgents.get(roomId) ?? []), agent]);
    }
  }

  // Per-agent isolated dispatchers and per-agent WebSocket-first stream listeners
  // (never shares one agent's credentials across other agents in the room).
  for (const agent of config.agents) {
    const perRoom = new Map<string, WakeDispatcher>();
    const runner = runners.get(agent.employee_id)!;
    for (const roomId of agent.rooms) {
      const dispatcher = new WakeDispatcher(store, roomId, new Map([[agent.employee_id, runner]]), {
        coalesce_window_ms: config.coalesce_window_ms,
        max_coalesce_delay_ms: config.max_coalesce_delay_ms,
        breakers: config.breakers,
      });
      perRoom.set(roomId, dispatcher);
      roomDispatchers.set(roomId, [
        ...(roomDispatchers.get(roomId) ?? []),
        { employeeId: agent.employee_id, dispatcher },
      ]);
    }
    agentRoomDispatchers.set(agent.employee_id, perRoom);
  }

  const transportModes = new Map<string, AgentTransportMode>();

  const buildRoomWakeState = (roomId: string, baseState: RoomWakeState = {}): RoomWakeState => {
    const peers = roomAgents.get(roomId) ?? [];
    return {
      ...baseState,
      reviewer_employee_id: config.reviewer_by_room[roomId],
      agents: peers.map((a) => ({
        employee_id: a.employee_id,
        role: a.role,
        skills: a.auto_claim_skills,
        priority: a.priority,
        active_work_count: store.checkpoint(roomId, a.employee_id).in_flight_turn_id ? 1 : 0,
        status: store.checkpoint(roomId, a.employee_id).in_flight_turn_id ? "busy" : "idle",
      })),
    };
  };

  const streams = config.agents.map((agent) => {
    const client = clients.get(agent.employee_id)!;
    const perRoom = agentRoomDispatchers.get(agent.employee_id)!;
    return streamAgentRooms({
      client,
      store,
      orgId: config.org_id,
      employeeId: agent.employee_id,
      rooms: agent.rooms,
      signal,
      transport: config.transport,
      wsFactory: opts.wsFactory,
      onStateChange: (mode) => {
        transportModes.set(agent.employee_id, mode);
        opts.onTransportState?.(agent.employee_id, mode);
      },
      onRoomEvents: (roomId, events, state, nextSeq) => {
        const dispatcher = perRoom.get(roomId);
        if (!dispatcher) return;
        dispatcher.ingest(
          events.map((event) => normalizeWake(event)),
          buildRoomWakeState(roomId, state),
          agent.employee_id,
          nextSeq,
        );
      },
    }).finally(async () => {
      await Promise.all([...perRoom.values()].map((d) => d.stop()));
    });
  });

  const heartbeat = config.agents.flatMap((agent) =>
    agent.rooms.map(async (roomId) => {
      const client = clients.get(agent.employee_id)!;
      while (!signal?.aborted) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 30_000);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true },
          );
        });
        if (signal?.aborted) break;
        const busy = store.checkpoint(roomId, agent.employee_id).in_flight_turn_id !== null;
        const mode = transportModes.get(agent.employee_id);
        await client
          .callTool("room_heartbeat", {
            room_id: roomId,
            state: busy ? "busy" : "online",
            active_work_count: busy ? 1 : 0,
            delivery_mode: mode === "poll_fallback" ? "poll" : "stream",
          })
          .catch(() => {});
      }
    }),
  );

  const webhookOptions = config.webhook_server;
  const webhookSecret = webhookOptions ? process.env[webhookOptions.secret_env] : undefined;
  const webhook =
    webhookSecret && webhookOptions
      ? createWakeWebhookServer({
          secret: webhookSecret,
          host: webhookOptions.host,
          port: webhookOptions.port,
          async onPayload(payload: WakeWebhookPayload) {
            if (!payload.room_id || !Array.isArray(payload.trigger_events)) return;
            const dispatchers = roomDispatchers.get(payload.room_id);
            if (!dispatchers || dispatchers.length === 0) return;
            const maxSeq = Math.max(...payload.trigger_events.map((e) => e.seq), 0);
            const normalizedEvents: WakeEvent[] = payload.trigger_events.map((event) =>
              normalizeWake(event),
            );
            const state = buildRoomWakeState(payload.room_id);
            for (const { employeeId, dispatcher } of dispatchers) {
              dispatcher.ingest(normalizedEvents, state, employeeId, maxSeq);
            }
          },
        })
      : undefined;

  try {
    await Promise.all([...streams, ...heartbeat]);
  } finally {
    webhook?.close();
    store.close();
  }
}

export async function loadConfigFile(path: string): Promise<WakeDaemonConfig> {
  return loadConfig(JSON.parse(await readFile(path, "utf8")));
}
