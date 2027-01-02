import { spawn } from "node:child_process";
import process from "node:process";
import {
  ADAPTER_PROFILES,
  buildLaunchSpec,
  isAdapterEnabled,
  listAdapters,
} from "./adapter-profiles.ts";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import {
  defaultFileMode,
  doctorExitCode,
  formatDoctor,
  isDoctorEnabled,
  runDoctorChecks,
} from "./doctor.ts";
import { buildHeartbeat, heartbeatEnabled, nextHeartbeatDelayMs } from "./heartbeat.ts";
import { OutboundQueue, outboundQueueEnabled } from "./outbound-queue.ts";
import { checkPathAllowed, isPathAllowlistEnabled } from "./path-allowlist.ts";
import { runCli as runConnectCli, type CliIo } from "./cli.ts";
import {
  defaultCredentialsPath,
  pairDevice,
  saveTokensFile,
  serializeTokens,
  type PairDeps,
  type PairTokens,
} from "./pair.ts";
import { KUMIRO_KEYCHAIN_FLAG, openTokenStore, type Exec } from "./token-store.ts";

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

export type KumiroCommand =
  | "connect"
  | "bridge"
  | "wake"
  | "pair"
  | "path-check"
  | "adapters"
  | "sandbox"
  | "queue"
  | "heartbeat"
  | "flags"
  | "whoami"
  | "logout"
  | "paths"
  | "env"
  | "completion";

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
  adapters [--json]                  List agent CLI adapters and whether each is on PATH (needs KUMIRO_V14_ADAPTERS=1)
  pair --url <api-base> [--room <id>]  Pair this machine via device flow (saves tokens, mode 0600; OS keychain with KUMIRO_V14_KEYCHAIN=1)
  sandbox <adapter> --prompt <text> --root <dir>... [--cwd <dir>] [--run]  Launch an adapter inside allowed roots (dry-run by default; needs KUMIRO_V14_SANDBOX_CMD=1)
  queue list [--json] [--file <path>]  Show messages waiting in the offline outbound queue (needs KUMIRO_V14_OUTBOUND_QUEUE=1)
  heartbeat plan [--failures <n>] [--agent <name>] [--json]  Show next heartbeat delay (needs KUMIRO_V14_HEARTBEAT=1)
  whoami [--json] [--file <path>]    Show whether this machine is paired (never prints tokens; needs KUMIRO_V14_WHOAMI=1)
  logout [--file <path>]             Delete saved pairing tokens on this machine (needs KUMIRO_V14_LOGOUT=1)
  paths [--json]                     Show where this machine keeps pairing tokens and the outbound queue (needs KUMIRO_V14_PATHS_CMD=1)
  completion <bash|zsh>              Print a shell completion script (needs KUMIRO_V14_COMPLETION=1)
  env [--json]                       List KUMIRO_* variable names set in this shell, values never shown (needs KUMIRO_V14_ENV_CMD=1)
  flags [--json]                     Show which V14 CLI feature flags are on in this shell
  path-check <path> --root <dir>...  Check a path against allowed roots (needs KUMIRO_V14_PATH_ALLOWLIST=1)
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
  pair?: PairDeps;
  commandExists?: (command: string) => boolean;
  saveTokens?: (path: string, tokens: PairTokens) => Promise<void>;
  /** Test hooks for the E3 keychain path of `kumiro pair` (KUMIRO_V14_KEYCHAIN=1). */
  keychainExec?: Exec;
  platform?: string;
  spawnCmd?: (
    command: string,
    args: string[],
    opts: { cwd: string; env: Record<string, string> },
  ) => Promise<number>;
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
  if (first === "pair") return { command: "pair", argv: rest };
  if (first === "adapters") return { command: "adapters", argv: rest };
  if (first === "sandbox") return { command: "sandbox", argv: rest };
  if (first === "queue") return { command: "queue", argv: rest };
  if (first === "heartbeat") return { command: "heartbeat", argv: rest };
  if (first === "flags") return { command: "flags", argv: rest };
  if (first === "whoami") return { command: "whoami", argv: rest };
  if (first === "paths") return { command: "paths", argv: rest };
  if (first === "env") return { command: "env", argv: rest };
  if (first === "completion") return { command: "completion", argv: rest };
  if (first === "logout") return { command: "logout", argv: rest };
  if (first === "path-check") return { command: "path-check", argv: rest };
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
      if (route.argv[0] === "doctor" && isDoctorEnabled(env)) {
        return runDoctor(
          route.argv.slice(1),
          env,
          io,
          deps.commandExists ?? defaultCommandExists(env),
        );
      }
      return deps.runConnect
        ? deps.runConnect(route.argv, io)
        : runConnectCli(route.argv, { io, env: env as NodeJS.ProcessEnv });
    case "pair":
      return runPair(route.argv, env, io, deps);
    case "path-check":
      return runPathCheck(route.argv, env, io);
    case "sandbox":
      return runSandbox(route.argv, env, io, deps.spawnCmd ?? defaultSpawnCmd);
    case "queue":
      return runQueue(route.argv, env, io);
    case "heartbeat":
      return runHeartbeat(route.argv, env, io);
    case "flags":
      return runFlags(route.argv, env, io);
    case "whoami":
      return runWhoami(route.argv, env, io);
    case "logout":
      return runLogout(route.argv, env, io);
    case "paths":
      return runPaths(route.argv, env, io);
    case "env":
      return runEnv(route.argv, env, io);
    case "completion":
      return runCompletion(route.argv, env, io);
    case "adapters":
      return runAdapters(route.argv, env, io, deps.commandExists ?? defaultCommandExists(env));
    case "bridge":
    case "wake":
      return (deps.spawnBin ?? defaultSpawnBin)(KUMIRO_DELEGATE_BINS[route.command], route.argv);
    default:
      io.stderr(`kumiro: unknown command "${route.argv[0] ?? ""}".`);
      io.stderr(KUMIRO_USAGE);
      return 1;
  }
}

function flagValue(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** Keychain account for a pairing: the API origin, so separate environments do not collide. */
function pairAccount(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return baseUrl;
  }
}

async function runPair(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
  deps: KumiroCliDeps,
): Promise<number> {
  const baseUrl = flagValue(argv, "--url") ?? env.KUMIRO_API_URL;
  if (!baseUrl) {
    io.stderr("kumiro pair: pass --url <api-base> or set KUMIRO_API_URL.");
    return 1;
  }
  const out = flagValue(argv, "--out") ?? defaultCredentialsPath(env);
  try {
    const tokens = await pairDevice(
      { baseUrl, roomId: flagValue(argv, "--room"), clientId: flagValue(argv, "--client-id") },
      {
        ...deps.pair,
        onCode: (c) => {
          io.stdout(`Open ${c.verification_uri_complete ?? c.verification_uri}`);
          io.stdout(`and confirm code: ${c.user_code}`);
        },
      },
    );
    if (deps.saveTokens || env[KUMIRO_KEYCHAIN_FLAG] !== "1") {
      await (deps.saveTokens ?? saveTokensFile)(out, tokens);
      io.stdout(`Paired. Credentials saved to ${out}`);
      return 0;
    }
    // E3: keychain when available; the store falls back to the same 0600 file otherwise.
    const store = await openTokenStore({
      account: pairAccount(baseUrl),
      filePath: out,
      env,
      platform: deps.platform,
      exec: deps.keychainExec,
    });
    await store.set(serializeTokens(tokens));
    io.stdout(
      store.kind === "keychain" && !existsSync(out)
        ? "Paired. Credentials saved to the OS keychain (service kumiro-cli)."
        : `Paired. Credentials saved to ${out}`,
    );
    return 0;
  } catch (e) {
    io.stderr(`kumiro pair: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

function runPathCheck(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
): number {
  if (!isPathAllowlistEnabled(env)) {
    io.stderr("kumiro path-check: off. Set KUMIRO_V14_PATH_ALLOWLIST=1 to enable.");
    return 2;
  }
  const roots: string[] = [];
  let target: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root") {
      const r = argv[++i];
      if (r) roots.push(r);
    } else if (target === undefined) {
      target = argv[i];
    }
  }
  if (target === undefined) {
    io.stderr("kumiro path-check: pass <path> and at least one --root <dir>.");
    return 1;
  }
  const res = checkPathAllowed(target, roots, process.cwd());
  if (res.ok) {
    io.stdout(`allowed: ${res.resolved}`);
    return 0;
  }
  io.stderr(`denied: ${res.reason}`);
  return 1;
}

function defaultCommandExists(env: Record<string, string | undefined>): (c: string) => boolean {
  return (command) => {
    const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
    const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
    return dirs.some((d) => exts.some((x) => existsSync(join(d, command + x))));
  };
}

export function defaultQueuePath(env: Record<string, string | undefined>): string {
  return join(dirname(defaultCredentialsPath(env)), "outbound-queue.jsonl");
}

export const V14_CLI_FLAG_NAMES = [
  "KUMIRO_V14_UNIFIED_CLI",
  "KUMIRO_V14_ADAPTERS",
  "KUMIRO_V14_SANDBOX_CMD",
  "KUMIRO_V14_OUTBOUND_QUEUE",
  "KUMIRO_V14_HEARTBEAT",
  "KUMIRO_V14_PATH_ALLOWLIST",
  "KUMIRO_V14_DOCTOR",
  "KUMIRO_V14_WHOAMI",
  "KUMIRO_V14_LOGOUT",
  "KUMIRO_V14_PATHS_CMD",
  "KUMIRO_V14_ENV_CMD",
] as const;

function runEnv(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
): number {
  if (env.KUMIRO_V14_ENV_CMD !== "1") {
    io.stderr("kumiro env: off. Set KUMIRO_V14_ENV_CMD=1 to enable.");
    return 2;
  }
  const names = Object.keys(env)
    .filter((k) => k.startsWith("KUMIRO_") && env[k] !== undefined && env[k] !== "")
    .sort();
  if (argv.includes("--json")) io.stdout(JSON.stringify({ set: names }));
  else for (const n of names) io.stdout(n);
  return 0;
}

export const KUMIRO_COMPLETION_WORDS = [
  "connect",
  "bridge",
  "wake",
  "pair",
  "path-check",
  "adapters",
  "sandbox",
  "queue",
  "heartbeat",
  "flags",
  "whoami",
  "logout",
  "paths",
  "env",
  "completion",
  "doctor",
  "status",
  "version",
  "help",
];

function runCompletion(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
): number {
  if (env.KUMIRO_V14_COMPLETION !== "1") {
    io.stderr("kumiro completion: off. Set KUMIRO_V14_COMPLETION=1 to enable.");
    return 2;
  }
  const words = KUMIRO_COMPLETION_WORDS.join(" ");
  const shell = argv[0];
  if (shell === "bash") {
    io.stdout(`complete -W "${words}" kumiro`);
    return 0;
  }
  if (shell === "zsh") {
    io.stdout("#compdef kumiro");
    io.stdout(`_arguments '1: :(${words})'`);
    return 0;
  }
  io.stderr("kumiro completion: usage: kumiro completion <bash|zsh>");
  return 1;
}

function runPaths(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
): number {
  if (env.KUMIRO_V14_PATHS_CMD !== "1") {
    io.stderr("kumiro paths: off. Set KUMIRO_V14_PATHS_CMD=1 to enable.");
    return 2;
  }
  const credentials = defaultCredentialsPath(env);
  const queue = defaultQueuePath(env);
  if (argv.includes("--json")) {
    io.stdout(JSON.stringify({ credentials, queue }));
  } else {
    io.stdout(`credentials: ${credentials}`);
    io.stdout(`queue: ${queue}`);
  }
  return 0;
}

function runLogout(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
): number {
  if (env.KUMIRO_V14_LOGOUT !== "1") {
    io.stderr("kumiro logout: off. Set KUMIRO_V14_LOGOUT=1 to enable.");
    return 2;
  }
  const file = flagValue(argv, "--file") ?? defaultCredentialsPath(env);
  try {
    unlinkSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      io.stdout("already logged out (no saved tokens).");
      return 0;
    }
    io.stderr("kumiro logout: could not remove saved tokens.");
    return 1;
  }
  io.stdout("logged out: saved tokens removed.");
  return 0;
}

function runWhoami(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
): number {
  if (env.KUMIRO_V14_WHOAMI !== "1") {
    io.stderr("kumiro whoami: off. Set KUMIRO_V14_WHOAMI=1 to enable.");
    return 2;
  }
  const file = flagValue(argv, "--file") ?? defaultCredentialsPath(env);
  let paired = false;
  let hasRefresh = false;
  let scope: string | null = null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    paired = typeof raw.access_token === "string" && raw.access_token.length > 0;
    hasRefresh = typeof raw.refresh_token === "string" && raw.refresh_token.length > 0;
    scope = typeof raw.scope === "string" ? raw.scope : null;
  } catch {
    // unreadable or missing file means not paired
  }
  if (argv.includes("--json")) io.stdout(JSON.stringify({ paired, hasRefresh, scope }));
  else if (paired)
    io.stdout(`paired (refresh token: ${hasRefresh ? "yes" : "no"}, scope: ${scope ?? "-"})`);
  else io.stdout("not paired. Run: kumiro pair --url <api-base>");
  return paired ? 0 : 1;
}

function runFlags(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
): number {
  const rows = V14_CLI_FLAG_NAMES.map((name) => ({ name, on: env[name] === "1" }));
  if (argv.includes("--json")) io.stdout(JSON.stringify(rows));
  else for (const r of rows) io.stdout(`${r.name}=${r.on ? "1" : "0"}`);
  return 0;
}

function runHeartbeat(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
): number {
  if (!heartbeatEnabled(env)) {
    io.stderr("kumiro heartbeat: off. Set KUMIRO_V14_HEARTBEAT=1 to enable.");
    return 2;
  }
  if (argv[0] !== "plan") {
    io.stderr(
      "kumiro heartbeat: usage: kumiro heartbeat plan [--failures <n>] [--agent <name>] [--json]",
    );
    return 1;
  }
  const failures = Number(flagValue(argv, "--failures") ?? "0");
  const agent = flagValue(argv, "--agent") ?? "local";
  const delayMs = nextHeartbeatDelayMs(failures);
  const payload = buildHeartbeat({ agent, now: Date.now(), busy: false, queued: 0 });
  if (argv.includes("--json")) io.stdout(JSON.stringify({ delayMs, payload }));
  else
    io.stdout(`next heartbeat in ${delayMs}ms (agent=${payload.agent} status=${payload.status})`);
  return 0;
}

async function runQueue(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
): Promise<number> {
  if (!outboundQueueEnabled(env)) {
    io.stderr("kumiro queue: off. Set KUMIRO_V14_OUTBOUND_QUEUE=1 to enable.");
    return 2;
  }
  if (argv[0] !== "list") {
    io.stderr("kumiro queue: usage: kumiro queue list [--json] [--file <path>]");
    return 1;
  }
  const items = await new OutboundQueue(flagValue(argv, "--file") ?? defaultQueuePath(env)).list();
  if (argv.includes("--json")) {
    io.stdout(
      JSON.stringify(
        items.map(({ id, room, queuedAt, attempts }) => ({ id, room, queuedAt, attempts })),
      ),
    );
    return 0;
  }
  if (items.length === 0) io.stdout("queue empty");
  for (const m of items) io.stdout(`${m.id}\t${m.room}\tattempts=${m.attempts}`);
  return 0;
}

function runAdapters(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
  commandExists: (command: string) => boolean,
): number {
  if (!isAdapterEnabled(env)) {
    io.stderr("kumiro adapters: off. Set KUMIRO_V14_ADAPTERS=1 to enable.");
    return 2;
  }
  const rows = listAdapters().map((id) => {
    const p = ADAPTER_PROFILES[id];
    return { id, command: p.command, installed: commandExists(p.command) };
  });
  if (argv.includes("--json")) {
    io.stdout(JSON.stringify(rows));
    return 0;
  }
  for (const r of rows) {
    io.stdout(`${r.id}\t${r.command}\t${r.installed ? "found" : "missing"}`);
  }
  return 0;
}

function runDoctor(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
  commandExists: (command: string) => boolean,
): number {
  const checks = runDoctorChecks({
    env,
    nodeVersion: process.version,
    platform: process.platform,
    credentialsPath: flagValue(argv, "--out") ?? defaultCredentialsPath(env),
    fileMode: defaultFileMode,
    commandExists,
  });
  if (argv.includes("--json")) io.stdout(JSON.stringify(checks));
  else for (const l of formatDoctor(checks)) io.stdout(l);
  return doctorExitCode(checks);
}

export const KUMIRO_SANDBOX_CMD_FLAG = "KUMIRO_V14_SANDBOX_CMD";

export function defaultSpawnCmd(
  command: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string> },
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit", shell: false, ...opts });
    child.on("error", () => resolve(127));
    child.on("exit", (code) => resolve(typeof code === "number" ? code : 1));
  });
}

async function runSandbox(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
  spawnCmd: NonNullable<KumiroCliDeps["spawnCmd"]>,
): Promise<number> {
  if (env[KUMIRO_SANDBOX_CMD_FLAG] !== "1") {
    io.stderr(`kumiro sandbox: off. Set ${KUMIRO_SANDBOX_CMD_FLAG}=1 to enable.`);
    return 2;
  }
  const roots: string[] = [];
  let adapter: string | undefined;
  let prompt: string | undefined;
  let cwd: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") {
      const r = argv[++i];
      if (r) roots.push(r);
    } else if (a === "--prompt") prompt = argv[++i];
    else if (a === "--cwd") cwd = argv[++i];
    else if (a !== "--run" && a !== undefined && adapter === undefined) adapter = a;
  }
  if (!adapter || prompt === undefined || roots.length === 0) {
    io.stderr("kumiro sandbox: pass <adapter>, --prompt <text> and at least one --root <dir>.");
    return 1;
  }
  const workDir = cwd ?? roots[0]!;
  const guard = checkPathAllowed(workDir, roots, process.cwd());
  if (!guard.ok) {
    io.stderr(`denied: ${guard.reason}`);
    return 1;
  }
  let spec;
  try {
    spec = buildLaunchSpec(adapter, prompt, {}, env);
  } catch (e) {
    io.stderr(`kumiro sandbox: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  if (!argv.includes("--run")) {
    io.stdout(`dry-run: ${spec.command} ${spec.args.map((a) => JSON.stringify(a)).join(" ")}`);
    io.stdout(`cwd: ${guard.resolved}`);
    io.stdout(`env: ${Object.keys(spec.env).sort().join(",") || "(none)"}`);
    return 0;
  }
  const childEnv: Record<string, string> = { ...spec.env };
  for (const k of ["PATH", "HOME"]) if (env[k]) childEnv[k] = env[k]!;
  return spawnCmd(spec.command, spec.args, { cwd: guard.resolved ?? workDir, env: childEnv });
}
