import { randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import {
  assertNoSymlinkChain,
  assertValidRoomId,
  ConnectSecurityError,
  ConnectValidationError,
  type ConnectClientId,
  type ResolvedClientPath,
} from "./index.ts";

export const KUMIRO_WORKSPACE_CONFIG_FILENAME = ".kumiro.json";

const ORG_ID_RE = /^org_[A-Za-z0-9_-]{3,64}$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const EVAL_SUITE_ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const UNSAFE_URL_CHARS_RE = /["'\\`\r\n]/;
const MAX_LEASE_PATHS = 50;

const FORBIDDEN_SECRET_KEYS = new Set([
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

const ALLOWED_WORKSPACE_CONFIG_KEYS = new Set([
  "org_id",
  "room_id",
  "api_url",
  "repo_slug",
  "default_lease_paths",
  "eval_suite_id",
]);

export interface WorkspaceKumiroConfig {
  org_id?: string;
  room_id?: string;
  api_url?: string;
  repo_slug?: string;
  default_lease_paths?: string[];
  eval_suite_id?: string;
}

export interface DiscoveredWorkspaceKumiroConfig {
  configPath: string;
  workspaceRoot: string;
  boundaryRoot: string;
  config: WorkspaceKumiroConfig;
}

export interface DiscoverWorkspaceConfigOptions {
  stopAtDir?: string;
}

export interface WriteWorkspaceConfigOptions {
  dryRun?: boolean;
}

export interface WriteWorkspaceConfigResult {
  configPath: string;
  workspaceRoot: string;
  config: WorkspaceKumiroConfig;
  content: string;
  existed: boolean;
  changed: boolean;
  wrote: boolean;
  dryRun: boolean;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isLocalhostHost(hostname: string): boolean {
  const lowered = hostname.toLowerCase();
  return (
    lowered === "127.0.0.1" || lowered === "localhost" || lowered === "[::1]" || lowered === "::1"
  );
}

function isPathInsideRoot(candidateRealPath: string, rootRealPath: string): boolean {
  const rel = relative(rootRealPath, candidateRealPath);
  return rel === "" || (!rel.startsWith("..") && rel !== ".." && !isAbsolute(rel));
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

/**
 * Validates and normalizes a `.kumiro.json` workspace configuration object.
 * Rejects secret-bearing fields so committed workspace configs never carry credentials.
 */
export function parseWorkspaceKumiroConfig(
  raw: unknown,
  sourceLabel = KUMIRO_WORKSPACE_CONFIG_FILENAME,
): WorkspaceKumiroConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConnectValidationError(`${sourceLabel} must contain a JSON object at the root.`);
  }

  const rec = raw as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    const lowerKey = key.toLowerCase();
    if (
      FORBIDDEN_SECRET_KEYS.has(lowerKey) ||
      lowerKey.includes("token") ||
      lowerKey.includes("secret")
    ) {
      throw new ConnectSecurityError(
        `Refusing secret-bearing key "${key}" in ${sourceLabel}: credentials must never be stored in .kumiro.json.`,
      );
    }
    if (!ALLOWED_WORKSPACE_CONFIG_KEYS.has(key)) {
      throw new ConnectValidationError(`Unknown key "${key}" in ${sourceLabel}.`);
    }
  }

  const out: WorkspaceKumiroConfig = {};

  if (rec.org_id !== undefined) {
    if (typeof rec.org_id !== "string" || !ORG_ID_RE.test(rec.org_id.trim())) {
      throw new ConnectValidationError(
        `Invalid org_id in ${sourceLabel}: expected org_<identifier>.`,
      );
    }
    out.org_id = rec.org_id.trim();
  }

  if (rec.room_id !== undefined) {
    if (typeof rec.room_id !== "string") {
      throw new ConnectValidationError(`Invalid room_id in ${sourceLabel}: must be a string.`);
    }
    out.room_id = assertValidRoomId(rec.room_id);
  }

  if (rec.api_url !== undefined) {
    if (typeof rec.api_url !== "string" || rec.api_url.trim().length === 0) {
      throw new ConnectValidationError(
        `Invalid api_url in ${sourceLabel}: must be a non-empty URL.`,
      );
    }
    const candidate = rec.api_url.trim();
    if (
      hasControlChars(rec.api_url) ||
      hasControlChars(candidate) ||
      /\s/.test(candidate) ||
      UNSAFE_URL_CHARS_RE.test(candidate)
    ) {
      throw new ConnectValidationError(`Invalid api_url in ${sourceLabel}: unsafe characters.`);
    }
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      throw new ConnectValidationError(`Malformed api_url in ${sourceLabel}: ${candidate}`);
    }
    if (parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") {
      throw new ConnectValidationError(
        `Invalid api_url in ${sourceLabel}: userinfo credentials and fragments are forbidden.`,
      );
    }
    if (parsed.protocol === "https:") {
      // Allowed for all hosts.
    } else if (parsed.protocol === "http:" && isLocalhostHost(parsed.hostname)) {
      // Allowed in workspace config for local development; connect still checks --allow-localhost.
    } else {
      throw new ConnectValidationError(
        `Invalid api_url in ${sourceLabel}: expected https:// (or http://localhost / http://127.0.0.1).`,
      );
    }
    out.api_url = parsed.toString().replace(/\/+$/, "");
  }

  if (rec.repo_slug !== undefined) {
    if (typeof rec.repo_slug !== "string" || !REPO_SLUG_RE.test(rec.repo_slug.trim())) {
      throw new ConnectValidationError(
        `Invalid repo_slug in ${sourceLabel}: expected owner/repo format.`,
      );
    }
    out.repo_slug = rec.repo_slug.trim();
  }

  if (rec.default_lease_paths !== undefined) {
    if (
      !Array.isArray(rec.default_lease_paths) ||
      rec.default_lease_paths.length > MAX_LEASE_PATHS
    ) {
      throw new ConnectValidationError(
        `Invalid default_lease_paths in ${sourceLabel}: expected an array of up to ${MAX_LEASE_PATHS} relative paths.`,
      );
    }
    const cleanedPaths: string[] = [];
    for (const item of rec.default_lease_paths) {
      if (typeof item !== "string") {
        throw new ConnectValidationError(
          `Invalid default_lease_paths entry in ${sourceLabel}: expected string.`,
        );
      }
      const trimmed = item.trim();
      if (hasControlChars(item) || !isSafeRepoRelativeGlob(trimmed)) {
        throw new ConnectValidationError(
          `Invalid relative lease path "${trimmed}" in ${sourceLabel}.`,
        );
      }
      if (!cleanedPaths.includes(trimmed)) {
        cleanedPaths.push(trimmed);
      }
    }
    out.default_lease_paths = cleanedPaths;
  }

  if (rec.eval_suite_id !== undefined) {
    if (typeof rec.eval_suite_id !== "string" || !EVAL_SUITE_ID_RE.test(rec.eval_suite_id.trim())) {
      throw new ConnectValidationError(
        `Invalid eval_suite_id in ${sourceLabel}: expected 1..80 safe identifier chars.`,
      );
    }
    out.eval_suite_id = rec.eval_suite_id.trim();
  }

  return out;
}

/**
 * Converts a workspace `api_url` (e.g. `https://api.kumiro.dev`) into the MCP endpoint URL
 * (`https://api.kumiro.dev/mcp`), preserving an existing `/mcp` path if already present.
 */
export function deriveMcpUrlFromApiUrl(apiUrl: string): string {
  const parsed = new URL(apiUrl.trim());
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  if (normalizedPath === "/mcp" || normalizedPath.endsWith("/mcp")) {
    parsed.pathname = normalizedPath;
  } else {
    parsed.pathname = `${normalizedPath}/mcp`;
  }
  return parsed.toString();
}

/**
 * Resolves the workspace-local MCP configuration path for a coding agent / IDE.
 */
export function resolveWorkspaceClientConfigPath(
  client: ConnectClientId,
  workspaceRoot: string,
): ResolvedClientPath {
  const wsBase = resolve(workspaceRoot);
  switch (client) {
    case "claude":
      return { configPath: join(wsBase, ".mcp.json"), baseDir: wsBase };
    case "cursor":
      return { configPath: join(wsBase, ".cursor", "mcp.json"), baseDir: wsBase };
    case "vscode":
      return { configPath: join(wsBase, ".vscode", "mcp.json"), baseDir: wsBase };
    case "gemini":
      return { configPath: join(wsBase, ".gemini", "settings.json"), baseDir: wsBase };
    case "codex":
      return { configPath: join(wsBase, ".codex", "config.toml"), baseDir: wsBase };
    case "windsurf":
      return { configPath: join(wsBase, ".windsurf", "mcp_config.json"), baseDir: wsBase };
  }
}

async function hasGitMarker(dir: string): Promise<boolean> {
  try {
    const stat = await lstat(join(dir, ".git"));
    if (stat.isSymbolicLink()) {
      throw new ConnectSecurityError(`Refusing symlinked .git boundary at ${join(dir, ".git")}`);
    }
    return stat.isDirectory() || stat.isFile();
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) {
      return false;
    }
    throw err;
  }
}

/**
 * Walks upward from `startDir` looking for `.kumiro.json`, bounded strictly by the
 * nearest `.git` root (or `options.stopAtDir`, or `startDir` itself when not inside a git repo),
 * and rejecting any symlink that escapes the workspace root.
 */
export async function discoverWorkspaceKumiroConfig(
  startDir: string = process.cwd(),
  options: DiscoverWorkspaceConfigOptions = {},
): Promise<DiscoveredWorkspaceKumiroConfig | null> {
  const startAbs = resolve(startDir);
  let startReal: string;
  try {
    const startStat = await lstat(startAbs);
    if (startStat.isSymbolicLink()) {
      startReal = await realpath(startAbs);
    } else if (!startStat.isDirectory()) {
      return null;
    } else {
      startReal = await realpath(startAbs);
    }
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) {
      return null;
    }
    throw err;
  }

  let explicitStopReal: string | null = null;
  if (options.stopAtDir) {
    try {
      explicitStopReal = await realpath(resolve(options.stopAtDir));
    } catch {
      explicitStopReal = resolve(options.stopAtDir);
    }
  }
  const gitSearchCeiling = explicitStopReal ?? parse(startReal).root;

  // First pass: detect nearest git root upward (bounded by explicitStopReal / filesystem root)
  let gitRootReal: string | null = null;
  let probe = startReal;
  while (true) {
    if (await hasGitMarker(probe)) {
      gitRootReal = probe;
      break;
    }
    if (probe === gitSearchCeiling || !isPathInsideRoot(dirname(probe), gitSearchCeiling)) {
      break;
    }
    const parent = dirname(probe);
    if (parent === probe) {
      break;
    }
    probe = parent;
  }

  // When no .git root is found and no explicit stopAtDir was provided, stop strictly at startReal.
  const boundaryRoot = gitRootReal ?? explicitStopReal ?? startReal;

  // Second pass: walk upward from startReal up to boundaryRoot looking for .kumiro.json
  let current = startReal;
  while (true) {
    if (!isPathInsideRoot(current, boundaryRoot)) {
      break;
    }

    const candidatePath = join(current, KUMIRO_WORKSPACE_CONFIG_FILENAME);
    let candidateStat;
    try {
      candidateStat = await lstat(candidatePath);
    } catch (err) {
      if (!isErrnoCode(err, "ENOENT")) {
        throw err;
      }
      candidateStat = null;
    }

    if (candidateStat !== null) {
      const symlinkAnchor = gitRootReal ?? current;
      let readablePath = candidatePath;
      if (candidateStat.isSymbolicLink()) {
        let resolvedTarget: string;
        try {
          resolvedTarget = await realpath(candidatePath);
        } catch {
          throw new ConnectSecurityError(
            `Refusing dangling symlinked ${KUMIRO_WORKSPACE_CONFIG_FILENAME} at ${candidatePath}.`,
          );
        }
        if (!isPathInsideRoot(resolvedTarget, symlinkAnchor)) {
          throw new ConnectSecurityError(
            `Refusing ${KUMIRO_WORKSPACE_CONFIG_FILENAME} symlink escaping workspace root ${symlinkAnchor}: ${candidatePath} -> ${resolvedTarget}`,
          );
        }
        const targetStat = await lstat(resolvedTarget);
        if (!targetStat.isFile()) {
          throw new ConnectSecurityError(
            `Refusing non-regular target for ${KUMIRO_WORKSPACE_CONFIG_FILENAME}: ${resolvedTarget}`,
          );
        }
        readablePath = resolvedTarget;
      } else if (!candidateStat.isFile()) {
        throw new ConnectSecurityError(
          `Refusing non-regular ${KUMIRO_WORKSPACE_CONFIG_FILENAME} at ${candidatePath}.`,
        );
      }

      const rawText = await readFile(readablePath, "utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new ConnectValidationError(`Malformed JSON in ${candidatePath}.`);
      }

      const config = parseWorkspaceKumiroConfig(parsed, candidatePath);
      return {
        configPath: candidatePath,
        workspaceRoot: current,
        boundaryRoot,
        config,
      };
    }

    if (current === boundaryRoot) {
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

/**
 * Writes a validated `.kumiro.json` file atomically into `targetDir` with zero secret storage.
 */
export async function writeWorkspaceKumiroConfig(
  targetDir: string,
  config: WorkspaceKumiroConfig,
  options: WriteWorkspaceConfigOptions = {},
): Promise<WriteWorkspaceConfigResult> {
  const workspaceRoot = resolve(targetDir);
  const cleanConfig = parseWorkspaceKumiroConfig(config, KUMIRO_WORKSPACE_CONFIG_FILENAME);
  const configPath = join(workspaceRoot, KUMIRO_WORKSPACE_CONFIG_FILENAME);

  await assertNoSymlinkChain(configPath);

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

  const content = `${JSON.stringify(cleanConfig, null, 2)}\n`;
  const changed = content !== existingContent;
  const dryRun = options.dryRun === true;

  if (dryRun) {
    return {
      configPath,
      workspaceRoot,
      config: cleanConfig,
      content,
      existed,
      changed,
      wrote: false,
      dryRun: true,
    };
  }

  await mkdir(workspaceRoot, { recursive: true });
  await assertNoSymlinkChain(configPath);

  const nonce = randomBytes(6).toString("hex");
  const tmpPath = join(
    workspaceRoot,
    `.${basename(configPath)}.kumiro-${process.pid}-${nonce}.tmp`,
  );
  await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o644, flag: "wx" });
  try {
    await chmod(tmpPath, 0o644);
    await rename(tmpPath, configPath);
    await chmod(configPath, 0o644);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }

  return {
    configPath,
    workspaceRoot,
    config: cleanConfig,
    content,
    existed,
    changed,
    wrote: true,
    dryRun: false,
  };
}

/**
 * Checks whether a relative path inside a git workspace is covered by a `.gitignore` pattern
 * (generalized beyond `.vscode/mcp.json` to protect workspace-local `.mcp.json`, `.cursor/mcp.json`,
 * `.gemini/settings.json`, and `.codex/config.toml`).
 */
export function gitignoreCoversWorkspaceFile(
  rawGitignore: string,
  workspaceRelativePath: string,
  initialCovered = false,
): boolean {
  const normalizedTarget = workspaceRelativePath
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (!normalizedTarget) {
    return initialCovered;
  }
  const targetParts = normalizedTarget.split("/");
  const targetDir = targetParts.length > 1 ? targetParts.slice(0, -1).join("/") : "";
  const targetDirParts = targetParts.slice(0, -1);
  const targetBase = basename(normalizedTarget);
  const ext = targetBase.includes(".") ? targetBase.slice(targetBase.lastIndexOf(".")) : "";

  const ancestorDirs: string[] = [];
  for (let i = 1; i < targetParts.length; i += 1) {
    ancestorDirs.push(targetParts.slice(0, i).join("/"));
  }

  const matches = (rawPattern: string): boolean => {
    const trimmed = rawPattern.replace(/\\/g, "/").trim();
    if (!trimmed) return false;
    const anchored = trimmed.startsWith("/");
    const dirOnly = trimmed.endsWith("/");
    const norm = trimmed.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!norm) return false;
    if (norm === "*" || norm === "**") return !dirOnly || ancestorDirs.length > 0;

    const hasInternalSlash = norm.includes("/");

    if (!dirOnly) {
      if (norm === normalizedTarget) return true;
      if (!anchored && norm.startsWith("**/")) {
        const suffix = norm.slice(3);
        if (suffix === normalizedTarget || normalizedTarget.endsWith(`/${suffix}`)) {
          return true;
        }
      }
      if (!anchored && !hasInternalSlash) {
        if (norm === targetBase) return true;
        if (ext && norm === `*${ext}`) return true;
      }
      if (!anchored && norm === `**/${targetBase}`) return true;
      if (!anchored && ext && norm === `**/*${ext}`) return true;
      if (anchored && !hasInternalSlash && !targetDir) {
        if (norm === targetBase) return true;
        if (ext && norm === `*${ext}`) return true;
      }
    }

    for (const ancestor of ancestorDirs) {
      if (norm === ancestor || (!anchored && norm === `**/${ancestor}`)) {
        return true;
      }
      if (norm === `${ancestor}/**` || (!anchored && norm === `**/${ancestor}/**`)) {
        return true;
      }
      if (ancestor === targetDir) {
        if (norm === `${ancestor}/*` || (!anchored && norm === `**/${ancestor}/*`)) {
          return true;
        }
        if (
          !dirOnly &&
          ext &&
          (norm === `${ancestor}/*${ext}` || (!anchored && norm === `**/${ancestor}/*${ext}`))
        ) {
          return true;
        }
      }
    }

    if (!anchored) {
      for (let i = 0; i < targetDirParts.length; i += 1) {
        const dirSeg = targetDirParts[i]!;
        const tailDir = targetDirParts.slice(i).join("/");
        if (!hasInternalSlash && norm === dirSeg) {
          return true;
        }
        if (norm === `**/${dirSeg}` || norm === `**/${dirSeg}/**`) {
          return true;
        }
        if (norm === `**/${tailDir}` || norm === `**/${tailDir}/**`) {
          return true;
        }
        if (norm === `**/${tailDir}/*` && !dirOnly) {
          return true;
        }
        if (ext && !dirOnly && norm === `**/${tailDir}/*${ext}`) {
          return true;
        }
      }
    }

    return false;
  };

  let covered = initialCovered;
  for (const rawLine of rawGitignore.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("!")) {
      if (matches(trimmed.slice(1))) {
        covered = false;
      }
      continue;
    }
    if (matches(trimmed)) {
      covered = true;
    }
  }
  return covered;
}

export function isWorkspaceRelativePath(
  candidatePath: string,
  workspaceRoot: string,
): string | null {
  const rel = relative(resolve(workspaceRoot), resolve(candidatePath));
  if (!rel || rel.startsWith("..") || rel === ".." || isAbsolute(rel)) {
    return null;
  }
  return rel.split(sep).join("/");
}
