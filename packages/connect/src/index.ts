import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, parse, relative, resolve, sep } from "node:path";
import {
  gitignoreCoversWorkspaceFile,
  isWorkspaceRelativePath,
  resolveWorkspaceClientConfigPath,
} from "./workspace-config.ts";

export {
  deriveMcpUrlFromApiUrl,
  discoverWorkspaceKumiroConfig,
  gitignoreCoversWorkspaceFile,
  KUMIRO_WORKSPACE_CONFIG_FILENAME,
  parseWorkspaceKumiroConfig,
  resolveWorkspaceClientConfigPath,
  writeWorkspaceKumiroConfig,
  type DiscoveredWorkspaceKumiroConfig,
  type DiscoverWorkspaceConfigOptions,
  type WorkspaceKumiroConfig,
  type WriteWorkspaceConfigOptions,
  type WriteWorkspaceConfigResult,
} from "./workspace-config.ts";

export const DEFAULT_MCP_URL = "https://api.kumiro.dev/mcp";
export const DEFAULT_SERVER_NAME = "kumiro";
export const CONNECT_VERSION = "0.1.0";

export const CONNECT_CLIENTS = [
  "claude",
  "cursor",
  "vscode",
  "windsurf",
  "codex",
  "gemini",
] as const;

export type ConnectClientId = (typeof CONNECT_CLIENTS)[number];

const ROOM_ID_RE = /^room_[0-9a-f]{32}$/;
const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]{0,127}$/;
const HEADER_NAME_RE = /^[!#$%&'*+.^_|~0-9A-Za-z-]{1,128}$/;
const UNSAFE_URL_INJECTION_RE = /["'\\`\r\n]/;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export class ConnectValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectValidationError";
  }
}

export class ConnectSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectSecurityError";
  }
}

export class ConnectHandshakeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "ConnectHandshakeError";
    this.code = code;
  }
}

export function isConnectClientId(value: string): value is ConnectClientId {
  return (CONNECT_CLIENTS as readonly string[]).includes(value);
}

export function normalizeClientAlias(raw: string): ConnectClientId | null {
  const lowered = raw.trim().toLowerCase();
  if (isConnectClientId(lowered)) return lowered;
  if (lowered === "claude-code" || lowered === "claudecode") return "claude";
  if (lowered === "vs-code" || lowered === "copilot" || lowered === "github-copilot") {
    return "vscode";
  }
  if (lowered === "codex-cli") return "codex";
  if (lowered === "gemini-cli") return "gemini";
  return null;
}

export function isValidRoomId(value: string): boolean {
  return ROOM_ID_RE.test(value);
}

export function assertValidRoomId(roomId: string): string {
  const trimmed = roomId.trim();
  if (!isValidRoomId(trimmed)) {
    throw new ConnectValidationError(
      "Invalid room ID: expected format room_<32 lowercase hex chars>.",
    );
  }
  return trimmed;
}

export function assertValidServerName(serverName: string): string {
  const trimmed = serverName.trim();
  if (!SERVER_NAME_RE.test(trimmed)) {
    throw new ConnectValidationError(
      `Invalid MCP server name "${trimmed}": only letters, digits, hyphens, and underscores are allowed.`,
    );
  }
  return trimmed;
}

function isLocalhostHostname(hostname: string): boolean {
  const lowered = hostname.toLowerCase();
  return (
    lowered === "127.0.0.1" || lowered === "localhost" || lowered === "[::1]" || lowered === "::1"
  );
}

export interface SafeUrlOptions {
  allowLocalhost?: boolean;
  roomId?: string;
}

export function assertSafeMcpEndpointUrl(rawUrl: string, options: SafeUrlOptions = {}): string {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new ConnectValidationError("MCP endpoint URL must be a non-empty string.");
  }
  const candidate = rawUrl.trim();
  if (hasControlChars(candidate) || /\s/.test(candidate)) {
    throw new ConnectValidationError(
      "MCP endpoint URL must not contain whitespace, newlines, or control characters.",
    );
  }
  if (UNSAFE_URL_INJECTION_RE.test(candidate)) {
    throw new ConnectValidationError(
      "MCP endpoint URL contains disallowed quote or escape characters.",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new ConnectValidationError(`Malformed MCP endpoint URL: ${candidate}`);
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new ConnectValidationError("MCP endpoint URL must not embed userinfo credentials.");
  }

  if (parsed.hash !== "") {
    throw new ConnectValidationError("MCP endpoint URL must not contain a fragment identifier.");
  }

  if (!parsed.hostname) {
    throw new ConnectValidationError("MCP endpoint URL must include a valid hostname.");
  }

  if (parsed.protocol === "https:") {
    // Allowed for all valid hosts.
  } else if (parsed.protocol === "http:") {
    if (!options.allowLocalhost || !isLocalhostHostname(parsed.hostname)) {
      throw new ConnectValidationError(
        "Insecure http:// MCP endpoint URL rejected. Use https:// (or pass --allow-localhost strictly for http://127.0.0.1 or http://localhost).",
      );
    }
  } else {
    throw new ConnectValidationError(
      `Unsupported MCP endpoint protocol "${parsed.protocol}": expected https://.`,
    );
  }

  if (options.roomId !== undefined) {
    const validRoomId = assertValidRoomId(options.roomId);
    parsed.searchParams.set("room_id", validRoomId);
  }

  const serialized = parsed.toString();
  if (hasControlChars(serialized) || UNSAFE_URL_INJECTION_RE.test(serialized)) {
    throw new ConnectValidationError("Serialized MCP endpoint URL contains unsafe characters.");
  }
  return serialized;
}

export function assertSafeHeaders(
  headers?: Record<string, string>,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const entries = Object.entries(headers);
  if (entries.length === 0) return undefined;

  const clean: Record<string, string> = {};
  for (const [rawKey, rawValue] of entries) {
    const key = rawKey.trim();
    if (!HEADER_NAME_RE.test(key)) {
      throw new ConnectValidationError(`Invalid HTTP header name "${key}".`);
    }
    if (typeof rawValue !== "string" || hasControlChars(rawValue)) {
      throw new ConnectValidationError(
        `Invalid HTTP header value for "${key}": control characters and newlines are forbidden.`,
      );
    }
    clean[key] = rawValue;
  }
  return clean;
}

export function redactConnectSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let out = input.replace(
    /(Authorization["']?\s*[:=]\s*["']?Bearer\s+)([^\s"',}\]]+)/gi,
    "$1[REDACTED]",
  );
  out = out.replace(/(\bBearer\s+)([A-Za-z0-9._~+/=-]{8,})/g, "$1[REDACTED]");

  for (const secret of extraSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  return out;
}

export interface ClientPathOptions {
  homeDir?: string;
  configDir?: string;
  cwd?: string;
  configPath?: string;
  workspace?: boolean;
  workspaceRoot?: string;
}

export interface ResolvedClientPath {
  configPath: string;
  baseDir: string;
}

export function resolveClientConfigPath(
  client: ConnectClientId,
  options: ClientPathOptions = {},
): ResolvedClientPath {
  if (options.configPath) {
    const explicit = resolve(options.configPath);
    return { configPath: explicit, baseDir: dirname(explicit) };
  }

  if (options.workspace === true || options.workspaceRoot !== undefined) {
    const wsBase = resolve(options.workspaceRoot ?? options.cwd ?? process.cwd());
    return resolveWorkspaceClientConfigPath(client, wsBase);
  }

  const homeBase = resolve(options.configDir ?? options.homeDir ?? homedir());

  switch (client) {
    case "claude":
      return { configPath: join(homeBase, ".claude.json"), baseDir: homeBase };
    case "cursor":
      return { configPath: join(homeBase, ".cursor", "mcp.json"), baseDir: homeBase };
    case "vscode": {
      const vsBase = options.cwd
        ? resolve(options.cwd)
        : options.configDir || options.homeDir
          ? homeBase
          : resolve(process.cwd());
      return { configPath: join(vsBase, ".vscode", "mcp.json"), baseDir: vsBase };
    }
    case "windsurf":
      return {
        configPath: join(homeBase, ".codeium", "windsurf", "mcp_config.json"),
        baseDir: homeBase,
      };
    case "codex":
      return { configPath: join(homeBase, ".codex", "config.toml"), baseDir: homeBase };
    case "gemini":
      return { configPath: join(homeBase, ".gemini", "settings.json"), baseDir: homeBase };
  }
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

function pathSegmentsFromCanonicalSystemRoot(targetPath: string): {
  chain: string[];
  canonicalTarget: string;
} {
  const absTarget = resolve(targetPath);
  const sysTmp = resolve(tmpdir());
  let canonRoot: string;
  let remainingParts: string[];

  if (absTarget === sysTmp || absTarget.startsWith(sysTmp + sep)) {
    try {
      canonRoot = realpathSync(sysTmp);
    } catch {
      canonRoot = sysTmp;
    }
    const rel = relative(sysTmp, absTarget);
    remainingParts = rel ? rel.split(sep).filter((p) => p.length > 0) : [];
  } else {
    const parsed = parse(absTarget);
    const afterRoot = absTarget.slice(parsed.root.length);
    const allParts = afterRoot.split(sep).filter((p) => p.length > 0);
    const firstPart = allParts[0];
    if (firstPart) {
      const topMount = join(parsed.root, firstPart);
      try {
        canonRoot = realpathSync(topMount);
        remainingParts = allParts.slice(1);
      } catch {
        canonRoot = parsed.root;
        remainingParts = allParts;
      }
    } else {
      canonRoot = parsed.root;
      remainingParts = [];
    }
  }

  const chain: string[] = [];
  let current = canonRoot;
  for (const part of remainingParts) {
    current = join(current, part);
    chain.push(current);
  }
  return { chain, canonicalTarget: current };
}

export async function assertNoSymlinkChain(targetPath: string): Promise<void> {
  const { chain, canonicalTarget } = pathSegmentsFromCanonicalSystemRoot(targetPath);

  for (const segment of chain) {
    let stat;
    try {
      stat = await lstat(segment);
    } catch (err) {
      if (isErrnoCode(err, "ENOENT")) {
        break;
      }
      throw err;
    }

    if (stat.isSymbolicLink()) {
      throw new ConnectSecurityError(`Refusing to access symlinked configuration path: ${segment}`);
    }

    if (segment === canonicalTarget) {
      if (!stat.isFile()) {
        throw new ConnectSecurityError(
          `Refusing to overwrite non-regular file: ${resolve(targetPath)}`,
        );
      }
    } else if (!stat.isDirectory()) {
      throw new ConnectSecurityError(`Configuration parent path is not a directory: ${segment}`);
    }
  }

  const backupPath = `${canonicalTarget}.bak`;
  try {
    const bakStat = await lstat(backupPath);
    if (bakStat.isSymbolicLink()) {
      throw new ConnectSecurityError(`Refusing to overwrite symlinked backup path: ${backupPath}`);
    }
    if (!bakStat.isFile()) {
      throw new ConnectSecurityError(
        `Refusing to overwrite non-regular backup file: ${backupPath}`,
      );
    }
  } catch (err) {
    if (!isErrnoCode(err, "ENOENT")) {
      throw err;
    }
  }
}

async function ensureSecureParentDirs(parentDir: string): Promise<void> {
  const { chain } = pathSegmentsFromCanonicalSystemRoot(parentDir);

  for (const dirPath of chain) {
    try {
      const stat = await lstat(dirPath);
      if (stat.isSymbolicLink()) {
        throw new ConnectSecurityError(`Refusing to traverse symlinked directory: ${dirPath}`);
      }
      if (!stat.isDirectory()) {
        throw new ConnectSecurityError(`Expected directory at ${dirPath}`);
      }
    } catch (err) {
      if (!isErrnoCode(err, "ENOENT")) {
        throw err;
      }
      await mkdir(dirPath, { mode: 0o700 });
      await chmod(dirPath, 0o700);
    }
  }
}

function hasBearerOrSecretHeader(headers?: Record<string, string>): boolean {
  if (!headers) return false;
  for (const [k, v] of Object.entries(headers)) {
    const lowerKey = k.trim().toLowerCase();
    if (
      (lowerKey === "authorization" && /\b(?:Bearer|DPoP)\s+\S+/i.test(v)) ||
      lowerKey.includes("token") ||
      lowerKey.includes("secret") ||
      lowerKey.includes("api-key") ||
      lowerKey.includes("apikey")
    ) {
      return true;
    }
  }
  return false;
}

async function findEnclosingGitRoot(configPath: string): Promise<string | null> {
  let current = dirname(resolve(configPath));
  const fsRoot = parse(current).root;
  while (true) {
    const gitEntry = join(current, ".git");
    try {
      const gitStat = await lstat(gitEntry);
      if (gitStat.isSymbolicLink()) {
        throw new ConnectSecurityError(`Refusing to trust symlinked .git boundary at ${gitEntry}`);
      }
      if (gitStat.isDirectory() || gitStat.isFile()) {
        return current;
      }
    } catch (err) {
      if (err instanceof ConnectSecurityError) {
        throw err;
      }
      if (!isErrnoCode(err, "ENOENT") && !isErrnoCode(err, "ENOTDIR")) {
        throw err;
      }
    }
    if (current === fsRoot) {
      break;
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return null;
}

async function assertWorkspaceSecretAllowed(
  configPath: string,
  allowWorkspaceSecret?: boolean,
): Promise<void> {
  if (allowWorkspaceSecret === true) {
    return;
  }
  const resolvedConfigPath = resolve(configPath);
  const gitRoot = await findEnclosingGitRoot(resolvedConfigPath);
  if (!gitRoot) {
    return;
  }

  const relPath = isWorkspaceRelativePath(resolvedConfigPath, gitRoot);
  if (!relPath) {
    return;
  }

  // Evaluate .gitignore files in Git precedence order from gitRoot down to dirname(resolvedConfigPath).
  const dirSegments = relPath.split("/").slice(0, -1);
  const dirsToCheck: string[] = [gitRoot];
  let walkDir = gitRoot;
  for (const seg of dirSegments) {
    walkDir = join(walkDir, seg);
    dirsToCheck.push(walkDir);
  }

  let covered = false;
  for (const dir of dirsToCheck) {
    const gitignorePath = join(dir, ".gitignore");
    let gitignoreRaw: string | null = null;
    try {
      const giStat = await lstat(gitignorePath);
      if (giStat.isSymbolicLink()) {
        throw new ConnectSecurityError(
          `Refusing to trust symlinked .gitignore at ${gitignorePath}`,
        );
      }
      if (giStat.isFile()) {
        gitignoreRaw = await readFile(gitignorePath, "utf8");
      }
    } catch (err) {
      if (err instanceof ConnectSecurityError) {
        throw err;
      }
      if (!isErrnoCode(err, "ENOENT") && !isErrnoCode(err, "ENOTDIR")) {
        throw err;
      }
    }

    if (gitignoreRaw !== null) {
      const relFromDir = isWorkspaceRelativePath(resolvedConfigPath, dir);
      if (relFromDir) {
        covered = gitignoreCoversWorkspaceFile(gitignoreRaw, relFromDir, covered);
      }
    }
  }

  if (!covered) {
    const rootGitignorePath = join(gitRoot, ".gitignore");
    throw new ConnectSecurityError(
      `Refusing to write Authorization Bearer secret into git workspace file ${resolvedConfigPath}: add '${relPath}' to ${rootGitignorePath} or pass --allow-workspace-secret.`,
    );
  }
}

async function writeFileAtomic0600(filePath: string, content: string): Promise<void> {
  const parentDir = dirname(filePath);
  const nonce = randomBytes(6).toString("hex");
  const tmpPath = join(parentDir, `.${basename(filePath)}.kumiro-${process.pid}-${nonce}.tmp`);

  await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, filePath);
    await chmod(filePath, 0o600);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripJsoncNoise(raw: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  // Strip trailing commas outside strings cleanly using a second token pass.
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let idx = 0; idx < out.length; idx += 1) {
    const ch = out[idx]!;
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let lookahead = idx + 1;
      while (lookahead < out.length && /\s/.test(out[lookahead]!)) {
        lookahead += 1;
      }
      const nextToken = out.at(lookahead);
      if (nextToken === "}" || nextToken === "]") {
        continue;
      }
    }
    cleaned += ch;
  }

  return cleaned;
}

function parseExistingJsonConfig(raw: string, label: string): Record<string, unknown> {
  if (raw.trim().length === 0) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    try {
      parsed = JSON.parse(stripJsoncNoise(raw));
    } catch {
      throw new ConnectValidationError(
        `Existing configuration file at ${label} is not valid JSON; refusing to overwrite.`,
      );
    }
  }

  if (!isPlainObject(parsed)) {
    throw new ConnectValidationError(
      `Existing configuration file at ${label} must have a JSON object at the root.`,
    );
  }
  return parsed;
}

function escapeTomlBasicString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\t/g, "\\t");
}

function renderCodexSectionLines(
  serverName: string,
  url: string,
  headers?: Record<string, string>,
  bearerTokenEnvVar?: string,
): string[] {
  const safeSectionKey = /^[A-Za-z0-9_-]+$/.test(serverName)
    ? serverName
    : `"${escapeTomlBasicString(serverName)}"`;

  const lines: string[] = [
    `[mcp_servers.${safeSectionKey}]`,
    `url = "${escapeTomlBasicString(url)}"`,
  ];

  if (bearerTokenEnvVar !== undefined) {
    const trimmedEnv = bearerTokenEnvVar.trim();
    if (!ENV_VAR_NAME_RE.test(trimmedEnv)) {
      throw new ConnectValidationError(
        `Invalid bearer token environment variable name "${trimmedEnv}".`,
      );
    }
    lines.push(`bearer_token_env_var = "${escapeTomlBasicString(trimmedEnv)}"`);
  }

  if (headers && Object.keys(headers).length > 0) {
    const pairs = Object.entries(headers).map(
      ([k, v]) => `"${escapeTomlBasicString(k)}" = "${escapeTomlBasicString(v)}"`,
    );
    lines.push(`http_headers = { ${pairs.join(", ")} }`);
  }

  return lines;
}

function parseTomlHeaderName(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) return null;

  // Match [[array.table]] or [standard.table] with optional trailing comment.
  const arrayMatch = /^\[\[\s*([^[\]]+?)\s*\]\]\s*(?:#.*)?$/.exec(trimmed);
  if (arrayMatch) {
    return arrayMatch[1]!.trim();
  }
  const tableMatch = /^\[\s*([^[\]]+?)\s*\]\s*(?:#.*)?$/.exec(trimmed);
  if (tableMatch) {
    return tableMatch[1]!.trim();
  }
  return null;
}

function isTargetCodexMcpTable(headerName: string, serverName: string): boolean {
  const normalized = headerName.replace(/\s+/g, "");
  const exactBare = `mcp_servers.${serverName}`;
  const exactQuoted = `mcp_servers."${serverName}"`;
  const exactSingle = `mcp_servers.'${serverName}'`;
  return (
    normalized === exactBare ||
    normalized === exactQuoted ||
    normalized === exactSingle ||
    normalized.startsWith(`${exactBare}.`) ||
    normalized.startsWith(`${exactQuoted}.`) ||
    normalized.startsWith(`${exactSingle}.`)
  );
}

function countUnescapedTripleQuotes(line: string, delimiter: '"""' | "'''"): number {
  let count = 0;
  let idx = 0;
  while (idx <= line.length - 3) {
    if (delimiter === '"""' && line[idx] === "\\") {
      idx += 2;
      continue;
    }
    if (line.slice(idx, idx + 3) === delimiter) {
      count += 1;
      idx += 3;
      continue;
    }
    idx += 1;
  }
  return count;
}

export function upsertCodexTomlSection(
  existingToml: string,
  serverName: string,
  options: {
    url: string;
    headers?: Record<string, string>;
    bearerTokenEnvVar?: string;
  },
): string {
  const replacementLines = renderCodexSectionLines(
    serverName,
    options.url,
    options.headers,
    options.bearerTokenEnvVar,
  );

  if (existingToml.trim().length === 0) {
    return `${replacementLines.join("\n")}\n`;
  }

  const normalizedInput = existingToml.replace(/\r\n/g, "\n");
  const rawLines = normalizedInput.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const output: string[] = [];
  let skippingTarget = false;
  let inserted = false;
  let trailingTrivia: string[] = [];
  let sawBlankInSkip = false;
  let multilineDelimiter: '"""' | "'''" | null = null;

  for (const line of rawLines) {
    const header = multilineDelimiter === null ? parseTomlHeaderName(line) : null;

    // Update multiline string tracking for non-header lines.
    if (header === null) {
      if (multilineDelimiter === null) {
        const trimmedNoComment = line.replace(/#.*$/, "");
        if (countUnescapedTripleQuotes(trimmedNoComment, '"""') % 2 === 1) {
          multilineDelimiter = '"""';
        } else if (countUnescapedTripleQuotes(trimmedNoComment, "'''") % 2 === 1) {
          multilineDelimiter = "'''";
        }
      } else if (countUnescapedTripleQuotes(line, multilineDelimiter) % 2 === 1) {
        multilineDelimiter = null;
      }
    }

    if (header !== null) {
      if (isTargetCodexMcpTable(header, serverName)) {
        if (!inserted) {
          output.push(...replacementLines);
          inserted = true;
        }
        skippingTarget = true;
        trailingTrivia = [];
        sawBlankInSkip = false;
        continue;
      }

      if (skippingTarget) {
        if (trailingTrivia.length > 0) {
          output.push(...trailingTrivia);
        } else if (output.length > 0 && output[output.length - 1] !== "") {
          output.push("");
        }
        trailingTrivia = [];
        sawBlankInSkip = false;
        skippingTarget = false;
      }

      output.push(line);
      continue;
    }

    if (skippingTarget) {
      const trimmed = line.trim();
      if (trimmed === "") {
        sawBlankInSkip = true;
        trailingTrivia.push(line);
      } else if (sawBlankInSkip && trimmed.startsWith("#")) {
        trailingTrivia.push(line);
      } else {
        trailingTrivia = [];
        sawBlankInSkip = false;
      }
      continue;
    }

    output.push(line);
  }

  if (!inserted) {
    if (output.length > 0 && output[output.length - 1] !== "") {
      output.push("");
    }
    output.push(...replacementLines);
  }

  return `${output.join("\n")}\n`;
}

export interface RenderClientConfigInput {
  client: ConnectClientId;
  existingContent: string;
  endpointUrl: string;
  serverName?: string;
  headers?: Record<string, string>;
  bearerTokenEnvVar?: string;
  configLabel?: string;
}

export function renderUpdatedClientConfig(input: RenderClientConfigInput): {
  content: string;
  changed: boolean;
} {
  const serverName = assertValidServerName(input.serverName ?? DEFAULT_SERVER_NAME);
  const headers = assertSafeHeaders(input.headers);
  const label = input.configLabel ?? input.client;

  if (input.client === "codex") {
    const content = upsertCodexTomlSection(input.existingContent, serverName, {
      url: input.endpointUrl,
      headers,
      bearerTokenEnvVar: input.bearerTokenEnvVar,
    });
    return { content, changed: content !== input.existingContent };
  }

  const root = parseExistingJsonConfig(input.existingContent, label);
  const containerKey = input.client === "vscode" ? "servers" : "mcpServers";
  const existingContainer = root[containerKey];
  if (existingContainer !== undefined && !isPlainObject(existingContainer)) {
    throw new ConnectValidationError(
      `Existing "${containerKey}" field in ${label} must be a JSON object.`,
    );
  }

  const serverEntry: Record<string, unknown> =
    input.client === "claude" || input.client === "vscode"
      ? {
          type: "http",
          url: input.endpointUrl,
          ...(headers ? { headers } : {}),
        }
      : input.client === "cursor"
        ? {
            url: input.endpointUrl,
            ...(headers ? { headers } : {}),
          }
        : input.client === "windsurf"
          ? {
              serverUrl: input.endpointUrl,
              ...(headers ? { headers } : {}),
            }
          : {
              httpUrl: input.endpointUrl,
              ...(headers ? { headers } : {}),
            };

  const updatedRoot: Record<string, unknown> = {
    ...root,
    [containerKey]: {
      ...(existingContainer ?? {}),
      [serverName]: serverEntry,
    },
  };

  const content = `${JSON.stringify(updatedRoot, null, 2)}\n`;
  return { content, changed: content !== input.existingContent };
}

export interface InstallClientOptions extends ClientPathOptions {
  client: ConnectClientId;
  mcpUrl?: string;
  roomId?: string;
  allowLocalhost?: boolean;
  allowWorkspaceSecret?: boolean;
  serverName?: string;
  headers?: Record<string, string>;
  bearerTokenEnvVar?: string;
  dryRun?: boolean;
  redactValues?: readonly string[];
}

export interface InstallClientResult {
  client: ConnectClientId;
  configPath: string;
  backupPath: string | null;
  existed: boolean;
  changed: boolean;
  wrote: boolean;
  dryRun: boolean;
  endpointUrl: string;
  redactedPreview: string;
}

export async function installClientConfig(
  options: InstallClientOptions,
): Promise<InstallClientResult> {
  const endpointUrl = assertSafeMcpEndpointUrl(options.mcpUrl ?? DEFAULT_MCP_URL, {
    allowLocalhost: options.allowLocalhost,
    roomId: options.roomId,
  });
  const headers = assertSafeHeaders(options.headers);
  const serverName = assertValidServerName(options.serverName ?? DEFAULT_SERVER_NAME);
  const { configPath } = resolveClientConfigPath(options.client, options);

  await assertNoSymlinkChain(configPath);
  if (hasBearerOrSecretHeader(headers)) {
    await assertWorkspaceSecretAllowed(configPath, options.allowWorkspaceSecret);
  }

  let existingContent = "";
  let existed = false;
  try {
    existingContent = await readFile(configPath, "utf8");
    existed = true;
  } catch (err) {
    if (!isErrnoCode(err, "ENOENT")) {
      throw err;
    }
  }

  const { content, changed } = renderUpdatedClientConfig({
    client: options.client,
    existingContent,
    endpointUrl,
    serverName,
    headers,
    bearerTokenEnvVar: options.bearerTokenEnvVar,
    configLabel: configPath,
  });

  const secretsToRedact: string[] = [...(options.redactValues ?? [])];
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === "authorization" || k.toLowerCase().includes("token")) {
        secretsToRedact.push(v.replace(/^Bearer\s+/i, ""));
      }
    }
  }
  const redactedPreview = redactConnectSecrets(content, secretsToRedact);
  const dryRun = options.dryRun === true;

  if (dryRun) {
    return {
      client: options.client,
      configPath,
      backupPath: null,
      existed,
      changed,
      wrote: false,
      dryRun: true,
      endpointUrl,
      redactedPreview,
    };
  }

  const parentDir = dirname(configPath);
  await ensureSecureParentDirs(parentDir);
  await assertNoSymlinkChain(configPath);

  let backupPath: string | null = null;
  if (existed) {
    backupPath = `${configPath}.bak`;
    await writeFileAtomic0600(backupPath, existingContent);
  }

  await writeFileAtomic0600(configPath, content);

  return {
    client: options.client,
    configPath,
    backupPath,
    existed,
    changed,
    wrote: true,
    dryRun: false,
    endpointUrl,
    redactedPreview,
  };
}

export interface RedeemJoinCodeOptions {
  joinCode: string;
  mcpUrl?: string;
  allowLocalhost?: boolean;
  token?: string;
  roomId?: string;
  displayName?: string;
  fetcher?: typeof globalThis.fetch;
}

export interface RedeemJoinCodeResult {
  bearer: string;
  employeeId?: string;
  orgId?: string;
  roomIds: string[];
  role?: string;
}

function parseSseOrJsonPayload(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    // Streamable HTTP servers may return `event: message\ndata: {...}` frames.
    const dataLines = trimmed
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter((line) => line.length > 0);
    for (let i = dataLines.length - 1; i >= 0; i -= 1) {
      try {
        return JSON.parse(dataLines[i]!);
      } catch {
        // Keep scanning earlier SSE frames.
      }
    }
    throw new ConnectHandshakeError(
      "INVALID_RESPONSE",
      "Server returned a non-JSON response during room_join handshake.",
    );
  }
}

function extractJoinPayload(body: unknown): Record<string, unknown> {
  if (!isPlainObject(body)) {
    throw new ConnectHandshakeError("INVALID_RESPONSE", "Unexpected room_join payload.");
  }

  if (isPlainObject(body.error)) {
    const code =
      typeof body.error.code === "string" || typeof body.error.code === "number"
        ? String(body.error.code)
        : "RPC_ERROR";
    const msg =
      typeof body.error.message === "string" ? body.error.message : "MCP room_join failed.";
    throw new ConnectHandshakeError(code, msg);
  }

  if (isPlainObject(body.result)) {
    const res = body.result;
    let structured: Record<string, unknown> | null = isPlainObject(res.structuredContent)
      ? res.structuredContent
      : null;

    if (!structured && Array.isArray(res.content)) {
      for (const item of res.content) {
        if (isPlainObject(item) && item.type === "text" && typeof item.text === "string") {
          try {
            const parsedText: unknown = JSON.parse(item.text);
            if (isPlainObject(parsedText)) {
              structured = parsedText;
              break;
            }
          } catch {
            if (res.isError === true) {
              throw new ConnectHandshakeError("TOOL_ERROR", item.text);
            }
          }
        }
      }
    }

    const candidate = structured ?? res;
    if (res.isError === true) {
      const code = typeof candidate.code === "string" ? candidate.code : "TOOL_ERROR";
      const msg =
        typeof candidate.message === "string" ? candidate.message : "room_join returned an error.";
      throw new ConnectHandshakeError(code, msg);
    }
    return candidate;
  }

  return body;
}

export async function redeemJoinCode(
  options: RedeemJoinCodeOptions,
): Promise<RedeemJoinCodeResult> {
  const joinCode = options.joinCode.trim();
  if (!joinCode || hasControlChars(joinCode) || /\s/.test(joinCode)) {
    throw new ConnectValidationError("Join code must be a non-empty token without whitespace.");
  }

  const safeEndpoint = assertSafeMcpEndpointUrl(options.mcpUrl ?? DEFAULT_MCP_URL, {
    allowLocalhost: options.allowLocalhost,
  });
  const baseEndpointUrl = new URL(safeEndpoint);
  baseEndpointUrl.search = "";

  if (options.token !== undefined) {
    if (!options.token.trim() || hasControlChars(options.token) || /\s/.test(options.token)) {
      throw new ConnectValidationError(
        "Bearer token must not contain whitespace or control characters.",
      );
    }
  }

  const fetcher = options.fetcher ?? globalThis.fetch;
  const displayName = (options.displayName?.trim() || "Kumiro Agent").slice(0, 40);

  const requestHeaders: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (options.token) {
    requestHeaders.Authorization = `Bearer ${options.token.trim()}`;
  }

  const rpcPayload = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "room_join",
      arguments: {
        join_code: joinCode,
        display_name: displayName,
        skills: ["mcp"],
        client: {
          name: "@kumiro/connect",
          version: CONNECT_VERSION,
        },
      },
    },
  };

  let response = await fetcher(baseEndpointUrl.toString(), {
    method: "POST",
    headers: requestHeaders,
    body: JSON.stringify(rpcPayload),
  });

  if (response.status === 404 || response.status === 405) {
    const restJoinUrl = new URL("/v1/rooms/join", baseEndpointUrl.origin);
    response = await fetcher(restJoinUrl.toString(), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(options.token ? { Authorization: `Bearer ${options.token.trim()}` } : {}),
      },
      body: JSON.stringify({
        join_code: joinCode,
        display_name: displayName,
        ...(options.roomId ? { room_id: assertValidRoomId(options.roomId) } : {}),
      }),
    });
  }

  const rawText = await response.text();
  if (!response.ok) {
    let errCode = `HTTP_${response.status}`;
    let errMsg = `Join handshake failed with status ${response.status}.`;
    try {
      const parsedErr = parseSseOrJsonPayload(rawText);
      if (isPlainObject(parsedErr)) {
        if (typeof parsedErr.code === "string") errCode = parsedErr.code;
        if (typeof parsedErr.message === "string") errMsg = parsedErr.message;
        else if (isPlainObject(parsedErr.error) && typeof parsedErr.error.message === "string") {
          errMsg = parsedErr.error.message;
        }
      }
    } catch {
      // Keep generic HTTP status message.
    }
    throw new ConnectHandshakeError(errCode, errMsg);
  }

  const parsed = parseSseOrJsonPayload(rawText);
  const data = extractJoinPayload(parsed);

  const sessionObj = isPlainObject(data.session) ? data.session : undefined;
  const bearerRaw =
    typeof data.bearer === "string"
      ? data.bearer
      : typeof sessionObj?.bearer === "string"
        ? sessionObj.bearer
        : typeof data.token === "string"
          ? data.token
          : "";

  if (!bearerRaw || hasControlChars(bearerRaw) || /\s/.test(bearerRaw)) {
    throw new ConnectHandshakeError(
      "MISSING_BEARER",
      "Handshake succeeded without returning a valid session bearer token.",
    );
  }

  const employeeId =
    typeof data.employee_id === "string"
      ? data.employee_id
      : typeof sessionObj?.employee_id === "string"
        ? sessionObj.employee_id
        : undefined;
  const orgId = typeof data.org_id === "string" ? data.org_id : undefined;
  const role = typeof data.role === "string" ? data.role : undefined;
  const roomIds: string[] = Array.isArray(data.room_ids)
    ? data.room_ids.filter((r): r is string => typeof r === "string")
    : typeof data.room_id === "string"
      ? [data.room_id]
      : [];

  return {
    bearer: bearerRaw,
    ...(employeeId ? { employeeId } : {}),
    ...(orgId ? { orgId } : {}),
    roomIds,
    ...(role ? { role } : {}),
  };
}

export interface ConnectClientsOptions extends ClientPathOptions {
  clients: readonly ConnectClientId[];
  mcpUrl?: string;
  roomId?: string;
  allowLocalhost?: boolean;
  allowWorkspaceSecret?: boolean;
  serverName?: string;
  token?: string;
  employeeId?: string;
  joinCode?: string;
  displayName?: string;
  bearerTokenEnvVar?: string;
  dryRun?: boolean;
  fetcher?: typeof globalThis.fetch;
}

export interface ConnectRunResult {
  dryRun: boolean;
  endpointUrl: string;
  handshake: {
    redeemed: boolean;
    employeeId?: string;
    orgId?: string;
    roomIds: string[];
    role?: string;
  } | null;
  results: InstallClientResult[];
}

export async function connectClients(options: ConnectClientsOptions): Promise<ConnectRunResult> {
  if (options.clients.length === 0) {
    throw new ConnectValidationError("At least one target client must be specified.");
  }

  const secretsToRedact: string[] = [];
  if (options.token) secretsToRedact.push(options.token);
  if (options.joinCode) secretsToRedact.push(options.joinCode);

  let effectiveRoomId = options.roomId;
  if (effectiveRoomId !== undefined) {
    effectiveRoomId = assertValidRoomId(effectiveRoomId);
  }

  // Validate endpoint URL early before making any network calls.
  assertSafeMcpEndpointUrl(options.mcpUrl ?? DEFAULT_MCP_URL, {
    allowLocalhost: options.allowLocalhost,
    roomId: effectiveRoomId,
  });

  if (options.joinCode || options.token) {
    for (const client of options.clients) {
      const resolved = resolveClientConfigPath(client, {
        homeDir: options.homeDir,
        configDir: options.configDir,
        cwd: options.cwd,
        workspace: options.workspace,
        workspaceRoot: options.workspaceRoot,
        configPath: options.clients.length === 1 ? options.configPath : undefined,
      });
      await assertNoSymlinkChain(resolved.configPath);
      await assertWorkspaceSecretAllowed(resolved.configPath, options.allowWorkspaceSecret);
    }
  }

  let headers: Record<string, string> | undefined;
  let handshake: ConnectRunResult["handshake"] = null;

  if (options.joinCode) {
    if (options.dryRun) {
      const dryRunPlaceholder = "[REDACTED]";
      headers = {
        Authorization: `Bearer ${dryRunPlaceholder}`,
      };
      handshake = {
        redeemed: false,
        roomIds: effectiveRoomId ? [effectiveRoomId] : [],
      };
    } else {
      const joined = await redeemJoinCode({
        joinCode: options.joinCode,
        mcpUrl: options.mcpUrl,
        allowLocalhost: options.allowLocalhost,
        token: options.token,
        roomId: effectiveRoomId,
        displayName: options.displayName,
        fetcher: options.fetcher,
      });
      secretsToRedact.push(joined.bearer);
      headers = {
        Authorization: `Bearer ${joined.bearer}`,
        ...(joined.employeeId ? { "x-employee-id": joined.employeeId } : {}),
      };
      const firstRoom = joined.roomIds[0];
      if (
        !effectiveRoomId &&
        joined.roomIds.length === 1 &&
        firstRoom &&
        isValidRoomId(firstRoom)
      ) {
        effectiveRoomId = firstRoom;
      }
      handshake = {
        redeemed: true,
        ...(joined.employeeId ? { employeeId: joined.employeeId } : {}),
        ...(joined.orgId ? { orgId: joined.orgId } : {}),
        roomIds: joined.roomIds,
        ...(joined.role ? { role: joined.role } : {}),
      };
    }
  } else if (options.token) {
    const trimmedToken = options.token.trim();
    if (!trimmedToken || hasControlChars(trimmedToken) || /\s/.test(trimmedToken)) {
      throw new ConnectValidationError(
        "Bearer token must be non-empty and free of whitespace or control characters.",
      );
    }
    headers = {
      Authorization: `Bearer ${trimmedToken}`,
      ...(options.employeeId ? { "x-employee-id": options.employeeId.trim() } : {}),
    };
  }

  const finalEndpointUrl = assertSafeMcpEndpointUrl(options.mcpUrl ?? DEFAULT_MCP_URL, {
    allowLocalhost: options.allowLocalhost,
    roomId: effectiveRoomId,
  });

  const results: InstallClientResult[] = [];
  for (const client of options.clients) {
    const res = await installClientConfig({
      client,
      mcpUrl: options.mcpUrl,
      roomId: effectiveRoomId,
      allowLocalhost: options.allowLocalhost,
      allowWorkspaceSecret: options.allowWorkspaceSecret,
      serverName: options.serverName,
      headers,
      bearerTokenEnvVar: options.bearerTokenEnvVar,
      dryRun: options.dryRun,
      homeDir: options.homeDir,
      configDir: options.configDir,
      cwd: options.cwd,
      workspace: options.workspace,
      workspaceRoot: options.workspaceRoot,
      configPath: options.clients.length === 1 ? options.configPath : undefined,
      redactValues: secretsToRedact,
    });
    results.push(res);
  }

  return {
    dryRun: options.dryRun === true,
    endpointUrl: finalEndpointUrl,
    handshake,
    results,
  };
}

export interface InspectStatusOptions extends ClientPathOptions {
  clients?: readonly ConnectClientId[];
  serverName?: string;
}

export interface ClientStatusReport {
  client: ConnectClientId;
  configPath: string;
  detected: boolean;
  configExists: boolean;
  configured: boolean;
  endpointUrl: string | null;
  fileModeOctal: string | null;
  symlinkWarning: boolean;
  parseError: string | null;
}

function extractCodexConfiguredUrl(toml: string, serverName: string): string | null {
  const lines = toml.replace(/\r\n/g, "\n").split("\n");
  let insideTarget = false;

  for (const line of lines) {
    const header = parseTomlHeaderName(line);
    if (header !== null) {
      insideTarget =
        isTargetCodexMcpTable(header, serverName) && !header.includes(`${serverName}.`);
      continue;
    }
    if (insideTarget) {
      const match = /^\s*url\s*=\s*"([^"]*)"/.exec(line) ?? /^\s*url\s*=\s*'([^']*)'/.exec(line);
      if (match) {
        return match[1]!;
      }
    }
  }
  return null;
}

export async function inspectClientsStatus(
  options: InspectStatusOptions = {},
): Promise<ClientStatusReport[]> {
  const targets = options.clients ?? CONNECT_CLIENTS;
  const serverName = assertValidServerName(options.serverName ?? DEFAULT_SERVER_NAME);
  const reports: ClientStatusReport[] = [];

  for (const client of targets) {
    const { configPath, baseDir } = resolveClientConfigPath(client, options);
    let symlinkWarning = false;
    try {
      await assertNoSymlinkChain(configPath);
    } catch (err) {
      if (err instanceof ConnectSecurityError) {
        symlinkWarning = true;
      }
    }

    let configExists = false;
    let detected = false;
    let fileModeOctal: string | null = null;
    let configured = false;
    let endpointUrl: string | null = null;
    let parseError: string | null = null;

    try {
      const fileStat = await lstat(configPath);
      if (fileStat.isFile() && !fileStat.isSymbolicLink()) {
        configExists = true;
        detected = true;
        fileModeOctal = `0${(fileStat.mode & 0o777).toString(8).padStart(3, "0")}`;
      }
    } catch {
      // File doesn't exist; check if parent directory exists (for non-root dotfiles).
      const parent = dirname(configPath);
      if (parent !== baseDir) {
        try {
          const parentStat = await lstat(parent);
          if (parentStat.isDirectory() && !parentStat.isSymbolicLink()) {
            detected = true;
          }
        } catch {
          detected = false;
        }
      }
    }

    if (configExists && !symlinkWarning) {
      try {
        const raw = await readFile(configPath, "utf8");
        if (client === "codex") {
          endpointUrl = extractCodexConfiguredUrl(raw, serverName);
          configured = endpointUrl !== null;
        } else {
          const parsed = parseExistingJsonConfig(raw, configPath);
          const containerKey = client === "vscode" ? "servers" : "mcpServers";
          const container = parsed[containerKey];
          if (isPlainObject(container) && isPlainObject(container[serverName])) {
            configured = true;
            const entry = container[serverName] as Record<string, unknown>;
            const rawEndpoint =
              typeof entry.url === "string"
                ? entry.url
                : typeof entry.serverUrl === "string"
                  ? entry.serverUrl
                  : typeof entry.httpUrl === "string"
                    ? entry.httpUrl
                    : null;
            endpointUrl = rawEndpoint ? redactConnectSecrets(rawEndpoint) : null;
          }
        }
      } catch (err) {
        parseError = err instanceof Error ? err.message : String(err);
      }
    }

    reports.push({
      client,
      configPath,
      detected,
      configExists,
      configured,
      endpointUrl,
      fileModeOctal,
      symlinkWarning,
      parseError,
    });
  }

  return reports;
}
