import { spawn } from "node:child_process";
import process from "node:process";
import { runCli as runConnectCli, type CliIo } from "./cli.ts";

/**
 * V14 P5 (lane E1): unified `kumiro` entry point.
 *
 * Routes subcommands to the existing tools without changing them:
 *   kumiro connect|install|init|doctor|status ...  -> @kumiro/connect (in process)
 *   kumiro bridge ...                              -> `kumiro-bridge` bin
 *   kumiro wake ...                                -> `kumiro-wake` bin
 *
 * Experimental: disabled unless KUMIRO_V14_UNIFIED_CLI=1. The old bins
 * (kumiro-connect, kumiro-bridge / roomagent-bridge, kumiro-wake) are untouched.
 */

export const KUMIRO_UNIFIED_CLI_FLAG = "KUMIRO_V14_UNIFIED_CLI";
export const KUMIRO_CLI_VERSION = "0.1.0";

export type KumiroCommand = "connect" | "bridge" | "wake";

const CONNECT_ALIASES = new Set(["connect", "install", "init", "doctor", "status"]);

export const KUMIRO_DELEGATE_BINS: Record<"bridge" | "wake", string> = {
  bridge: "kumiro-bridge",
  wake: "kumiro-wake",
};

export const KUMIRO_USAGE = `Usage: kumiro <command> [args]

Unified Kumiro local CLI (experimental, set ${KUMIRO_UNIFIED_CLI_FLAG}=1).

Commands:
  connect [install|init|doctor] ...  Configure Kumiro MCP for coding agents (same as kumiro-connect)
  install | init | doctor | status   Shortcuts for "kumiro connect <command>"
  bridge ...                         Run the room bridge (same as kumiro-bridge)
  wake start|status|join ...         Run the wake daemon (same as kumiro-wake)
  version                            Print the CLI version
  help                               Show this help
`;

export interface KumiroCliDeps {
  env?: Record<string, string | undefined>;
  io?: CliIo;
  runConnect?: (argv: string[], io: CliIo) => Promise<number>;
  spawnBin?: (bin: string, argv: string[]) => Promise<number>;
}

export interface KumiroRoute {
  command: KumiroCommand | "help" | "version" | "unknown";
  argv: string[];
}

export function isUnifiedCliEnabled(env: Record<string, string | undefined>): boolean {
  return env[KUMIRO_UNIFIED_CLI_FLAG] === "1";
}

export function routeKumiroArgv(argv: readonly string[]): KumiroRoute {
  const [first, ...rest] = argv;
  if (first === undefined || first === "help" || first === "-h" || first === "--help") {
    return { command: "help", argv: [] };
  }
  if (first === "version" || first === "-v" || first === "--version") {
    return { command: "version", argv: [] };
  }
  if (first === "connect") return { command: "connect", argv: rest };
  if (CONNECT_ALIASES.has(first)) return { command: "connect", argv: [first, ...rest] };
  if (first === "bridge") return { command: "bridge", argv: rest };
  if (first === "wake") return { command: "wake", argv: rest };
  return { command: "unknown", argv: [first, ...rest] };
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

export function defaultSpawnBin(bin: string, argv: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(bin, argv, { stdio: "inherit", shell: false });
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        console.error(`kumiro: "${bin}" not found on PATH. Install the package that provides it.`);
        resolve(127);
        return;
      }
      console.error(`kumiro: failed to start "${bin}": ${err.message}`);
      resolve(1);
    });
    child.on("exit", (code, signal) => {
      resolve(typeof code === "number" ? code : signal ? 1 : 0);
    });
  });
}

export async function runKumiroCli(
  argv: readonly string[],
  deps: KumiroCliDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const io = deps.io ?? DEFAULT_IO;
  if (!isUnifiedCliEnabled(env)) {
    io.stderr(
      `kumiro: the unified CLI is experimental and off. Set ${KUMIRO_UNIFIED_CLI_FLAG}=1, or use kumiro-connect / kumiro-bridge / kumiro-wake directly.`,
    );
    return 2;
  }
  const route = routeKumiroArgv(argv);
  switch (route.command) {
    case "help":
      io.stdout(KUMIRO_USAGE);
      return 0;
    case "version":
      io.stdout(KUMIRO_CLI_VERSION);
      return 0;
    case "connect":
      return deps.runConnect
        ? deps.runConnect(route.argv, io)
        : runConnectCli(route.argv, { io, env: env as NodeJS.ProcessEnv });
    case "bridge":
    case "wake":
      return (deps.spawnBin ?? defaultSpawnBin)(KUMIRO_DELEGATE_BINS[route.command], route.argv);
    default:
      io.stderr(`kumiro: unknown command "${route.argv[0] ?? ""}".`);
      io.stderr(KUMIRO_USAGE);
      return 1;
  }
}
