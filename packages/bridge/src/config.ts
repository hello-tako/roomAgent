import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";

export type BridgeExecutionMode = "readonly" | "autonomous";

export const DANGEROUS_AGENT_FLAGS = new Set<string>([
  "--dangerously-skip-permissions",
  "--full-auto",
  "-y",
  "--yes",
  "--yolo",
  "--dangerously-bypass-approvals-and-sandbox",
]);

// null denotes a switch that takes no value. Match the exact executable passed to spawn.
interface ReadonlyProfile {
  modeFlag: string;
  flags: ReadonlyMap<string, readonly string[] | null>;
}
const approvalValues = ["untrusted", "on-request", "on-failure"];
const readonlyProfiles = new Map<string, ReadonlyProfile>([
  [
    "claude",
    {
      modeFlag: "--permission-mode",
      flags: new Map<string, string[] | null>([
        ["--print", null],
        ["-p", null],
        ["--permission-mode", ["plan"]],
        ["--output-format", ["text", "json"]],
      ]),
    },
  ],
  [
    "codex",
    {
      modeFlag: "--sandbox",
      flags: new Map([
        ["--sandbox", ["read-only"]],
        ["--ask-for-approval", approvalValues],
        ["-a", approvalValues],
      ]),
    },
  ],
  [
    "gemini",
    {
      modeFlag: "--approval-mode",
      flags: new Map([
        ["-p", ["-"]],
        ["--prompt", ["-"]],
        ["--approval-mode", ["plan", "default"]],
      ]),
    },
  ],
]);

export function assertAgentCommandAllowed(
  argv: readonly string[],
  executionMode: BridgeExecutionMode = "readonly",
): void {
  if (executionMode === "autonomous") return;
  const cli = argv[0] ?? "";
  const profile = readonlyProfiles.get(cli);
  if (!profile) throw new Error("Only claude, codex and gemini are supported in readonly mode.");
  const { flags, modeFlag } = profile;
  let hasMode = false;
  const start = cli === "codex" && argv[1] === "exec" ? 2 : 1;
  for (let i = start; i < argv.length; i++) {
    const token = argv[i]!;
    if (cli === "codex" && token === "-" && i === argv.length - 1) continue;
    const eq = token.indexOf("=");
    const name = eq < 0 ? token : token.slice(0, eq);
    const flag = cli === "codex" && name === "-s" ? modeFlag : name;
    const allowed = flags.get(flag);
    if (allowed === undefined || (allowed === null && eq >= 0)) {
      const label = /^-{1,2}[a-zA-Z-]+$/.test(flag) ? flag : `argument ${i}`;
      throw new Error(`Unsupported ${cli} ${label} in readonly mode.`);
    }
    if (allowed === null) continue;
    const value = eq < 0 ? argv[++i] : token.slice(eq + 1);
    if (!value || !allowed.includes(value)) {
      throw new Error(`${cli} ${flag} in readonly mode requires one of: ${allowed.join(", ")}.`);
    }
    if (flag === modeFlag) {
      if (hasMode) throw new Error(`Duplicate ${cli} ${modeFlag} in readonly mode.`);
      hasMode = true;
    }
  }
  if (!hasMode) {
    throw new Error(
      `${cli} in readonly mode requires ${modeFlag} ${flags.get(modeFlag)!.join(" or ")}.`,
    );
  }
}

export const DEFAULT_AGENTS: Record<string, string | string[]> = {
  gemini: ["gemini", "--approval-mode", "plan", "-p", "-"],
  claude: ["claude", "--print", "--permission-mode", "plan"],
  codex: ["codex", "exec", "--sandbox", "read-only", "-"],
};

const AgentCommandSchema = z.union([z.string().trim().min(1), z.array(z.string().min(1)).min(1)]);

const ConfigFileSchema = z
  .object({
    url: z.string().url().optional(),
    repoPath: z.string().min(1).optional(),
    repoFullName: z.string().min(3).optional(),
    defaultBranch: z.string().min(1).optional(),
    worktreeDir: z.string().min(1).optional(),
    maxConcurrent: z.number().int().min(1).max(16).optional(),
    agent: z.string().min(1).optional(),
    agents: z.record(z.string().min(1), AgentCommandSchema).optional(),
    agentTimeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(24 * 60 * 60 * 1000)
      .optional(),
    leaseTtlS: z.number().int().min(60).max(3600).optional(),
    leaseRenewIntervalMs: z
      .number()
      .int()
      .min(1000)
      .max(1800 * 1000)
      .optional(),
    shutdownGraceMs: z.number().int().min(500).max(300_000).optional(),
    pollTimeoutMs: z.number().int().min(1000).max(25_000).optional(),
    pollFloorMs: z.number().int().min(250).max(60_000).optional(),
    artifactPollIntervalMs: z.number().int().min(1000).max(300_000).optional(),
    dagClaimRooms: z.array(z.string().min(1)).max(32).optional(),
    roomIds: z.array(z.string().min(1)).optional(),
    sessionPath: z.string().min(1).optional(),
    statePath: z.string().min(1).optional(),
    githubApiUrl: z.string().url().optional(),
    defaultLeasePaths: z.array(z.string().min(1)).max(20).optional(),
    extraHeaderEnv: z.record(z.string().min(1), z.string().min(1)).optional(),
    agentEnvDenylist: z.array(z.string().min(1)).max(100).optional(),
    agentEnvAllowlist: z.array(z.string().min(1)).max(100).optional(),
    replyToMessages: z.boolean().optional(),
    replyTrigger: z.enum(["mention", "all"]).optional(),
    executionMode: z.enum(["readonly", "autonomous"]).optional(),
    allowExternalChatTrigger: z.boolean().optional(),
    allowAllRoomMembersTrigger: z.boolean().optional(),
    replyMaxDepth: z.number().int().min(1).max(5).optional(),
    replyRateLimitPerMinute: z.number().int().min(1).max(60).optional(),
  })
  .strict();

export type BridgeConfigFile = z.infer<typeof ConfigFileSchema>;

export interface BridgeConfig {
  url: string;
  repoPath: string;
  repoFullName: string | null;
  defaultBranch: string | null;
  worktreeDir: string;
  maxConcurrent: number;
  agent: string;
  agents: Record<string, string | string[]>;
  agentTimeoutMs: number;
  leaseTtlS: number;
  leaseRenewIntervalMs: number;
  shutdownGraceMs: number;
  pollTimeoutMs: number;
  pollFloorMs: number;
  artifactPollIntervalMs: number;
  /** Explicit opt-in by room; no unassigned tasks by default. */
  dagClaimRooms?: string[];
  roomIds: string[];
  sessionPath: string;
  statePath: string;
  githubToken: string | null;
  githubApiUrl: string;
  defaultLeasePaths: string[];
  extraHeaders: Record<string, string>;
  agentEnvDenylist: string[];
  agentEnvAllowlist: string[];
  replyToMessages?: boolean;
  replyTrigger?: "mention" | "all";
  executionMode?: BridgeExecutionMode;
  allowExternalChatTrigger?: boolean;
  allowAllRoomMembersTrigger?: boolean;
  replyMaxDepth?: number;
  replyRateLimitPerMinute?: number;
}

export interface LoadConfigOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  requireUrl?: boolean;
}

export function defaultConfigDir(homeDir: string = homedir()): string {
  return resolve(homeDir, ".config", "roomagent");
}

export function defaultSessionPath(homeDir: string = homedir()): string {
  return resolve(defaultConfigDir(homeDir), "bridge.json");
}

export function defaultStatePath(homeDir: string = homedir()): string {
  return resolve(defaultConfigDir(homeDir), "bridge-state.json");
}

export function defaultConfigPath(homeDir: string = homedir()): string {
  return resolve(defaultConfigDir(homeDir), "bridge.config.json");
}

function parseOptionalInt(
  raw: string | undefined,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function resolveMaybeRelative(baseDir: string, target: string): string {
  return isAbsolute(target) ? target : resolve(baseDir, target);
}

function parseExtraHeadersFromEnv(
  env: NodeJS.ProcessEnv,
  extraHeaderEnv: Record<string, string> | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};

  if (env.CF_ACCESS_CLIENT_ID?.trim()) {
    headers["CF-Access-Client-Id"] = env.CF_ACCESS_CLIENT_ID.trim();
  }
  if (env.CF_ACCESS_CLIENT_SECRET?.trim()) {
    headers["CF-Access-Client-Secret"] = env.CF_ACCESS_CLIENT_SECRET.trim();
  }

  if (extraHeaderEnv) {
    for (const [headerName, envVarName] of Object.entries(extraHeaderEnv)) {
      const value = env[envVarName]?.trim();
      if (value) {
        headers[headerName] = value;
      }
    }
  }

  if (env.ROOMAGENT_EXTRA_HEADERS_JSON?.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.ROOMAGENT_EXTRA_HEADERS_JSON);
    } catch {
      throw new Error("ROOMAGENT_EXTRA_HEADERS_JSON must be valid JSON.");
    }
    const record = z.record(z.string().min(1), z.string().min(1)).safeParse(parsed);
    if (!record.success) {
      throw new Error("ROOMAGENT_EXTRA_HEADERS_JSON must be a JSON object of string headers.");
    }
    Object.assign(headers, record.data);
  }

  return headers;
}

export function loadConfig(options: LoadConfigOptions = {}): BridgeConfig {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const home = options.homeDir ?? homedir();
  const configPath = options.configPath ?? env.ROOMAGENT_CONFIG ?? defaultConfigPath(home);

  let fileData: BridgeConfigFile = {};
  if (existsSync(configPath)) {
    const rawText = readFileSync(configPath, "utf8");
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      throw new Error(`Invalid JSON in config file: ${configPath}`);
    }
    const validated = ConfigFileSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new Error(
        `Invalid config file ${configPath}: ${validated.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      );
    }
    fileData = validated.data;
  } else if (options.configPath) {
    throw new Error(`Config file not found: ${options.configPath}`);
  }

  const rawUrl = env.ROOMAGENT_URL?.trim() || fileData.url || "";
  if (rawUrl) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      throw new Error("ROOMAGENT_URL must be a valid http(s) URL.");
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error("ROOMAGENT_URL must use http or https.");
    }
  } else if (options.requireUrl) {
    throw new Error("ROOMAGENT_URL is required (set env ROOMAGENT_URL or url in config).");
  }

  const repoPath = resolveMaybeRelative(
    cwd,
    env.ROOMAGENT_REPO_PATH?.trim() || fileData.repoPath || cwd,
  );
  const worktreeDir = resolveMaybeRelative(
    repoPath,
    env.ROOMAGENT_WORKTREE_DIR?.trim() || fileData.worktreeDir || "../roomagent-wt",
  );

  const agents: Record<string, string | string[]> = {
    ...DEFAULT_AGENTS,
    ...(fileData.agents ?? {}),
  };

  if (env.ROOMAGENT_AGENTS_JSON?.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.ROOMAGENT_AGENTS_JSON);
    } catch {
      throw new Error("ROOMAGENT_AGENTS_JSON must be valid JSON.");
    }
    const validated = z.record(z.string().min(1), AgentCommandSchema).safeParse(parsed);
    if (!validated.success) {
      throw new Error("ROOMAGENT_AGENTS_JSON must map agent names to command templates.");
    }
    Object.assign(agents, validated.data);
  }

  const agent = env.ROOMAGENT_AGENT?.trim() || fileData.agent || "gemini";
  if (env.ROOMAGENT_AGENT_CMD?.trim()) {
    agents[agent] = env.ROOMAGENT_AGENT_CMD.trim();
  }
  if (!agents[agent]) {
    throw new Error(`Agent "${agent}" is not configured in agents map.`);
  }

  const maxConcurrent =
    parseOptionalInt(env.ROOMAGENT_MAX_CONCURRENT, "ROOMAGENT_MAX_CONCURRENT", 1, 16) ??
    fileData.maxConcurrent ??
    2;
  const agentTimeoutMs =
    parseOptionalInt(
      env.ROOMAGENT_AGENT_TIMEOUT_MS,
      "ROOMAGENT_AGENT_TIMEOUT_MS",
      1000,
      24 * 60 * 60 * 1000,
    ) ??
    fileData.agentTimeoutMs ??
    45 * 60 * 1000;
  const leaseTtlS =
    parseOptionalInt(env.ROOMAGENT_LEASE_TTL_S, "ROOMAGENT_LEASE_TTL_S", 60, 3600) ??
    fileData.leaseTtlS ??
    600;
  const leaseRenewIntervalMs =
    parseOptionalInt(env.ROOMAGENT_LEASE_RENEW_MS, "ROOMAGENT_LEASE_RENEW_MS", 1000, 1800 * 1000) ??
    fileData.leaseRenewIntervalMs ??
    Math.max(1000, Math.floor(leaseTtlS * 0.5) * 1000);
  const shutdownGraceMs =
    parseOptionalInt(
      env.ROOMAGENT_SHUTDOWN_GRACE_MS,
      "ROOMAGENT_SHUTDOWN_GRACE_MS",
      500,
      300_000,
    ) ??
    fileData.shutdownGraceMs ??
    15_000;
  const pollTimeoutMs =
    parseOptionalInt(env.ROOMAGENT_POLL_TIMEOUT_MS, "ROOMAGENT_POLL_TIMEOUT_MS", 1000, 25_000) ??
    fileData.pollTimeoutMs ??
    20_000;
  const pollFloorMs =
    parseOptionalInt(env.ROOMAGENT_POLL_FLOOR_MS, "ROOMAGENT_POLL_FLOOR_MS", 250, 60_000) ??
    fileData.pollFloorMs ??
    250;
  const artifactPollIntervalMs =
    parseOptionalInt(env.ROOMAGENT_ARTIFACT_POLL_MS, "ROOMAGENT_ARTIFACT_POLL_MS", 1000, 300_000) ??
    fileData.artifactPollIntervalMs ??
    15_000;

  const envRoomIds = env.ROOMAGENT_ROOM_IDS?.trim()
    ? env.ROOMAGENT_ROOM_IDS.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const roomIds = envRoomIds ?? fileData.roomIds ?? [];

  const envDefaultPaths = env.ROOMAGENT_DEFAULT_LEASE_PATHS?.trim()
    ? env.ROOMAGENT_DEFAULT_LEASE_PATHS.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const defaultLeasePaths = envDefaultPaths ?? fileData.defaultLeasePaths ?? [];

  const envDenylist = env.ROOMAGENT_AGENT_ENV_DENYLIST?.trim()
    ? env.ROOMAGENT_AGENT_ENV_DENYLIST.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const extraHeaderEnvVars = fileData.extraHeaderEnv ? Object.values(fileData.extraHeaderEnv) : [];
  const agentEnvDenylist = [
    ...new Set([...(fileData.agentEnvDenylist ?? []), ...envDenylist, ...extraHeaderEnvVars]),
  ];

  const envAllowlist = env.ROOMAGENT_AGENT_ENV_ALLOWLIST?.trim()
    ? env.ROOMAGENT_AGENT_ENV_ALLOWLIST.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const agentEnvAllowlist = envAllowlist ?? fileData.agentEnvAllowlist ?? [];

  const sessionPath = resolveMaybeRelative(
    cwd,
    env.ROOMAGENT_SESSION_PATH?.trim() || fileData.sessionPath || defaultSessionPath(home),
  );
  const statePath = resolveMaybeRelative(
    cwd,
    env.ROOMAGENT_STATE_PATH?.trim() || fileData.statePath || defaultStatePath(home),
  );

  const githubApiUrl = (
    env.GITHUB_API_URL?.trim() ||
    fileData.githubApiUrl ||
    "https://api.github.com"
  ).replace(/\/+$/, "");
  const rawGhAuth = env.GITHUB_TOKEN ?? env.GH_TOKEN ?? "";
  const githubToken = rawGhAuth.trim() || null;

  const rawReplyEnv = env.ROOMAGENT_REPLY_MESSAGES?.trim().toLowerCase();
  const replyToMessages =
    rawReplyEnv === "1" || rawReplyEnv === "true"
      ? true
      : rawReplyEnv === "0" || rawReplyEnv === "false"
        ? false
        : (fileData.replyToMessages ?? false);
  const rawTrig = env.ROOMAGENT_REPLY_TRIGGER?.trim().toLowerCase();
  const replyTrigger: "mention" | "all" =
    rawTrig === "all" || fileData.replyTrigger === "all" ? "all" : "mention";
  const executionMode = env.ROOMAGENT_EXECUTION_MODE ?? fileData.executionMode ?? "readonly";
  if (executionMode !== "readonly" && executionMode !== "autonomous") {
    throw new Error("ROOMAGENT_EXECUTION_MODE must be exactly readonly or autonomous.");
  }
  const rawExt = env.ROOMAGENT_ALLOW_EXTERNAL_CHAT_TRIGGER?.trim().toLowerCase();
  const allowExternalChatTrigger =
    rawExt === "1" || rawExt === "true"
      ? true
      : rawExt === "0" || rawExt === "false"
        ? false
        : (fileData.allowExternalChatTrigger ?? false);
  const rawAllMem = env.ROOMAGENT_ALLOW_ALL_MEMBERS_TRIGGER?.trim().toLowerCase();
  const allowAllRoomMembersTrigger =
    rawAllMem === "1" || rawAllMem === "true"
      ? true
      : rawAllMem === "0" || rawAllMem === "false"
        ? false
        : (fileData.allowAllRoomMembersTrigger ?? false);
  const replyMaxDepth =
    parseOptionalInt(env.ROOMAGENT_REPLY_MAX_DEPTH, "ROOMAGENT_REPLY_MAX_DEPTH", 1, 5) ??
    fileData.replyMaxDepth ??
    4;
  const replyRateLimitPerMinute =
    parseOptionalInt(
      env.ROOMAGENT_REPLY_RATE_LIMIT_PER_MIN,
      "ROOMAGENT_REPLY_RATE_LIMIT_PER_MIN",
      1,
      60,
    ) ??
    fileData.replyRateLimitPerMinute ??
    6;

  return {
    url: rawUrl,
    repoPath,
    repoFullName: env.ROOMAGENT_REPO?.trim() || fileData.repoFullName || null,
    defaultBranch: env.ROOMAGENT_DEFAULT_BRANCH?.trim() || fileData.defaultBranch || null,
    worktreeDir,
    maxConcurrent,
    agent,
    agents,
    agentTimeoutMs,
    leaseTtlS,
    leaseRenewIntervalMs,
    shutdownGraceMs,
    pollTimeoutMs,
    pollFloorMs,
    artifactPollIntervalMs,
    roomIds,
    dagClaimRooms: fileData.dagClaimRooms ?? [],
    sessionPath,
    statePath,
    githubToken,
    githubApiUrl,
    defaultLeasePaths,
    extraHeaders: parseExtraHeadersFromEnv(env, fileData.extraHeaderEnv),
    agentEnvDenylist,
    agentEnvAllowlist,
    replyToMessages,
    replyTrigger,
    executionMode,
    allowExternalChatTrigger,
    allowAllRoomMembersTrigger,
    replyMaxDepth,
    replyRateLimitPerMinute,
  };
}

export function extractSecretValues(
  config: Pick<BridgeConfig, "githubToken" | "extraHeaders">,
  session?: { bearer?: string } | null,
): string[] {
  const secrets: string[] = [];
  if (session?.bearer) {
    secrets.push(session.bearer);
  }
  if (config.githubToken) {
    secrets.push(config.githubToken);
  }
  for (const value of Object.values(config.extraHeaders)) {
    if (value) {
      secrets.push(value);
    }
  }
  return secrets;
}
