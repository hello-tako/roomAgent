import { resolve } from "node:path";
import { RoomAgentBridge } from "./bridge.js";
import { loadConfig } from "./config.js";
import { BridgeMcpClient } from "./mcp-client.js";
import { bridgeServiceStatus, installBridgeService, uninstallBridgeService } from "./service.js";
import { deleteSession, loadSession, loadState, saveSession } from "./session.js";

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

const USAGE = `Usage: kumiro-bridge <command> [options]

Commands:
  join --code <code> --name <name> [--url <url>] [--config <path>]
      Redeem a one-time join code and save session to ~/.config/roomagent/bridge.json (0600).
  run [--config <path>] [--allow-autonomous]
      Start the bridge loop: claim assigned tasks, run agent in isolated worktrees, open PRs.
  status [--config <path>]
      Show current session identity, rooms, active leases, and tracked tasks.
  logout [--config <path>]
      Revoke the session on the server (session_end) and delete the local session file.
  service <install|uninstall|status> [--agent <claude|codex|gemini>] [--reply-messages] [--allow-autonomous] [--dry-run]
      Install/manage auto-starting daemon (launchd on macOS, systemd --user on Linux).
`;

function parseFlags(args: readonly string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token || !token.startsWith("-")) {
      continue;
    }
    if (token === "-h" || token === "--help") {
      flags.help = true;
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 0) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith("-")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    }
  }
  return flags;
}

function flagString(flags: Record<string, string | boolean>, key: string): string | undefined {
  const value = flags[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export async function runCli(
  argv: readonly string[],
  options: { env?: NodeJS.ProcessEnv; io?: CliIo } = {},
): Promise<number> {
  const io = options.io ?? DEFAULT_IO;
  const env = options.env ?? process.env;
  const command = argv[0];
  const flags = parseFlags(argv.slice(1));

  if (!command || command === "-h" || command === "--help" || flags.help) {
    io.stdout(USAGE);
    return 0;
  }

  const configPath = flagString(flags, "config");

  try {
    if (command === "join") {
      const code = flagString(flags, "code");
      const name = flagString(flags, "name");
      const urlOverride = flagString(flags, "url");
      if (!code || !name) {
        io.stderr("Error: join requires --code <code> and --name <name>.");
        return 1;
      }
      const mergedEnv = urlOverride ? { ...env, ROOMAGENT_URL: urlOverride } : env;
      const config = loadConfig({ configPath, env: mergedEnv, requireUrl: true });
      const client = new BridgeMcpClient({
        url: config.url,
        extraHeaders: config.extraHeaders,
      });
      const joined = await client.roomJoin({
        join_code: code,
        display_name: name,
      });
      saveSession(config.sessionPath, {
        url: config.url,
        employee_id: joined.employee_id,
        bearer: joined.bearer,
        org_id: joined.org_id,
        room_ids: joined.room_ids,
        role: joined.role,
        display_name: name,
        joined_at: new Date().toISOString(),
      });
      // Never print bearer token to stdout/stderr.
      io.stdout(
        JSON.stringify(
          {
            joined: true,
            employee_id: joined.employee_id,
            org_id: joined.org_id,
            role: joined.role,
            room_ids: joined.room_ids,
            session_path: config.sessionPath,
          },
          null,
          2,
        ),
      );
      return 0;
    }

    if (command === "status") {
      const config = loadConfig({ configPath, env, requireUrl: false });
      const session = loadSession(config.sessionPath);
      const state = loadState(config.statePath);
      if (!session) {
        io.stdout(JSON.stringify({ joined: false, session_path: config.sessionPath }, null, 2));
        return 0;
      }
      const client = new BridgeMcpClient({
        url: config.url || session.url,
        session: { bearer: session.bearer, employee_id: session.employee_id },
        extraHeaders: config.extraHeaders,
      });
      const whoami = await client.roomWhoami();
      const leases = whoami.joined ? (await client.leaseList()).leases : [];
      io.stdout(
        JSON.stringify(
          {
            joined: whoami.joined,
            employee_id: session.employee_id,
            org_id: session.org_id,
            role: whoami.role ?? session.role,
            rooms: whoami.rooms ?? session.room_ids.map((id) => ({ id })),
            active_leases: leases.length,
            tracked_tasks: Object.values(state.tasks).map((t) => ({
              task_id: t.taskId,
              status: t.status,
              branch: t.branch,
              pr_url: t.prUrl ?? null,
            })),
          },
          null,
          2,
        ),
      );
      return 0;
    }

    if (command === "logout") {
      const config = loadConfig({ configPath, env, requireUrl: false });
      const session = loadSession(config.sessionPath);
      if (session) {
        const client = new BridgeMcpClient({
          url: config.url || session.url,
          session: { bearer: session.bearer, employee_id: session.employee_id },
          extraHeaders: config.extraHeaders,
        });
        await client.sessionEnd().catch(() => {});
      }
      const deleted = deleteSession(config.sessionPath);
      io.stdout(JSON.stringify({ logged_out: true, deleted_session_file: deleted }, null, 2));
      return 0;
    }

    if (command === "service") {
      const sub = argv[1];
      const subFlags = parseFlags(argv.slice(2));
      const homeDir = flagString(subFlags, "home");
      const platArg = flagString(subFlags, "platform") as NodeJS.Platform | undefined;
      const dryRun = subFlags["dry-run"] === true;
      if (sub === "install") {
        const code = flagString(subFlags, "code");
        const name = flagString(subFlags, "name") ?? "bridge-agent";
        const urlOverride = flagString(subFlags, "url");
        if (code) {
          const merged = urlOverride ? { ...env, ROOMAGENT_URL: urlOverride } : env;
          const cfg = loadConfig({
            configPath: flagString(subFlags, "config"),
            env: merged,
            homeDir,
            requireUrl: true,
          });
          const joined = await new BridgeMcpClient({
            url: cfg.url,
            extraHeaders: cfg.extraHeaders,
          }).roomJoin({
            join_code: code,
            display_name: name,
          });
          saveSession(cfg.sessionPath, {
            url: cfg.url,
            employee_id: joined.employee_id,
            bearer: joined.bearer,
            org_id: joined.org_id,
            room_ids: joined.room_ids,
            role: joined.role,
            display_name: name,
            joined_at: new Date().toISOString(),
          });
        }
        const cliPath = resolve(process.argv[1] ?? "dist/cli.js");
        const allowAutonomous = subFlags["allow-autonomous"] === true;
        if (allowAutonomous) {
          io.stderr(
            "WARNING: Autonomous mode enabled — local CLI agent may execute commands or edit files without confirmation.",
          );
        }
        const out = installBridgeService({
          ...(platArg ? { platform: platArg } : {}),
          ...(homeDir ? { homeDir } : {}),
          ...(flagString(subFlags, "config")
            ? { configPath: flagString(subFlags, "config")! }
            : {}),
          cliPath,
          ...(urlOverride ? { url: urlOverride } : {}),
          ...(flagString(subFlags, "agent") ? { agent: flagString(subFlags, "agent")! } : {}),
          replyMessages: subFlags["reply-messages"] === true,
          ...(allowAutonomous ? { executionMode: "autonomous" as const } : {}),
          execute: !dryRun,
        });
        io.stdout(JSON.stringify({ ok: true, dry_run: dryRun, ...out }, null, 2));
        return 0;
      }
      if (sub === "uninstall") {
        const out = uninstallBridgeService({
          ...(platArg ? { platform: platArg } : {}),
          ...(homeDir ? { homeDir } : {}),
          execute: !dryRun,
        });
        io.stdout(JSON.stringify({ ok: true, ...out }, null, 2));
        return 0;
      }
      if (sub === "status") {
        const st = bridgeServiceStatus({
          ...(platArg ? { platform: platArg } : {}),
          ...(homeDir ? { homeDir } : {}),
        });
        io.stdout(JSON.stringify(st, null, 2));
        return 0;
      }
      io.stderr("Usage: kumiro-bridge service <install|uninstall|status>");
      return 1;
    }

    if (command === "run") {
      const config = loadConfig({ configPath, env, requireUrl: false });
      const executionMode =
        flags["allow-autonomous"] === true ? "autonomous" : (config.executionMode ?? "readonly");
      if (executionMode === "autonomous") {
        io.stderr(
          "WARNING: Autonomous mode active — local CLI agent may execute commands or edit files without confirmation.",
        );
      }
      const session = loadSession(config.sessionPath);
      if (!session) {
        io.stderr(
          `Error: No session found at ${config.sessionPath}. Run \`kumiro-bridge join --code <code> --name <name>\` first.`,
        );
        return 1;
      }
      const effectiveConfig = {
        ...config,
        url: config.url || session.url,
        executionMode,
      };
      const bridge = new RoomAgentBridge({ config: effectiveConfig, session });

      const onSignal = () => {
        void bridge.stop();
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);

      try {
        await bridge.start();
        await bridge.waitUntilStopped();
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
      return 0;
    }

    io.stderr(`Unknown command: ${command}\n\n${USAGE}`);
    return 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: ${message}`);
    return 1;
  }
}
