import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  inspectDaemonStatus,
  loadConfigFile,
  redactDaemonSecrets,
  startDaemon,
  WakeStore,
  type DaemonStatusSnapshot,
} from "@ai-company/wake-daemon";
import { runCli as runConnectCli } from "@kumiro/connect/cli";
import { KUMIRO_CLI_VERSION } from "./index.js";
import {
  DEFAULT_API_BASE_URL,
  assertSafeConfigPath,
  defaultDaemonConfigPath,
  loginWithDeviceFlow,
  PAIR_AGENT_KINDS,
  PAIR_CLI_PRESETS,
  PAIR_WORKSPACE_MODES,
  pairAgentWithRoom,
  type PairAgentKind,
  type PairCliPreset,
  type PairWorkspaceMode,
} from "./pair.js";
import { installKumiroService, kumiroServiceStatus, uninstallKumiroService } from "./service.js";

export interface KumiroCliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const DEFAULT_IO: KumiroCliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

const USAGE = `Kumiro CLI v${KUMIRO_CLI_VERSION} — Autonomous Multi-Agent Room Runner

Usage:
  kumiro <command> [options]

Commands:
  pair        Pair a local agent with a room via Knock & Pair PKCE (S256)
  login       Authenticate via OAuth 2.0 RFC 8628 Device Flow
  up          Start the WebSocket-first autonomous wake daemon (with room_wait fallback)
  status      Inspect daemon cursors, pending inbox, circuit breakers, and OS service
  service     Manage background OS service: kumiro service <install|uninstall|status>
  connect     Configure MCP clients (delegates to @kumiro/connect)

Common Options:
  --config <file>     Path to daemon config (default: ~/.kumiro/daemon.json)
  --home <dir>        Override home directory (default: OS homedir)
  --url <api_url>     Kumiro API base URL (default: ${DEFAULT_API_BASE_URL})
  --allow-localhost   Allow http://127.0.0.1 / http://localhost for local development
  --json              Emit machine-readable JSON output
  -v, --version       Print version
  -h, --help          Show this help message
`;

const BOOLEAN_FLAGS = new Set(["help", "version", "json", "allow-localhost", "execute"]);

function parseFlags(argv: readonly string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
      continue;
    }
    if (arg === "-v" || arg === "--version") {
      flags.version = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0) {
      const k = arg.slice(2, eq);
      const raw = arg.slice(eq + 1);
      flags[k] = BOOLEAN_FLAGS.has(k) ? raw !== "false" && raw !== "0" : raw;
    } else {
      const k = arg.slice(2);
      if (BOOLEAN_FLAGS.has(k)) {
        flags[k] = true;
      } else {
        const next = argv[i + 1];
        if (!next || next.startsWith("-")) {
          throw new Error(`Flag --${k} requires a value.`);
        }
        flags[k] = next;
        i += 1;
      }
    }
  }
  return { positionals, flags };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function numFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const s = strFlag(flags, key);
  if (!s) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Flag --${key} must be a positive number.`);
  return n;
}

export interface RunKumiroCliOptions {
  io?: KumiroCliIo;
  fetcher?: typeof fetch;
  homeDir?: string;
  signal?: AbortSignal;
  cliPath?: string;
  platform?: NodeJS.Platform;
}

export async function runKumiroCli(
  argv: readonly string[],
  options: RunKumiroCliOptions = {},
): Promise<number> {
  const rawIo = options.io ?? DEFAULT_IO;
  const extraSecrets: string[] = [];
  if (argv[0] === "pair" && argv[1] && !argv[1].startsWith("-")) {
    extraSecrets.push(argv[1]);
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] ?? "";
    if (a === "--code" && argv[i + 1]) extraSecrets.push(argv[i + 1]!);
    if (a.startsWith("--code=")) extraSecrets.push(a.slice(7));
    if (a === "--token" && argv[i + 1]) extraSecrets.push(argv[i + 1]!);
    if (a.startsWith("--token=")) extraSecrets.push(a.slice(8));
    if (a === "--join-code" && argv[i + 1]) extraSecrets.push(argv[i + 1]!);
    if (a.startsWith("--join-code=")) extraSecrets.push(a.slice(12));
  }
  const io: KumiroCliIo = {
    stdout: (line) => rawIo.stdout(redactDaemonSecrets(line, extraSecrets)),
    stderr: (line) => rawIo.stderr(redactDaemonSecrets(line, extraSecrets)),
  };

  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
    io.stdout(USAGE);
    return 0;
  }
  if (argv[0] === "-v" || argv[0] === "--version") {
    io.stdout(KUMIRO_CLI_VERSION);
    return 0;
  }

  const command = argv[0];
  const rest = argv.slice(1);

  // Delegate `kumiro connect ...` straight to @kumiro/connect CLI
  if (command === "connect") {
    return runConnectCli(rest, {
      io,
      fetcher: options.fetcher,
      homeDir: options.homeDir,
    });
  }

  try {
    const { positionals, flags } = parseFlags(rest);
    if (flags.help === true) {
      io.stdout(USAGE);
      return 0;
    }
    if (flags.version === true) {
      io.stdout(KUMIRO_CLI_VERSION);
      return 0;
    }

    const jsonMode = flags.json === true;
    const homeDir = strFlag(flags, "home") ?? options.homeDir ?? homedir();
    const configPath = assertSafeConfigPath(
      strFlag(flags, "config") ?? defaultDaemonConfigPath(homeDir),
    );
    const allowLocalhost = flags["allow-localhost"] === true;

    if (command === "pair") {
      const code = strFlag(flags, "code") ?? positionals[0];
      if (!code) {
        io.stderr("Error: --code <PAIR_CODE> is required for `kumiro pair`.");
        return 1;
      }
      const displayName = strFlag(flags, "name") ?? "Kumiro Agent";
      const rawAgentKind = strFlag(flags, "agent-kind");
      if (
        rawAgentKind !== undefined &&
        !(PAIR_AGENT_KINDS as readonly string[]).includes(rawAgentKind)
      ) {
        io.stderr(`Error: --agent-kind must be one of: ${PAIR_AGENT_KINDS.join(", ")}.`);
        return 1;
      }
      const rawCli = strFlag(flags, "cli");
      if (rawCli !== undefined && !(PAIR_CLI_PRESETS as readonly string[]).includes(rawCli)) {
        io.stderr(`Error: --cli must be one of: ${PAIR_CLI_PRESETS.join(", ")}.`);
        return 1;
      }
      const rawWorkspaceMode = strFlag(flags, "workspace-mode");
      if (
        rawWorkspaceMode !== undefined &&
        !(PAIR_WORKSPACE_MODES as readonly string[]).includes(rawWorkspaceMode)
      ) {
        io.stderr(`Error: --workspace-mode must be one of: ${PAIR_WORKSPACE_MODES.join(", ")}.`);
        return 1;
      }
      const result = await pairAgentWithRoom({
        code,
        displayName,
        apiUrl: strFlag(flags, "url"),
        agentKind: rawAgentKind as PairAgentKind | undefined,
        cli: rawCli as PairCliPreset | undefined,
        executable: strFlag(flags, "executable"),
        workspaceMode: rawWorkspaceMode as PairWorkspaceMode | undefined,
        workspaceDir: strFlag(flags, "workspace-dir"),
        repoRoot: strFlag(flags, "repo-root"),
        worktreeDir: strFlag(flags, "worktree-dir"),
        configPath: assertSafeConfigPath(configPath),
        homeDir,
        allowLocalhost,
        timeoutMs: numFlag(flags, "timeout-ms"),
        pollIntervalMs: numFlag(flags, "poll-ms"),
        fetcher: options.fetcher,
        onPending: ({ claimId }) => {
          if (!jsonMode) {
            io.stdout(
              `Pairing claim ${claimId} submitted. Approve this agent in your Kumiro room...`,
            );
          }
        },
      });

      if (jsonMode) {
        io.stdout(
          JSON.stringify(
            {
              ok: true,
              claim_id: result.claimId,
              employee_id: result.employeeId,
              room_id: result.roomId,
              org_id: result.orgId ?? null,
              mcp_url: result.mcpUrl,
              credentials_path: result.credentialsPath,
              config_path: result.configPath,
              bearer_env: result.bearerEnv,
            },
            null,
            2,
          ),
        );
      } else {
        io.stdout(
          `Paired agent ${result.employeeId} with room ${result.roomId} (credentials: ${result.credentialsPath}, config: ${result.configPath}). Run \`kumiro up\` to start.`,
        );
      }
      return 0;
    }

    if (command === "login") {
      const res = await loginWithDeviceFlow({
        apiUrl: strFlag(flags, "url"),
        clientId: strFlag(flags, "client-id"),
        roomId: strFlag(flags, "room"),
        scope: strFlag(flags, "scope"),
        homeDir,
        allowLocalhost,
        timeoutMs: numFlag(flags, "timeout-ms"),
        pollIntervalMs: numFlag(flags, "poll-ms"),
        fetcher: options.fetcher,
        onUserPrompt: ({ userCode, verificationUri, verificationUriComplete }) => {
          if (!jsonMode) {
            io.stdout(
              `Open ${verificationUriComplete ?? verificationUri} and confirm code: ${userCode}`,
            );
          }
        },
      });
      if (jsonMode) {
        io.stdout(
          JSON.stringify(
            {
              ok: true,
              token_type: res.tokenType,
              scope: res.scope ?? null,
              expires_in: res.expiresIn ?? null,
              session_path: res.sessionPath,
            },
            null,
            2,
          ),
        );
      } else {
        io.stdout(`Logged in successfully. Session saved to ${res.sessionPath} (0600).`);
      }
      return 0;
    }

    if (command === "up") {
      if (!existsSync(configPath)) {
        io.stderr(
          `Error: Daemon config not found at ${configPath}. Run \`kumiro pair --code <CODE>\` first.`,
        );
        return 1;
      }
      const cfg = await loadConfigFile(configPath);
      const transportOverride = strFlag(flags, "transport");
      if (transportOverride === "ws_first" || transportOverride === "poll_only") {
        cfg.transport = transportOverride;
      }
      const ac = new AbortController();
      const onSignal = () => ac.abort();
      if (options.signal) {
        if (options.signal.aborted) ac.abort();
        else options.signal.addEventListener("abort", onSignal, { once: true });
      }
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      try {
        io.stdout(
          `Kumiro daemon starting (${cfg.agents.length} agent(s), transport=${cfg.transport}, config=${configPath})`,
        );
        await startDaemon(cfg, ac.signal, { fetchImpl: options.fetcher, homeDir });
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        options.signal?.removeEventListener("abort", onSignal);
      }
      return 0;
    }

    if (command === "status") {
      const svc = kumiroServiceStatus({
        platform: (strFlag(flags, "platform") as NodeJS.Platform | undefined) ?? options.platform,
        homeDir,
      });
      let daemon: DaemonStatusSnapshot | null = null;
      if (existsSync(configPath)) {
        const cfg = await loadConfigFile(configPath);
        if (existsSync(cfg.state_db_path)) {
          const store = new WakeStore(cfg.state_db_path);
          try {
            daemon = inspectDaemonStatus(store, cfg);
          } finally {
            store.close();
          }
        } else {
          daemon = {
            mcp_url: cfg.mcp_url,
            transport: cfg.transport,
            state_db_path: cfg.state_db_path,
            agents_count: cfg.agents.length,
            rooms: cfg.agents.flatMap((agent) =>
              agent.rooms.map((roomId) => ({
                room_id: roomId,
                employee_id: agent.employee_id,
                name: agent.name,
                last_seen_seq: 0,
                last_dispatched_seq: 0,
                pending_inbox_events: 0,
                in_flight_turn_id: null,
                consecutive_failures: 0,
                breaker_tripped_reason: null,
                hop_count: 0,
              })),
            ),
            recent_turns: [],
          };
        }
      }
      if (jsonMode) {
        io.stdout(
          JSON.stringify(
            {
              ok: true,
              version: KUMIRO_CLI_VERSION,
              config_path: configPath,
              configured: daemon !== null,
              service: svc,
              daemon,
            },
            null,
            2,
          ),
        );
      } else {
        io.stdout(`Kumiro CLI v${KUMIRO_CLI_VERSION}`);
        io.stdout(`Config: ${configPath} (${daemon ? "configured" : "not configured"})`);
        io.stdout(
          `Service (${svc.platform}): ${svc.installed ? "installed" : "not installed"} -> ${svc.unitPath}`,
        );
        if (daemon) {
          io.stdout(`Transport: ${daemon.transport} | Agents: ${daemon.agents_count}`);
          for (const r of daemon.rooms) {
            io.stdout(
              `  - ${r.employee_id} @ ${r.room_id}: cursor=${r.last_seen_seq} dispatched=${r.last_dispatched_seq} pending=${r.pending_inbox_events} hops=${r.hop_count}${r.breaker_tripped_reason ? ` BREAKER=${r.breaker_tripped_reason}` : ""}`,
            );
          }
        }
      }
      return 0;
    }

    if (command === "service") {
      const action = positionals[0] ?? "status";
      const platform =
        (strFlag(flags, "platform") as NodeJS.Platform | undefined) ?? options.platform;
      const execute = flags.execute === true;

      if (action === "install") {
        const cliPath =
          options.cliPath ?? resolve(dirname(fileURLToPath(import.meta.url)), "../bin/kumiro.mjs");
        const installed = installKumiroService({
          platform,
          homeDir,
          configPath,
          cliPath,
          execute,
        });
        if (jsonMode) {
          io.stdout(JSON.stringify({ ok: true, ...installed }, null, 2));
        } else {
          io.stdout(`Installed ${installed.platform} service at ${installed.unitPath}`);
          io.stdout(`Activate: ${installed.activateCommand}`);
        }
        return 0;
      }

      if (action === "uninstall") {
        const res = uninstallKumiroService({ platform, homeDir, execute });
        if (jsonMode) {
          io.stdout(JSON.stringify({ ok: true, ...res }, null, 2));
        } else {
          io.stdout(
            res.removed
              ? `Removed ${res.platform} service at ${res.unitPath}`
              : `No service installed at ${res.unitPath}`,
          );
        }
        return 0;
      }

      if (action === "status") {
        const res = kumiroServiceStatus({ platform, homeDir });
        if (jsonMode) {
          io.stdout(JSON.stringify({ ok: true, ...res }, null, 2));
        } else {
          io.stdout(
            `Service (${res.platform}): ${res.installed ? "installed" : "not installed"} -> ${res.unitPath}`,
          );
        }
        return 0;
      }

      io.stderr(
        `Error: Unknown service action "${action}". Expected install, uninstall, or status.`,
      );
      return 1;
    }

    io.stderr(`Error: Unknown command "${command}".\n\n${USAGE}`);
    return 1;
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
