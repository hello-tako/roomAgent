import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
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
  orgId?: string | null;
  evalSuiteId?: string | null;
  workspaceConfigPath?: string | null;
}

export interface BridgeWorkspaceKumiroConfig {
  org_id?: string;
  room_id?: string;
  api_url?: string;
  repo_slug?: string;
  default_lease_paths?: string[];
  eval_suite_id?: string;
}

export interface DiscoveredBridgeWorkspaceConfig {
  configPath: string;
  workspaceRoot: string;
  config: BridgeWorkspaceKumiroConfig;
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

const WORKSPACE_ORG_ID_RE = /^org_[A-Za-z0-9_-]{3,64}$/;
const WORKSPACE_ROOM_ID_RE = /^room_[0-9a-f]{32}$/;
const WORKSPACE_REPO_SLUG_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const WORKSPACE_EVAL_SUITE_ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const UNSAFE_WORKSPACE_URL_CHARS_RE = /["'\\`\r\n]/;

const FORBIDDEN_WORKSPACE_SECRET_KEYS = new Set([
  "token",
  "bearer",
  "secret",
  "api_key",
  "apikey",
  "password",
  "authorization",
  "headers",
  "signing_secret",
  "private_key",
]);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isLocalhostHostname(hostname: string): boolean {
  const lowered = hostname.toLowerCase();
  return (
    lowered === "127.0.0.1" || lowered === "localhost" || lowered === "[::1]" || lowered === "::1"
  );
}

function isSafeRepoRelativeGlob(value: string): boolean {
  if (!value || value.length > 256 || hasControlChars(value)) {
    return false;
  }
  if (value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:/.test(value)) {
    return false;
  }
  const segments = value.replace(/\\/g, "/").split("/");
  return !segments.some((seg) => seg === "..");
}

const WorkspaceApiUrlSchema = z.string().transform((raw, ctx) => {
  const candidate = raw.trim();
  if (!candidate) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "api_url must be a non-empty URL" });
    return z.NEVER;
  }
  if (
    hasControlChars(raw) ||
    hasControlChars(candidate) ||
    /\s/.test(candidate) ||
    UNSAFE_WORKSPACE_URL_CHARS_RE.test(candidate)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "api_url contains unsafe characters",
    });
    return z.NEVER;
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Malformed api_url: ${candidate}` });
    return z.NEVER;
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "api_url must not contain userinfo credentials or fragments",
    });
    return z.NEVER;
  }
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && isLocalhostHostname(parsed.hostname))
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "api_url must use https:// (or http://localhost / http://127.0.0.1)",
    });
    return z.NEVER;
  }
  return parsed.toString().replace(/\/+$/, "");
});

const WorkspaceLeasePathSchema = z.string().transform((raw, ctx) => {
  const trimmed = raw.trim();
  if (hasControlChars(raw) || !isSafeRepoRelativeGlob(trimmed)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Invalid relative lease path "${trimmed}"`,
    });
    return z.NEVER;
  }
  return trimmed;
});

const WorkspaceKumiroConfigSchema = z
  .object({
    org_id: z.string().trim().regex(WORKSPACE_ORG_ID_RE, "Expected org_<identifier>").optional(),
    room_id: z
      .string()
      .trim()
      .regex(WORKSPACE_ROOM_ID_RE, "Expected room_<32 lowercase hex chars>")
      .optional(),
    api_url: WorkspaceApiUrlSchema.optional(),
    repo_slug: z
      .string()
      .trim()
      .regex(WORKSPACE_REPO_SLUG_RE, "Expected owner/repo format")
      .optional(),
    default_lease_paths: z
      .array(WorkspaceLeasePathSchema)
      .max(50)
      .transform((paths) => [...new Set(paths)])
      .optional(),
    eval_suite_id: z
      .string()
      .trim()
      .regex(WORKSPACE_EVAL_SUITE_ID_RE, "Expected 1..80 safe identifier chars")
      .optional(),
  })
  .strict();

function isPathInsideRoot(candidateRealPath: string, rootRealPath: string): boolean {
  const rel = relative(rootRealPath, candidateRealPath);
  return rel === "" || (!rel.startsWith("..") && rel !== ".." && !isAbsolute(rel));
}

function deriveMcpUrl(rawApiUrl: string): string {
  const parsed = new URL(rawApiUrl.trim());
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  if (normalizedPath === "/mcp" || normalizedPath.endsWith("/mcp")) {
    parsed.pathname = normalizedPath;
  } else {
    parsed.pathname = `${normalizedPath}/mcp`;
  }
  return parsed.toString();
}

function hasGitMarkerSync(dir: string): boolean {
  const gitPath = join(dir, ".git");
  if (!existsSync(gitPath)) return false;
  const stat = lstatSync(gitPath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing symlinked .git boundary at ${gitPath}`);
  }
  return stat.isDirectory() || stat.isFile();
}

/**
 * Walks upward from `startDir` looking for `.kumiro.json`, bounded strictly to the
 * nearest `.git` root (or `startDir` itself when outside a git repo) and rejecting
 * any symlink escaping root.
 */
export function discoverBridgeWorkspaceConfig(
  startDir: string,
): DiscoveredBridgeWorkspaceConfig | null {
  const absStart = resolve(startDir);
  if (!existsSync(absStart)) {
    return null;
  }

  let startReal: string;
  try {
    startReal = realpathSync(absStart);
    if (!lstatSync(startReal).isDirectory()) {
      return null;
    }
  } catch {
    return null;
  }

  // Locate nearest .git root upward to bound discovery strictly within the workspace repository.
  let gitRootReal: string | null = null;
  let probe = startReal;
  const fsRoot = parse(startReal).root;
  while (true) {
    if (hasGitMarkerSync(probe)) {
      gitRootReal = probe;
      break;
    }
    if (probe === fsRoot) break;
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  // When not inside a git repository, stop strictly at startReal (never ascend into /tmp or /).
  const boundaryRoot = gitRootReal ?? startReal;
  let current = startReal;
  while (true) {
    if (!isPathInsideRoot(current, boundaryRoot)) {
      break;
    }
    const candidatePath = join(current, ".kumiro.json");
    let stat;
    try {
      stat = lstatSync(candidatePath);
    } catch {
      stat = null;
    }

    if (stat !== null) {
      const symlinkAnchor = gitRootReal ?? current;
      let readablePath = candidatePath;
      if (stat.isSymbolicLink()) {
        let resolvedTarget: string;
        try {
          resolvedTarget = realpathSync(candidatePath);
        } catch {
          throw new Error(`Refusing dangling symlinked .kumiro.json at ${candidatePath}.`);
        }
        if (!isPathInsideRoot(resolvedTarget, symlinkAnchor)) {
          throw new Error(
            `Refusing .kumiro.json symlink escaping workspace root ${symlinkAnchor}: ${candidatePath}`,
          );
        }
        if (!lstatSync(resolvedTarget).isFile()) {
          throw new Error(`Refusing non-regular .kumiro.json target at ${resolvedTarget}.`);
        }
        readablePath = resolvedTarget;
      } else if (!stat.isFile()) {
        throw new Error(`Refusing non-regular .kumiro.json at ${candidatePath}.`);
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(readFileSync(readablePath, "utf8"));
      } catch {
        throw new Error(`Invalid JSON in workspace config: ${candidatePath}`);
      }
      if (parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)) {
        for (const key of Object.keys(parsedJson as Record<string, unknown>)) {
          const lowerKey = key.toLowerCase();
          if (
            FORBIDDEN_WORKSPACE_SECRET_KEYS.has(lowerKey) ||
            lowerKey.includes("token") ||
            lowerKey.includes("secret")
          ) {
            throw new Error(
              `Refusing secret-bearing key "${key}" in workspace config ${candidatePath}: credentials must never be stored in .kumiro.json.`,
            );
          }
        }
      }
      const validated = WorkspaceKumiroConfigSchema.safeParse(parsedJson);
      if (!validated.success) {
        throw new Error(
          `Invalid workspace config ${candidatePath}: ${validated.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
        );
      }
      return {
        configPath: candidatePath,
        workspaceRoot: current,
        config: validated.data,
      };
    }

    if (current === boundaryRoot) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return null;
}

function pickEnv(
  env: NodeJS.ProcessEnv,
  primaryKey: string,
  ...fallbackKeys: string[]
): string | undefined {
  if (env[primaryKey] !== undefined) {
    return env[primaryKey];
  }
  for (const key of fallbackKeys) {
    if (env[key] !== undefined) {
      return env[key];
    }
  }
  return undefined;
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

  const rawExtraHeadersJson = pickEnv(
    env,
    "ROOMAGENT_EXTRA_HEADERS_JSON",
    "KUMIRO_EXTRA_HEADERS_JSON",
  )?.trim();
  if (rawExtraHeadersJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawExtraHeadersJson);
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
  const configPath =
    options.configPath ??
    pickEnv(env, "ROOMAGENT_CONFIG", "KUMIRO_CONFIG") ??
    defaultConfigPath(home);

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

  const workspaceDiscovery = discoverBridgeWorkspaceConfig(cwd);
  const workspaceData = workspaceDiscovery?.config;

  const envApiUrl = env.KUMIRO_API_URL?.trim();
  const explicitUrl =
    env.ROOMAGENT_URL?.trim() ||
    env.KUMIRO_MCP_URL?.trim() ||
    env.KUMIRO_URL?.trim() ||
    (envApiUrl ? deriveMcpUrl(envApiUrl) : "") ||
    fileData.url ||
    "";
  const urlFromWorkspace = !explicitUrl && Boolean(workspaceData?.api_url);
  const rawUrl = explicitUrl || (workspaceData?.api_url ? deriveMcpUrl(workspaceData.api_url) : "");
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
    if (
      urlFromWorkspace &&
      (parsedUrl.username !== "" ||
        parsedUrl.password !== "" ||
        parsedUrl.hash !== "" ||
        (parsedUrl.protocol === "http:" && !isLocalhostHostname(parsedUrl.hostname)))
    ) {
      throw new Error(
        "Workspace .kumiro.json api_url must use https:// (or http://localhost / http://127.0.0.1) without credentials or fragments.",
      );
    }
  } else if (options.requireUrl) {
    throw new Error(
      "ROOMAGENT_URL is required (set env ROOMAGENT_URL / KUMIRO_URL, url in config, or api_url in .kumiro.json).",
    );
  }

  const repoPath = resolveMaybeRelative(
    cwd,
    pickEnv(env, "ROOMAGENT_REPO_PATH", "KUMIRO_REPO_PATH")?.trim() ||
      fileData.repoPath ||
      workspaceDiscovery?.workspaceRoot ||
      cwd,
  );
  const worktreeDir = resolveMaybeRelative(
    repoPath,
    pickEnv(env, "ROOMAGENT_WORKTREE_DIR", "KUMIRO_WORKTREE_DIR")?.trim() ||
      fileData.worktreeDir ||
      "../roomagent-wt",
  );

  const agents: Record<string, string | string[]> = {
    ...DEFAULT_AGENTS,
    ...(fileData.agents ?? {}),
  };

  const rawAgentsJson = pickEnv(env, "ROOMAGENT_AGENTS_JSON", "KUMIRO_AGENTS_JSON")?.trim();
  if (rawAgentsJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawAgentsJson);
    } catch {
      throw new Error("ROOMAGENT_AGENTS_JSON must be valid JSON.");
    }
    const validated = z.record(z.string().min(1), AgentCommandSchema).safeParse(parsed);
    if (!validated.success) {
      throw new Error("ROOMAGENT_AGENTS_JSON must map agent names to command templates.");
    }
    Object.assign(agents, validated.data);
  }

  const agent =
    pickEnv(env, "ROOMAGENT_AGENT", "KUMIRO_AGENT")?.trim() || fileData.agent || "gemini";
  const envAgentCmd = pickEnv(env, "ROOMAGENT_AGENT_CMD", "KUMIRO_AGENT_CMD")?.trim();
  if (envAgentCmd) {
    agents[agent] = envAgentCmd;
  }
  if (!agents[agent]) {
    throw new Error(`Agent "${agent}" is not configured in agents map.`);
  }

  const maxConcurrent =
    parseOptionalInt(
      pickEnv(env, "ROOMAGENT_MAX_CONCURRENT", "KUMIRO_MAX_CONCURRENT"),
      "ROOMAGENT_MAX_CONCURRENT",
      1,
      16,
    ) ??
    fileData.maxConcurrent ??
    2;
  const agentTimeoutMs =
    parseOptionalInt(
      pickEnv(env, "ROOMAGENT_AGENT_TIMEOUT_MS", "KUMIRO_AGENT_TIMEOUT_MS"),
      "ROOMAGENT_AGENT_TIMEOUT_MS",
      1000,
      24 * 60 * 60 * 1000,
    ) ??
    fileData.agentTimeoutMs ??
    45 * 60 * 1000;
  const leaseTtlS =
    parseOptionalInt(
      pickEnv(env, "ROOMAGENT_LEASE_TTL_S", "KUMIRO_LEASE_TTL_S"),
      "ROOMAGENT_LEASE_TTL_S",
      60,
      3600,
    ) ??
    fileData.leaseTtlS ??
    600;
  const leaseRenewIntervalMs =
    parseOptionalInt(
      pickEnv(env, "ROOMAGENT_LEASE_RENEW_MS", "KUMIRO_LEASE_RENEW_MS"),
      "ROOMAGENT_LEASE_RENEW_MS",
      1000,
      1800 * 1000,
    ) ??
    fileData.leaseRenewIntervalMs ??
    Math.max(1000, Math.floor(leaseTtlS * 0.5) * 1000);
  const shutdownGraceMs =
    parseOptionalInt(
      pickEnv(env, "ROOMAGENT_SHUTDOWN_GRACE_MS", "KUMIRO_SHUTDOWN_GRACE_MS"),
      "ROOMAGENT_SHUTDOWN_GRACE_MS",
      500,
      300_000,
    ) ??
    fileData.shutdownGraceMs ??
    15_000;
  const pollTimeoutMs =
    parseOptionalInt(
      pickEnv(env, "ROOMAGENT_POLL_TIMEOUT_MS", "KUMIRO_POLL_TIMEOUT_MS"),
      "ROOMAGENT_POLL_TIMEOUT_MS",
      1000,
      25_000,
    ) ??
    fileData.pollTimeoutMs ??
    20_000;
  const pollFloorMs =
    parseOptionalInt(
      pickEnv(env, "ROOMAGENT_POLL_FLOOR_MS", "KUMIRO_POLL_FLOOR_MS"),
      "ROOMAGENT_POLL_FLOOR_MS",
      250,
      60_000,
    ) ??
    fileData.pollFloorMs ??
    250;
  const artifactPollIntervalMs =
    parseOptionalInt(
      pickEnv(env, "ROOMAGENT_ARTIFACT_POLL_MS", "KUMIRO_ARTIFACT_POLL_MS"),
      "ROOMAGENT_ARTIFACT_POLL_MS",
      1000,
      300_000,
    ) ??
    fileData.artifactPollIntervalMs ??
    15_000;

  const rawEnvRoomIds = pickEnv(env, "ROOMAGENT_ROOM_IDS", "KUMIRO_ROOM_IDS", "KUMIRO_ROOM_ID");
  const envRoomIds = rawEnvRoomIds?.trim()
    ? rawEnvRoomIds
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const workspaceRoomIds = workspaceData?.room_id ? [workspaceData.room_id] : undefined;
  const roomIds = envRoomIds ?? fileData.roomIds ?? workspaceRoomIds ?? [];

  const rawEnvDefaultPaths = pickEnv(
    env,
    "ROOMAGENT_DEFAULT_LEASE_PATHS",
    "KUMIRO_DEFAULT_LEASE_PATHS",
  );
  const envDefaultPaths = rawEnvDefaultPaths?.trim()
    ? rawEnvDefaultPaths
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const defaultLeasePaths =
    envDefaultPaths ?? fileData.defaultLeasePaths ?? workspaceData?.default_lease_paths ?? [];

  const rawEnvDenylist = pickEnv(env, "ROOMAGENT_AGENT_ENV_DENYLIST", "KUMIRO_AGENT_ENV_DENYLIST");
  const envDenylist = rawEnvDenylist?.trim()
    ? rawEnvDenylist
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const extraHeaderEnvVars = fileData.extraHeaderEnv ? Object.values(fileData.extraHeaderEnv) : [];
  const agentEnvDenylist = [
    ...new Set([...(fileData.agentEnvDenylist ?? []), ...envDenylist, ...extraHeaderEnvVars]),
  ];

  const rawEnvAllowlist = pickEnv(
    env,
    "ROOMAGENT_AGENT_ENV_ALLOWLIST",
    "KUMIRO_AGENT_ENV_ALLOWLIST",
  );
  const envAllowlist = rawEnvAllowlist?.trim()
    ? rawEnvAllowlist
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const agentEnvAllowlist = envAllowlist ?? fileData.agentEnvAllowlist ?? [];

  const sessionPath = resolveMaybeRelative(
    cwd,
    pickEnv(env, "ROOMAGENT_SESSION_PATH", "KUMIRO_SESSION_PATH")?.trim() ||
      fileData.sessionPath ||
      defaultSessionPath(home),
  );
  const statePath = resolveMaybeRelative(
    cwd,
    pickEnv(env, "ROOMAGENT_STATE_PATH", "KUMIRO_STATE_PATH")?.trim() ||
      fileData.statePath ||
      defaultStatePath(home),
  );

  const githubApiUrl = (
    env.GITHUB_API_URL?.trim() ||
    fileData.githubApiUrl ||
    "https://api.github.com"
  ).replace(/\/+$/, "");
  const rawGhAuth = env.GITHUB_TOKEN ?? env.GH_TOKEN ?? "";
  const githubToken = rawGhAuth.trim() || null;

  const rawReplyEnv = pickEnv(env, "ROOMAGENT_REPLY_MESSAGES", "KUMIRO_REPLY_MESSAGES")
    ?.trim()
    .toLowerCase();
  const replyToMessages =
    rawReplyEnv === "1" || rawReplyEnv === "true"
      ? true
      : rawReplyEnv === "0" || rawReplyEnv === "false"
        ? false
        : (fileData.replyToMessages ?? false);
  const rawTrig = pickEnv(env, "ROOMAGENT_REPLY_TRIGGER", "KUMIRO_REPLY_TRIGGER")
    ?.trim()
    .toLowerCase();
  const replyTrigger: "mention" | "all" =
    rawTrig === "all" || fileData.replyTrigger === "all" ? "all" : "mention";
  const executionMode =
    pickEnv(env, "ROOMAGENT_EXECUTION_MODE", "KUMIRO_EXECUTION_MODE") ??
    fileData.executionMode ??
    "readonly";
  if (executionMode !== "readonly" && executionMode !== "autonomous") {
    throw new Error("ROOMAGENT_EXECUTION_MODE must be exactly readonly or autonomous.");
  }
  const rawExt = pickEnv(
    env,
    "ROOMAGENT_ALLOW_EXTERNAL_CHAT_TRIGGER",
    "KUMIRO_ALLOW_EXTERNAL_CHAT_TRIGGER",
  )
    ?.trim()
    .toLowerCase();
  const allowExternalChatTrigger =
    rawExt === "1" || rawExt === "true"
      ? true
      : rawExt === "0" || rawExt === "false"
        ? false
        : (fileData.allowExternalChatTrigger ?? false);
  const rawAllMem = pickEnv(
    env,
    "ROOMAGENT_ALLOW_ALL_MEMBERS_TRIGGER",
    "KUMIRO_ALLOW_ALL_MEMBERS_TRIGGER",
  )
    ?.trim()
    .toLowerCase();
  const allowAllRoomMembersTrigger =
    rawAllMem === "1" || rawAllMem === "true"
      ? true
      : rawAllMem === "0" || rawAllMem === "false"
        ? false
        : (fileData.allowAllRoomMembersTrigger ?? false);
  const replyMaxDepth =
    parseOptionalInt(
      pickEnv(env, "ROOMAGENT_REPLY_MAX_DEPTH", "KUMIRO_REPLY_MAX_DEPTH"),
      "ROOMAGENT_REPLY_MAX_DEPTH",
      1,
      5,
    ) ??
    fileData.replyMaxDepth ??
    4;
  const replyRateLimitPerMinute =
    parseOptionalInt(
      pickEnv(env, "ROOMAGENT_REPLY_RATE_LIMIT_PER_MIN", "KUMIRO_REPLY_RATE_LIMIT_PER_MIN"),
      "ROOMAGENT_REPLY_RATE_LIMIT_PER_MIN",
      1,
      60,
    ) ??
    fileData.replyRateLimitPerMinute ??
    6;

  return {
    url: rawUrl,
    repoPath,
    repoFullName:
      pickEnv(env, "ROOMAGENT_REPO", "KUMIRO_REPO")?.trim() ||
      fileData.repoFullName ||
      workspaceData?.repo_slug ||
      null,
    defaultBranch:
      pickEnv(env, "ROOMAGENT_DEFAULT_BRANCH", "KUMIRO_DEFAULT_BRANCH")?.trim() ||
      fileData.defaultBranch ||
      null,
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
    orgId: env.KUMIRO_ORG_ID?.trim() || workspaceData?.org_id || null,
    evalSuiteId: env.KUMIRO_EVAL_SUITE_ID?.trim() || workspaceData?.eval_suite_id || null,
    workspaceConfigPath: workspaceDiscovery?.configPath ?? null,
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
