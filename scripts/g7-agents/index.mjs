import { realpathSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createApiClient, ensureAgentMembership, provisionMissingAgents } from "./api.mjs";
import { startBridgeAgent } from "./bridge-agent.mjs";
import { collectSecretValues, parseConfig, redactSecrets } from "./config.mjs";
import { startHostedRunnerAgent } from "./hosted-runner-agent.mjs";
import { startPushAgent } from "./push-agent.mjs";
import { revokeAgents } from "./revoke.mjs";
import { startStreamAgent } from "./stream-agent.mjs";

export async function getStatus(config, client) {
  const { orgId, roomId, modes, agents } = config;
  const [snapshot, allTokens] = await Promise.all([
    client.getRoomSnapshot(orgId, roomId),
    client.listTokens(orgId),
  ]);

  const members = new Set(
    Array.isArray(snapshot?.members) ? snapshot.members.map((m) => m.employee_id) : [],
  );
  const presenceList = Array.isArray(snapshot?.presence) ? snapshot.presence : [];

  const agentStatus = {};
  for (const mode of modes) {
    const employeeId = agents[mode];
    if (!employeeId) {
      agentStatus[mode] = null;
      continue;
    }

    const [pushTargets, runnerResp, sessions] = await Promise.all([
      client.listPushTargets(orgId, employeeId),
      client.getRunner(orgId, employeeId),
      client.listSessions(orgId, employeeId),
    ]);

    const presence = presenceList.find((p) => p.employee_id === employeeId) ?? null;
    const runner = runnerResp?.runner ?? null;
    const activeTokens = allTokens
      .filter((t) => !t.revoked_at && t.actor_type === "employee" && t.actor_id === employeeId)
      .map((t) => ({
        id: t.id,
        name: t.name,
        token_kind: t.token_kind,
        token_prefix: t.token_prefix,
        scopes: t.scopes,
        expires_at: t.expires_at,
        last_used_at: t.last_used_at,
        created_at: t.created_at,
      }));

    agentStatus[mode] = {
      employee_id: employeeId,
      in_room: members.has(employeeId),
      presence: presence
        ? {
            state: presence.state,
            delivery_mode: presence.delivery_mode ?? null,
            active_work_count: presence.active_work_count ?? 0,
            last_heartbeat_at: presence.last_heartbeat_at ?? null,
          }
        : null,
      push_targets: pushTargets.map((t) => ({
        id: t.id,
        kind: t.kind,
        url: t.url,
        status: t.status,
        consecutive_failures: t.consecutive_failures ?? 0,
        updated_at: t.updated_at ?? null,
      })),
      runner: runner
        ? {
            id: runner.id,
            provider: runner.provider,
            model: runner.model,
            base_url: runner.base_url ?? null,
            api_key_hint: runner.api_key_hint ?? null,
            max_tokens: runner.max_tokens,
            monthly_budget_cents: runner.monthly_budget_cents,
            status: runner.status,
            updated_at: runner.updated_at ?? null,
          }
        : null,
      active_sessions: sessions.map((s) => ({
        id: s.id,
        issued_at: s.issued_at,
        expires_at: s.expires_at,
      })),
      active_tokens: activeTokens,
    };
  }

  return {
    ok: true,
    command: "status",
    org_id: orgId,
    room_id: roomId,
    room_status: snapshot?.room?.status ?? null,
    head_seq: snapshot?.head_seq ?? null,
    agents: agentStatus,
  };
}

export async function startAgents(config, client, opts = {}) {
  const { orgId, roomId, run, modes, agents } = config;
  const log = opts.logger ?? {
    info: (msg) => console.error(`[g7-agents] ${client.sanitize(msg)}`),
    warn: (msg) => console.error(`[g7-agents] WARN: ${client.sanitize(msg)}`),
    error: (msg) => console.error(`[g7-agents] ERROR: ${client.sanitize(msg)}`),
  };

  let resolvedAgents = { ...agents };
  if (config.provisionMissing) {
    resolvedAgents = await provisionMissingAgents(client, {
      orgId,
      roomId,
      run,
      agents: resolvedAgents,
      modes,
    });
  } else if (config.ensureMembers) {
    const snap = await client.getRoomSnapshot(orgId, roomId);
    const memberSet = new Set(
      Array.isArray(snap?.members) ? snap.members.map((m) => m.employee_id) : [],
    );
    for (const mode of modes) {
      await ensureAgentMembership(client, {
        orgId,
        roomId,
        employeeId: resolvedAgents[mode],
        mode,
        memberSet,
      });
    }
  }

  const starters = {
    push: (employeeId) =>
      startPushAgent({
        config,
        client,
        employeeId,
        logger: log,
        ...(opts.nowFn ? { nowFn: opts.nowFn } : {}),
      }),
    stream: (employeeId) =>
      startStreamAgent({
        config,
        client,
        employeeId,
        logger: log,
        ...(opts.initialSeq !== undefined ? { initialSeq: opts.initialSeq } : {}),
        ...(opts.waitTimeoutMs !== undefined ? { waitTimeoutMs: opts.waitTimeoutMs } : {}),
        ...(opts.mcpSession ? { mcpSession: opts.mcpSession } : {}),
      }),
    hosted_runner: (employeeId) =>
      startHostedRunnerAgent({
        config,
        client,
        employeeId,
        logger: log,
      }),
    bridge: (employeeId) =>
      startBridgeAgent({
        config,
        client,
        employeeId,
        logger: log,
        ...(opts.initialSeq !== undefined ? { initialSeq: opts.initialSeq } : {}),
        ...(opts.waitTimeoutMs !== undefined ? { waitTimeoutMs: opts.waitTimeoutMs } : {}),
        ...(opts.initialStreamGraceMs !== undefined
          ? { initialStreamGraceMs: opts.initialStreamGraceMs }
          : {}),
        ...(opts.enableStream !== undefined ? { enableStream: opts.enableStream } : {}),
        ...(opts.webSocketFactory ? { webSocketFactory: opts.webSocketFactory } : {}),
        ...(opts.bridgeSession ? { bridgeSession: opts.bridgeSession } : {}),
      }),
  };

  const handles = [];
  try {
    for (const mode of modes) {
      const empId = resolvedAgents[mode];
      const handle = await starters[mode](empId);
      handles.push(handle);
    }
  } catch (err) {
    await Promise.allSettled([...handles].reverse().map((h) => h.stop()));
    throw err;
  }

  let stopped = false;
  let stopPromise = null;
  async function stop() {
    if (stopPromise) return stopPromise;
    stopped = true;
    stopPromise = (async () => {
      await Promise.allSettled([...handles].reverse().map((h) => h.stop()));
      return {
        ok: true,
        command: "up",
        event: "stopped",
        run,
        org_id: orgId,
        room_id: roomId,
        stopped_modes: handles.map((h) => h.mode),
      };
    })();
    return stopPromise;
  }

  const pushHandle = handles.find((h) => h.mode === "push") ?? null;
  const bridgeHandle = handles.find((h) => h.mode === "bridge") ?? null;
  const runnerHandle = handles.find((h) => h.mode === "hosted_runner") ?? null;

  return {
    ok: true,
    command: "up",
    event: "ready",
    run,
    org_id: orgId,
    room_id: roomId,
    modes: [...modes],
    agents: Object.fromEntries(modes.map((m) => [m, resolvedAgents[m]])),
    ...(pushHandle
      ? {
          push: {
            local_url: pushHandle.localUrl,
            target_id: pushHandle.targetId,
            target_url: pushHandle.targetUrl,
          },
        }
      : {}),
    ...(runnerHandle
      ? {
          hosted_runner: {
            runner_id: runnerHandle.runnerId,
            provider: runnerHandle.provider,
            model: runnerHandle.model,
            api_key_hint: runnerHandle.apiKeyHint,
          },
        }
      : {}),
    ...(bridgeHandle
      ? {
          bridge: {
            temp_dir: bridgeHandle.tempDir,
          },
        }
      : {}),
    isStopped: () => stopped,
    handles,
    stop,
  };
}

async function waitForStopTrigger(config, externalSignal) {
  const ac = new globalThis.AbortController();
  const trigger = () => ac.abort();
  const onSigint = () => trigger();
  const onSigterm = () => trigger();

  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  if (externalSignal) {
    if (externalSignal.aborted) trigger();
    else externalSignal.addEventListener("abort", trigger, { once: true });
  }

  try {
    if (config.durationSec) {
      await pause(config.durationSec * 1000, undefined, { signal: ac.signal }).catch(() => {});
    } else {
      await new Promise((resolve) => {
        if (ac.signal.aborted) {
          resolve();
          return;
        }
        ac.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", trigger);
    }
  }
}

export async function runCli(argv = [], env = process.env, opts = {}) {
  const stdout = opts.stdout ?? ((line) => console.log(line));
  const stderr = opts.stderr ?? ((line) => console.error(line));

  let config = null;
  let client = null;
  try {
    config = parseConfig(argv, env, opts);
    client = createApiClient(config, { fetch: opts.fetch });

    if (config.command === "status") {
      const res = await getStatus(config, client);
      stdout(JSON.stringify(res));
      return 0;
    }

    if (config.command === "revoke") {
      const res = await revokeAgents(config, client, {
        tempDirs: opts.tempDirs ?? [],
        cleanOrphans: opts.cleanOrphans ?? true,
      });
      stdout(JSON.stringify(res));
      return 0;
    }

    const active = await startAgents(config, client, opts);
    const { handles, stop, isStopped, ...readyPayload } = active;
    void handles;
    void stop;
    void isStopped;
    stdout(JSON.stringify(readyPayload));

    try {
      await waitForStopTrigger(config, opts.signal);
    } finally {
      const stoppedPayload = await active.stop();
      stdout(JSON.stringify(stoppedPayload));
    }
    return 0;
  } catch (err) {
    const envSecrets = [
      env?.G7_HUMAN_TOKEN,
      env?.G7_RUNNER_API_KEY,
      env?.G7_PUSH_PAT,
      env?.G7_MCP_TOKEN,
      env?.G7_BRIDGE_TOKEN,
      env?.CF_ACCESS_CLIENT_SECRET,
    ].filter((v) => typeof v === "string" && v.length >= 6);
    const secrets = [...new Set([...(config ? collectSecretValues(config) : []), ...envSecrets])];
    const safeMsg = client
      ? client.sanitize(err?.message ?? "Command failed.")
      : redactSecrets(err?.message ?? "Command failed.", secrets);
    const code = typeof err?.code === "string" ? err.code : "G7_AGENTS_ERROR";
    stderr(JSON.stringify({ ok: false, error: { code, message: safeMsg } }));
    return 1;
  }
}

if (
  import.meta.main ??
  (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
) {
  process.exitCode = await runCli(process.argv.slice(2), process.env);
}
