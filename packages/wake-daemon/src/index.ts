import { readFile } from "node:fs/promises";
import { loadConfig, bearerFor, type WakeDaemonConfig } from "./config.js";
import { McpClient } from "./mcp-client.js";
import { WakeStore } from "./store.js";
import { WakeDispatcher } from "./dispatcher.js";
import { pollRoom } from "./poller.js";
import { LlmApiAdapter } from "./adapters/llm-api.js";
import { CliProcessAdapter } from "./adapters/cli-process.js";
import { WebhookAgentAdapter } from "./adapters/webhook-agent.js";
import type { AgentRunnerAdapter } from "./dispatcher.js";
import { createWakeWebhookServer, type WakeWebhookPayload } from "./webhook-server.js";
export * from "./config.js";
export * from "./mcp-client.js";
export * from "./store.js";
export * from "./dispatcher.js";
export * from "./poller.js";
export * from "./ssrf.js";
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
      args: config.args,
      repoRoot: config.repo_root,
      worktreeDir: config.worktree_dir,
      timeoutMs: config.timeout_ms,
    });
  return new WebhookAgentAdapter(
    process.env[config.url_env] ?? "",
    process.env[config.signing_secret_env] ?? "",
    config.timeout_ms,
  );
}
export async function startDaemon(raw: unknown, signal?: AbortSignal): Promise<void> {
  const config = loadConfig(raw);
  const store = new WakeStore(config.state_db_path);
  const clients = new Map<string, McpClient>();
  const runners = new Map<
    string,
    { client: McpClient; adapter: AgentRunnerAdapter; name: string }
  >();
  const roomDispatchers = new Map<string, WakeDispatcher>();
  for (const agent of config.agents) {
    const client = new McpClient({
      mcpUrl: config.mcp_url,
      bearer: bearerFor(agent),
      employeeId: agent.employee_id,
    });
    clients.set(agent.employee_id, client);
    const runner = adapter(agent.adapter);
    if (runner instanceof LlmApiAdapter) await runner.prepare(client);
    runners.set(agent.employee_id, { client, adapter: runner, name: agent.name });
  }

  const rooms = new Map<string, typeof config.agents>();
  for (const agent of config.agents)
    for (const room of agent.rooms) rooms.set(room, [...(rooms.get(room) ?? []), agent]);
  const pollers = [...rooms.entries()].map(([roomId, agents]) => {
    const observer = agents[0]!;
    const observerClient = clients.get(observer.employee_id)!;
    const selected = new Map(
      agents.map((agent) => [agent.employee_id, runners.get(agent.employee_id)!]),
    );
    const dispatcher = new WakeDispatcher(store, roomId, selected, {
      coalesce_window_ms: config.coalesce_window_ms,
      max_coalesce_delay_ms: config.max_coalesce_delay_ms,
      breakers: config.breakers,
    });
    roomDispatchers.set(roomId, dispatcher);
    return pollRoom(observerClient, store, roomId, observer.employee_id, {
      signal,
      onEvents: (events, state, nextSeq) =>
        dispatcher.ingest(
          events,
          {
            ...state,
            reviewer_employee_id: config.reviewer_by_room[roomId],
            agents: agents.map((a) => ({
              employee_id: a.employee_id,
              role: a.role,
              skills: a.auto_claim_skills,
              priority: a.priority,
              active_work_count: store.checkpoint(roomId, a.employee_id).in_flight_turn_id ? 1 : 0,
              status: store.checkpoint(roomId, a.employee_id).in_flight_turn_id ? "busy" : "idle",
            })),
          },
          observer.employee_id,
          nextSeq,
        ),
    }).finally(() => dispatcher.stop());
  });
  const heartbeat = [...rooms.entries()].flatMap(([roomId, agents]) =>
    agents.map(async (agent) => {
      const client = clients.get(agent.employee_id)!;
      while (!signal?.aborted) {
        await new Promise<void>((resolve) => setTimeout(resolve, 30_000));
        if (signal?.aborted) break;
        const busy = store.checkpoint(roomId, agent.employee_id).in_flight_turn_id !== null;
        await client
          .callTool("room_heartbeat", {
            room_id: roomId,
            state: busy ? "busy" : "online",
            active_work_count: busy ? 1 : 0,
            delivery_mode: "stream",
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
            const dispatcher = roomDispatchers.get(payload.room_id);
            if (!dispatcher) return;
            dispatcher.ingest(
              payload.trigger_events,
              {},
              "webhook",
              Math.max(...payload.trigger_events.map((e) => e.seq), 0),
            );
          },
        })
      : undefined;
  try {
    await Promise.all([...pollers, ...heartbeat]);
  } finally {
    webhook?.close();
    store.close();
  }
}
export async function loadConfigFile(path: string): Promise<WakeDaemonConfig> {
  return loadConfig(JSON.parse(await readFile(path, "utf8")));
}
