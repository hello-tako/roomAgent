import {
  CONNECT_CLIENTS,
  connectClients,
  DEFAULT_MCP_URL,
  DEFAULT_SERVER_NAME,
  inspectClientsStatus,
  normalizeClientAlias,
  redactConnectSecrets,
  type ConnectClientId,
} from "./index.ts";

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

const USAGE = `Usage: npx @kumiro/connect [command] [options]

Universal 1-command Kumiro MCP installer for coding agents and IDEs.

Commands:
  install (default)     Configure Kumiro MCP for one or more clients
  doctor | status       Inspect which clients are installed and configured

Options:
  -c, --client <ids>    Target client(s): claude, cursor, vscode, windsurf, codex, gemini (comma-separated, or "all")
  --all                 Configure all 6 supported clients
  --room <room_id>      Target room ID (room_<32 hex chars>) appended as ?room_id=<room_id>
  --url <mcp_url>       MCP endpoint URL (default: ${DEFAULT_MCP_URL})
  --join-code <code>    Redeem a one-time join code via MCP room_join handshake
  --token <pat>         Configure static Bearer token (Authorization: Bearer <pat>)
  --employee-id <id>    Optional x-employee-id header paired with --token
  --bearer-env <VAR>    Codex bearer_token_env_var reference (e.g. KUMIRO_MCP_TOKEN)
  --name <name>         Agent display name when redeeming --join-code (default: "Kumiro Agent")
  --server-name <key>   MCP server config key (default: "${DEFAULT_SERVER_NAME}")
  --config-dir <dir>    Custom config base directory
  --home <dir>          Override user home directory
  --cwd <dir>           Override project working directory (used for .vscode/mcp.json)
  --config <file>       Explicit target config file path (single client only)
  --allow-localhost     Allow http://127.0.0.1 or http://localhost endpoints for local development
  --dry-run             Preview configuration changes with zero disk writes
  --status              Alias for "doctor" (inspect installed clients without writing)
  --json                Emit machine-readable JSON output
  -h, --help            Show this help message
`;

interface ParsedCliArgs {
  subcommand: string | null;
  flags: Record<string, string | boolean>;
  clientArgs: string[];
}

const BOOLEAN_FLAGS = new Set(["help", "all", "allow-localhost", "dry-run", "status", "json"]);

function parseArgv(argv: readonly string[]): ParsedCliArgs {
  const flags: Record<string, string | boolean> = {};
  const clientArgs: string[] = [];
  let subcommand: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;

    if (!arg.startsWith("-")) {
      if (subcommand === null) {
        subcommand = arg.trim();
      }
      continue;
    }

    if (arg === "-h" || arg === "--help") {
      flags.help = true;
      continue;
    }

    if (arg === "-c") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Flag -c requires a client name.");
      }
      clientArgs.push(next);
      i += 1;
      continue;
    }

    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      let key: string;
      let val: string | boolean;

      if (eqIdx > 0) {
        key = arg.slice(2, eqIdx);
        const rawVal = arg.slice(eqIdx + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          val = rawVal !== "false" && rawVal !== "0";
        } else {
          val = rawVal;
        }
      } else {
        key = arg.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          val = true;
        } else {
          const next = argv[i + 1];
          if (!next || next.startsWith("-")) {
            throw new Error(`Flag --${key} requires a value.`);
          }
          val = next;
          i += 1;
        }
      }

      if (key === "client") {
        if (typeof val === "string") {
          clientArgs.push(val);
        }
      } else {
        flags[key] = val;
      }
      continue;
    }

    throw new Error(`Unknown flag: ${arg}`);
  }

  return { subcommand, flags, clientArgs };
}

function readStringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const raw = flags[key];
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

function resolveTargetClients(
  clientArgs: readonly string[],
  allFlag: boolean,
): ConnectClientId[] | null {
  if (allFlag) {
    return [...CONNECT_CLIENTS];
  }
  if (clientArgs.length === 0) {
    return null;
  }

  const resolved: ConnectClientId[] = [];
  for (const group of clientArgs) {
    for (const part of group.split(",")) {
      const token = part.trim();
      if (!token) continue;
      if (token.toLowerCase() === "all") {
        return [...CONNECT_CLIENTS];
      }
      const normalized = normalizeClientAlias(token);
      if (!normalized) {
        throw new Error(
          `Unsupported client "${token}". Expected one of: ${CONNECT_CLIENTS.join(", ")}.`,
        );
      }
      if (!resolved.includes(normalized)) {
        resolved.push(normalized);
      }
    }
  }
  return resolved.length > 0 ? resolved : null;
}

export interface RunCliOptions {
  env?: NodeJS.ProcessEnv;
  io?: CliIo;
  fetcher?: typeof globalThis.fetch;
  homeDir?: string;
  cwd?: string;
}

export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<number> {
  const rawIo = options.io ?? DEFAULT_IO;
  const env = options.env ?? process.env;
  const collectedSecrets: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (token === "--token" || token === "--join-code") {
      const val = argv[i + 1];
      if (val && !val.startsWith("-")) {
        collectedSecrets.push(val);
      }
    } else if (token.startsWith("--token=")) {
      collectedSecrets.push(token.slice("--token=".length));
    } else if (token.startsWith("--join-code=")) {
      collectedSecrets.push(token.slice("--join-code=".length));
    }
  }
  if (env.KUMIRO_TOKEN) {
    collectedSecrets.push(env.KUMIRO_TOKEN);
  }

  const safeIo: CliIo = {
    stdout: (line) => rawIo.stdout(redactConnectSecrets(line, collectedSecrets)),
    stderr: (line) => rawIo.stderr(redactConnectSecrets(line, collectedSecrets)),
  };

  try {
    const { subcommand, flags, clientArgs } = parseArgv(argv);

    if (flags.help === true || subcommand === "help") {
      safeIo.stdout(USAGE);
      return 0;
    }

    if (
      subcommand !== null &&
      subcommand !== "install" &&
      subcommand !== "doctor" &&
      subcommand !== "status"
    ) {
      safeIo.stderr(`Error: Unknown command "${subcommand}".\n\n${USAGE}`);
      return 1;
    }

    const homeDir = readStringFlag(flags, "home") ?? options.homeDir;
    const configDir = readStringFlag(flags, "config-dir");
    const cwd = readStringFlag(flags, "cwd") ?? options.cwd;
    const configPath = readStringFlag(flags, "config");
    const serverName = readStringFlag(flags, "server-name") ?? DEFAULT_SERVER_NAME;
    const jsonMode = flags.json === true;

    const isDoctor = flags.status === true || subcommand === "doctor" || subcommand === "status";

    const explicitClients = resolveTargetClients(clientArgs, flags.all === true);

    if (isDoctor) {
      const reports = await inspectClientsStatus({
        ...(explicitClients ? { clients: explicitClients } : {}),
        serverName,
        ...(homeDir ? { homeDir } : {}),
        ...(configDir ? { configDir } : {}),
        ...(cwd ? { cwd } : {}),
        ...(configPath ? { configPath } : {}),
      });

      if (jsonMode) {
        safeIo.stdout(JSON.stringify({ ok: true, clients: reports }, null, 2));
      } else {
        safeIo.stdout("Kumiro MCP Client Status:");
        for (const r of reports) {
          const state = r.symlinkWarning
            ? "SYMLINK_BLOCKED"
            : r.configured
              ? `configured (${r.endpointUrl ?? "custom"})`
              : r.detected
                ? "detected (not configured)"
                : "not installed";
          const modeLabel = r.fileModeOctal ? ` [${r.fileModeOctal}]` : "";
          safeIo.stdout(`  - ${r.client}: ${state}${modeLabel} -> ${r.configPath}`);
          if (r.parseError) {
            safeIo.stderr(`    warning: ${r.parseError}`);
          }
        }
      }
      return 0;
    }

    let targetClients = explicitClients;
    if (!targetClients) {
      const status = await inspectClientsStatus({
        serverName,
        ...(homeDir ? { homeDir } : {}),
        ...(configDir ? { configDir } : {}),
        ...(cwd ? { cwd } : {}),
      });
      const detected = status.filter((s) => s.detected).map((s) => s.client);
      if (detected.length === 0) {
        safeIo.stderr(
          `Error: No target client specified and no existing client directory detected. Pass --client <${CONNECT_CLIENTS.join("|")}> or --all.`,
        );
        return 1;
      }
      targetClients = detected;
    }

    if (configPath && targetClients.length > 1) {
      safeIo.stderr("Error: --config <file> can only be used with a single --client.");
      return 1;
    }

    const mcpUrl = readStringFlag(flags, "url") ?? env.KUMIRO_MCP_URL ?? DEFAULT_MCP_URL;
    const roomId = readStringFlag(flags, "room");
    const joinCode = readStringFlag(flags, "join-code");
    const token = readStringFlag(flags, "token") ?? env.KUMIRO_TOKEN;
    const employeeId = readStringFlag(flags, "employee-id");
    const bearerTokenEnvVar = readStringFlag(flags, "bearer-env");
    const displayName = readStringFlag(flags, "name");
    const allowLocalhost = flags["allow-localhost"] === true;
    const dryRun = flags["dry-run"] === true;

    const outcome = await connectClients({
      clients: targetClients,
      mcpUrl,
      ...(roomId ? { roomId } : {}),
      allowLocalhost,
      serverName,
      ...(token ? { token } : {}),
      ...(employeeId ? { employeeId } : {}),
      ...(joinCode ? { joinCode } : {}),
      ...(displayName ? { displayName } : {}),
      ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
      dryRun,
      ...(options.fetcher ? { fetcher: options.fetcher } : {}),
      ...(homeDir ? { homeDir } : {}),
      ...(configDir ? { configDir } : {}),
      ...(cwd ? { cwd } : {}),
      ...(configPath ? { configPath } : {}),
    });

    if (jsonMode) {
      safeIo.stdout(
        JSON.stringify(
          {
            ok: true,
            dry_run: outcome.dryRun,
            endpoint_url: outcome.endpointUrl,
            handshake: outcome.handshake,
            results: outcome.results.map((r) => ({
              client: r.client,
              config_path: r.configPath,
              backup_path: r.backupPath,
              existed: r.existed,
              changed: r.changed,
              wrote: r.wrote,
              preview: r.redactedPreview,
            })),
          },
          null,
          2,
        ),
      );
      return 0;
    }

    if (outcome.handshake?.redeemed) {
      safeIo.stdout(
        `Redeemed join code -> employee ${outcome.handshake.employeeId ?? "connected"} (Authorization: Bearer [REDACTED])`,
      );
    }

    for (const r of outcome.results) {
      if (outcome.dryRun) {
        safeIo.stdout(`[DRY-RUN] ${r.client} -> ${r.configPath} (0 bytes written)`);
        safeIo.stdout(r.redactedPreview.trimEnd());
      } else {
        const action = r.existed ? (r.changed ? "Updated" : "Verified") : "Created";
        const backupNote = r.backupPath ? ` (backup: ${r.backupPath})` : "";
        safeIo.stdout(`${action} ${r.client} MCP config at ${r.configPath}${backupNote}`);
      }
    }

    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    safeIo.stderr(`Error: ${message}`);
    return 1;
  }
}
