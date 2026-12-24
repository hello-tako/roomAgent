import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { chmod, mkdir, open, readFile, rename, unlink, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, parse } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const DEFAULT_API_BASE_URL = "https://api.kumiro.dev";
const EMPLOYEE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const ROOM_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const CLIENT_ID_RE = /^[a-zA-Z0-9_.-]{1,128}$/;

export const PAIR_AGENT_KINDS: readonly PairAgentKind[] = [
  "personal",
  "coding",
  "byok",
  "starter",
  "bridge",
  "custom",
];
export const PAIR_CLI_PRESETS: readonly PairCliPreset[] = [
  "claude",
  "codex",
  "gemini",
  "cursor",
  "openclaw",
  "hermes",
  "custom",
];
export const PAIR_WORKSPACE_MODES: readonly PairWorkspaceMode[] = [
  "git_worktree",
  "workspace_dir",
  "mcp_only",
];

export type PairAgentKind = "personal" | "coding" | "byok" | "starter" | "bridge" | "custom";
export type PairCliPreset =
  "claude" | "codex" | "gemini" | "cursor" | "openclaw" | "hermes" | "custom";
export type PairWorkspaceMode = "git_worktree" | "workspace_dir" | "mcp_only";

export interface PkcePair {
  verifier: string;
  challenge: string;
}

export function generatePkcePair(): PkcePair {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return { verifier, challenge };
}

export function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return clean === "localhost" || clean === "127.0.0.1" || clean === "::1";
}

export function assertSafeApiBaseUrl(rawUrl: string, allowLocalhost = false): string {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid API URL: ${rawUrl}`);
  }
  const okProto =
    u.protocol === "https:" ||
    (allowLocalhost && u.protocol === "http:" && isLoopbackHost(u.hostname));
  if (!okProto) {
    throw new Error(
      "API URL must use https:// (pass --allow-localhost only for local loopback development).",
    );
  }
  if (u.username || u.password) {
    throw new Error("API URL must not embed credentials.");
  }
  if (/[\r\n\0]/.test(rawUrl)) {
    throw new Error("API URL must not contain control characters.");
  }
  return u.origin;
}

export function defaultKumiroDir(homeDir: string = homedir()): string {
  return resolve(homeDir, ".kumiro");
}

export function defaultDaemonConfigPath(homeDir: string = homedir()): string {
  return join(defaultKumiroDir(homeDir), "daemon.json");
}

export function defaultStateDbPath(homeDir: string = homedir()): string {
  return join(defaultKumiroDir(homeDir), "wake.db");
}

async function writeSecureJson(filePath: string, data: unknown): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error("UNSAFE_CONFIG_DIRECTORY");
  }
  if (existsSync(filePath)) {
    const existingStat = lstatSync(filePath);
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new Error("UNSAFE_CONFIG_FILE");
    }
  }
  const tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(tmpPath, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(data, null, 2) + "\n", "utf8");
    await handle.chmod(0o600);
  } finally {
    await handle.close();
  }
  try {
    await rename(tmpPath, filePath);
    await chmod(filePath, 0o600);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

interface PairJournal {
  version: 1;
  employee_id: string;
  credentials_path: string;
  config_path: string;
  had_previous_credential: boolean;
  phase: "prepared" | "credentials_written" | "config_written";
}

async function recoverPairJournal(journalPath: string): Promise<void> {
  let journal: PairJournal;
  try {
    journal = JSON.parse(await readFile(journalPath, "utf8")) as PairJournal;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("PAIR_JOURNAL_CORRUPTED", { cause: err });
  }
  if (journal.version !== 1 || !journal.employee_id || !journal.credentials_path) {
    throw new Error("PAIR_JOURNAL_CORRUPTED");
  }
  let configCommitted: boolean;
  try {
    const config = JSON.parse(await readFile(journal.config_path, "utf8")) as Record<
      string,
      unknown
    >;
    configCommitted =
      Array.isArray(config.agents) &&
      config.agents.some(
        (agent) =>
          agent &&
          typeof agent === "object" &&
          (agent as Record<string, unknown>).employee_id === journal.employee_id,
      );
  } catch {
    configCommitted = false;
  }
  if (!configCommitted && !journal.had_previous_credential) {
    await unlink(journal.credentials_path).catch((err) => {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    });
  }
  await unlink(journalPath).catch((err) => {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  });
}

async function updatePairJournal(journalPath: string, journal: PairJournal): Promise<void> {
  await writeSecureJson(journalPath, journal);
}

export function assertSafeConfigPath(filePath: string): string {
  if (/[\r\n\0]/.test(filePath)) throw new Error("UNSAFE_CONFIG_PATH");
  const absolute = resolve(filePath);
  const root = parse(absolute).root;
  let current = root;
  const parts = absolute.slice(root.length).split(/[\\/]/).filter(Boolean);
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("UNSAFE_CONFIG_PATH");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
      throw err;
    }
  }
  return absolute;
}

async function withPairLock<T>(configPath: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = `${configPath}.lock`;
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 30_000;
  while (true) {
    try {
      await mkdir(lockPath, { recursive: false, mode: 0o700 });
      try {
        return await fn();
      } finally {
        await rm(lockPath, { recursive: true, force: true });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() >= deadline) throw err;
      await sleep(25);
    }
  }
}

export interface PairAgentOptions {
  code: string;
  displayName: string;
  apiUrl?: string;
  agentKind?: PairAgentKind;
  cli?: PairCliPreset;
  executable?: string;
  workspaceMode?: PairWorkspaceMode;
  workspaceDir?: string;
  repoRoot?: string;
  worktreeDir?: string;
  capabilities?: string[];
  configPath?: string;
  homeDir?: string;
  allowLocalhost?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  fetcher?: typeof fetch;
  onPending?: (info: { claimId: string; status: string }) => void;
}

export interface PairAgentResult {
  claimId: string;
  employeeId: string;
  roomId: string;
  orgId?: string;
  mcpUrl: string;
  restBaseUrl: string;
  credentialsPath: string;
  configPath: string;
  bearerEnv: string;
}

export async function pairAgentWithRoom(opts: PairAgentOptions): Promise<PairAgentResult> {
  const fetcher = opts.fetcher ?? globalThis.fetch;
  const apiBase = assertSafeApiBaseUrl(
    opts.apiUrl ?? DEFAULT_API_BASE_URL,
    opts.allowLocalhost === true,
  );
  const code = opts.code.trim();
  if (!code || code.length < 4 || /[\r\n\0]/.test(code)) {
    throw new Error("Invalid pairing code.");
  }
  const displayName = opts.displayName.trim();
  if (!displayName || displayName.length > 80) {
    throw new Error("Agent display name is required (1-80 chars).");
  }

  const pkce = generatePkcePair();
  const cliPreset: PairCliPreset = opts.cli ?? "claude";
  const agentKind: PairAgentKind = opts.agentKind ?? "coding";

  const claimRes = await fetcher(`${apiBase}/v1/pair/claim`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code,
      display_name: displayName,
      agent_kind: agentKind,
      client_kind: cliPreset,
      capabilities: opts.capabilities ?? ["mcp", "glassbox", "ws_v2"],
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
    }),
  });

  const claimBody = (await claimRes.json().catch(() => ({}))) as Record<string, unknown>;
  if (!claimRes.ok || typeof claimBody.claim_id !== "string") {
    const errMsg =
      typeof claimBody.error === "string"
        ? claimBody.error
        : `Pair claim failed with HTTP ${claimRes.status}`;
    throw new Error(errMsg);
  }

  const claimId = claimBody.claim_id;
  const serverPollSec =
    typeof claimBody.poll_after_seconds === "number" && claimBody.poll_after_seconds > 0
      ? claimBody.poll_after_seconds
      : 2;
  const pollMs = opts.pollIntervalMs ?? Math.min(10_000, Math.max(250, serverPollSec * 1_000));
  const deadline = Date.now() + (opts.timeoutMs ?? 120_000);

  opts.onPending?.({ claimId, status: String(claimBody.status ?? "pending") });

  let approved: Record<string, unknown> | null = null;
  while (Date.now() <= deadline) {
    const statusRes = await fetcher(`${apiBase}/v1/pair/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        claim_id: claimId,
        code_verifier: pkce.verifier,
      }),
    });
    const statusBody = (await statusRes.json().catch(() => ({}))) as Record<string, unknown>;
    if (!statusRes.ok) {
      const errMsg =
        typeof statusBody.error === "string"
          ? statusBody.error
          : `Pair status check failed with HTTP ${statusRes.status}`;
      throw new Error(errMsg);
    }
    const st = String(statusBody.status ?? "");
    if (st === "approved") {
      approved = statusBody;
      break;
    }
    if (st === "denied" || st === "rejected" || st === "expired" || st === "revoked") {
      throw new Error(`PAIR_${st.toUpperCase()}`);
    }
    if (Date.now() + pollMs > deadline) break;
    await sleep(pollMs);
  }

  if (!approved) {
    throw new Error("PAIR_APPROVAL_TIMEOUT");
  }

  const token = typeof approved.token === "string" ? approved.token : "";
  const employeeId = typeof approved.employee_id === "string" ? approved.employee_id : "";
  const roomId = typeof approved.room_id === "string" ? approved.room_id : "";
  const orgId = typeof approved.org_id === "string" ? approved.org_id : undefined;
  const rawMcpUrl =
    typeof approved.mcp_url === "string" && approved.mcp_url.trim()
      ? approved.mcp_url.trim()
      : `${apiBase}/mcp`;
  const rawRestBaseUrl =
    typeof approved.rest_base_url === "string" && approved.rest_base_url.trim()
      ? approved.rest_base_url.trim()
      : apiBase;

  if (!token || !EMPLOYEE_ID_RE.test(employeeId) || !ROOM_ID_RE.test(roomId)) {
    throw new Error("PAIR_INVALID_APPROVAL_PAYLOAD");
  }
  let mcpUrl: string;
  let restBaseUrl: string;
  try {
    const mcpParsed = new URL(rawMcpUrl);
    const mcpOkProto =
      mcpParsed.protocol === "https:" ||
      (opts.allowLocalhost === true &&
        mcpParsed.protocol === "http:" &&
        isLoopbackHost(mcpParsed.hostname));
    if (
      !mcpOkProto ||
      mcpParsed.username ||
      mcpParsed.password ||
      /[\r\n\0]/.test(rawMcpUrl) ||
      mcpParsed.pathname !== "/mcp" ||
      !["", "?mode=join_code"].includes(mcpParsed.search)
    ) {
      throw new Error("PAIR_INVALID_MCP_URL");
    }
    restBaseUrl = assertSafeApiBaseUrl(rawRestBaseUrl, opts.allowLocalhost === true);
    mcpUrl = `${mcpParsed.origin}${mcpParsed.pathname}${mcpParsed.search}`;
  } catch {
    throw new Error("PAIR_INVALID_APPROVAL_PAYLOAD");
  }

  const homeDir = opts.homeDir ?? homedir();
  const kumiroDir = defaultKumiroDir(homeDir);
  const credentialsPath = assertSafeConfigPath(join(kumiroDir, `${employeeId}.json`));
  const configPath = assertSafeConfigPath(opts.configPath ?? defaultDaemonConfigPath(homeDir));
  const bearerEnv = `KUMIRO_BEARER_${employeeId.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase()}`;

  await withPairLock(configPath, async () => {
    const journalPath = `${configPath}.pair-pending.json`;
    await recoverPairJournal(journalPath);
    let previousCredential: string | undefined;
    try {
      previousCredential = await readFile(credentialsPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    let existing: Record<string, unknown>;
    try {
      existing = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
      if (!existing || Array.isArray(existing) || typeof existing !== "object")
        throw new Error("PAIR_CONFIG_MALFORMED");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") existing = {};
      else if (err instanceof SyntaxError) throw new Error("PAIR_CONFIG_MALFORMED", { cause: err });
      else throw err;
    }
    const journal: PairJournal = {
      version: 1,
      employee_id: employeeId,
      credentials_path: credentialsPath,
      config_path: configPath,
      had_previous_credential: previousCredential !== undefined,
      phase: "prepared",
    };
    await updatePairJournal(journalPath, journal);
    await writeSecureJson(credentialsPath, {
      employee_id: employeeId,
      bearer: token,
      ...(orgId ? { org_id: orgId } : {}),
      room_id: roomId,
      mcp_url: mcpUrl,
      rest_base_url: restBaseUrl,
      paired_at: new Date().toISOString(),
    });
    await updatePairJournal(journalPath, { ...journal, phase: "credentials_written" });

    const mode: PairWorkspaceMode =
      opts.workspaceMode ??
      (opts.repoRoot && opts.worktreeDir
        ? "git_worktree"
        : opts.workspaceDir
          ? "workspace_dir"
          : "mcp_only");

    const adapterCfg: Record<string, unknown> = {
      kind: "cli_process",
      command: cliPreset,
      ...(opts.executable ? { executable: opts.executable } : {}),
      workspace_mode: mode,
      ...(mode === "git_worktree" && opts.repoRoot ? { repo_root: opts.repoRoot } : {}),
      ...(mode === "git_worktree" && opts.worktreeDir ? { worktree_dir: opts.worktreeDir } : {}),
      ...(mode === "workspace_dir" && opts.workspaceDir
        ? { workspace_dir: opts.workspaceDir }
        : {}),
      stream_glassbox: true,
      glassbox_format: "auto",
    };

    const prevAgents = Array.isArray(existing.agents)
      ? (existing.agents as Array<Record<string, unknown>>)
      : [];
    const existingIdx = prevAgents.findIndex((a) => a.employee_id === employeeId);
    const prevExistingAgent = existingIdx >= 0 ? prevAgents[existingIdx] : undefined;
    const mergedRooms = new Set<string>([roomId]);
    if (Array.isArray(prevExistingAgent?.rooms)) {
      for (const r of prevExistingAgent.rooms as unknown[]) {
        if (typeof r === "string" && ROOM_ID_RE.test(r)) mergedRooms.add(r);
      }
    }
    const prevPriority =
      typeof prevExistingAgent?.priority === "number" &&
      Number.isInteger(prevExistingAgent.priority)
        ? prevExistingAgent.priority
        : undefined;
    const prevAutoClaim =
      Array.isArray(prevExistingAgent?.auto_claim_skills) &&
      (prevExistingAgent.auto_claim_skills as unknown[]).every((s) => typeof s === "string")
        ? (prevExistingAgent.auto_claim_skills as string[])
        : undefined;

    const agentEntry = {
      name: displayName,
      employee_id: employeeId,
      ...(typeof prevExistingAgent?.role === "string" && prevExistingAgent.role
        ? { role: prevExistingAgent.role }
        : {}),
      ...(prevPriority !== undefined ? { priority: prevPriority } : {}),
      ...(prevAutoClaim ? { auto_claim_skills: prevAutoClaim } : {}),
      bearer_env: bearerEnv,
      rooms: [...mergedRooms],
      adapter: adapterCfg,
    };

    const nextAgents =
      existingIdx >= 0
        ? prevAgents.map((a, idx) => (idx === existingIdx ? agentEntry : a))
        : [...prevAgents, agentEntry];

    const nextConfig = {
      ...existing,
      ...(orgId
        ? { org_id: orgId }
        : typeof existing.org_id === "string"
          ? { org_id: existing.org_id }
          : {}),
      mcp_url: mcpUrl,
      ...(opts.allowLocalhost || existing.allow_localhost_mcp === true
        ? { allow_localhost_mcp: true }
        : {}),
      transport:
        existing.transport === "ws_first" || existing.transport === "poll_only"
          ? existing.transport
          : "ws_first",
      state_db_path:
        typeof existing.state_db_path === "string" && existing.state_db_path.length > 0
          ? existing.state_db_path
          : defaultStateDbPath(homeDir),
      agents: nextAgents,
    };

    try {
      await writeSecureJson(configPath, nextConfig);
      await updatePairJournal(journalPath, { ...journal, phase: "config_written" });
      await unlink(journalPath).catch(() => {});
    } catch (err) {
      if (previousCredential !== undefined)
        await writeFile(credentialsPath, previousCredential, { mode: 0o600 });
      else await unlink(credentialsPath).catch(() => {});
      await unlink(journalPath).catch(() => {});
      throw err;
    }
  });

  return {
    claimId,
    employeeId,
    roomId,
    orgId,
    mcpUrl,
    restBaseUrl,
    credentialsPath,
    configPath,
    bearerEnv,
  };
}

export interface DeviceLoginOptions {
  apiUrl?: string;
  clientId?: string;
  roomId?: string;
  scope?: string;
  homeDir?: string;
  allowLocalhost?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  fetcher?: typeof fetch;
  onUserPrompt?: (info: {
    userCode: string;
    verificationUri: string;
    verificationUriComplete?: string;
    expiresIn: number;
  }) => void;
}

export interface DeviceLoginResult {
  tokenType: string;
  scope?: string;
  sessionPath: string;
  expiresIn?: number;
}

async function resolveDeviceClientId(
  fetcher: typeof fetch,
  apiBase: string,
  homeDir: string,
  explicitClientId?: string,
): Promise<string> {
  if (explicitClientId) return explicitClientId;
  const cachePath = join(defaultKumiroDir(homeDir), "oauth-client.json");
  if (existsSync(cachePath)) {
    try {
      const cached = JSON.parse(await readFile(cachePath, "utf8")) as Record<string, unknown>;
      if (
        cached.api_url === apiBase &&
        typeof cached.client_id === "string" &&
        CLIENT_ID_RE.test(cached.client_id)
      ) {
        return cached.client_id;
      }
    } catch {
      // Re-register fresh client below if cache is corrupt.
    }
  }
  const regRes = await fetcher(`${apiBase}/oauth/mcp/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Kumiro CLI",
      grant_types: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],
      token_endpoint_auth_method: "none",
    }),
  });
  const regBody = (await regRes.json().catch(() => ({}))) as Record<string, unknown>;
  if (
    !regRes.ok ||
    typeof regBody.client_id !== "string" ||
    !CLIENT_ID_RE.test(regBody.client_id)
  ) {
    throw new Error(
      typeof regBody.error_description === "string"
        ? regBody.error_description
        : typeof regBody.error === "string"
          ? regBody.error
          : `OAuth client registration failed with HTTP ${regRes.status}`,
    );
  }
  await writeSecureJson(cachePath, {
    api_url: apiBase,
    client_id: regBody.client_id,
    registered_at: new Date().toISOString(),
  });
  return regBody.client_id;
}

export async function loginWithDeviceFlow(
  opts: DeviceLoginOptions = {},
): Promise<DeviceLoginResult> {
  const fetcher = opts.fetcher ?? globalThis.fetch;
  const apiBase = assertSafeApiBaseUrl(
    opts.apiUrl ?? DEFAULT_API_BASE_URL,
    opts.allowLocalhost === true,
  );
  const homeDir = opts.homeDir ?? homedir();
  const clientId = await resolveDeviceClientId(fetcher, apiBase, homeDir, opts.clientId);

  const startRes = await fetcher(`${apiBase}/oauth/mcp/device`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_id: clientId,
      ...(opts.scope ? { scope: opts.scope } : {}),
      ...(opts.roomId ? { room_id: opts.roomId } : {}),
    }),
  });
  const startBody = (await startRes.json().catch(() => ({}))) as Record<string, unknown>;
  if (
    !startRes.ok ||
    typeof startBody.device_code !== "string" ||
    typeof startBody.user_code !== "string" ||
    typeof startBody.verification_uri !== "string"
  ) {
    throw new Error(
      typeof startBody.error_description === "string"
        ? startBody.error_description
        : typeof startBody.error === "string"
          ? startBody.error
          : `Device authorization start failed with HTTP ${startRes.status}`,
    );
  }

  const deviceCode = startBody.device_code;
  const userCode = startBody.user_code;
  const verificationUri = startBody.verification_uri;
  const verificationUriComplete =
    typeof startBody.verification_uri_complete === "string"
      ? startBody.verification_uri_complete
      : undefined;
  const expiresIn =
    typeof startBody.expires_in === "number" && startBody.expires_in > 0
      ? startBody.expires_in
      : 600;
  let intervalMs =
    opts.pollIntervalMs ??
    (typeof startBody.interval === "number" && startBody.interval > 0
      ? startBody.interval * 1_000
      : 5_000);

  opts.onUserPrompt?.({
    userCode,
    verificationUri,
    verificationUriComplete,
    expiresIn,
  });

  const deadline = Date.now() + Math.min(opts.timeoutMs ?? 300_000, expiresIn * 1_000);

  while (Date.now() <= deadline) {
    const tokenRes = await fetcher(`${apiBase}/oauth/mcp/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: deviceCode,
        client_id: clientId,
      }),
    });
    const tokenBody = (await tokenRes.json().catch(() => ({}))) as Record<string, unknown>;
    if (tokenRes.ok && typeof tokenBody.access_token === "string") {
      const homeDir = opts.homeDir ?? homedir();
      const sessionPath = join(defaultKumiroDir(homeDir), "oauth-session.json");
      await writeSecureJson(sessionPath, {
        api_url: apiBase,
        client_id: clientId,
        access_token: tokenBody.access_token,
        ...(typeof tokenBody.refresh_token === "string"
          ? { refresh_token: tokenBody.refresh_token }
          : {}),
        token_type: typeof tokenBody.token_type === "string" ? tokenBody.token_type : "Bearer",
        ...(typeof tokenBody.scope === "string" ? { scope: tokenBody.scope } : {}),
        ...(typeof tokenBody.expires_in === "number" ? { expires_in: tokenBody.expires_in } : {}),
        obtained_at: new Date().toISOString(),
      });
      return {
        tokenType: typeof tokenBody.token_type === "string" ? tokenBody.token_type : "Bearer",
        scope: typeof tokenBody.scope === "string" ? tokenBody.scope : undefined,
        expiresIn: typeof tokenBody.expires_in === "number" ? tokenBody.expires_in : undefined,
        sessionPath,
      };
    }

    const errCode = typeof tokenBody.error === "string" ? tokenBody.error : "";
    if (errCode === "authorization_pending") {
      await sleep(intervalMs);
      continue;
    }
    if (errCode === "slow_down") {
      intervalMs += 5_000;
      await sleep(intervalMs);
      continue;
    }
    throw new Error(
      typeof tokenBody.error_description === "string"
        ? tokenBody.error_description
        : errCode || `Device token polling failed with HTTP ${tokenRes.status}`,
    );
  }

  throw new Error("DEVICE_LOGIN_TIMEOUT");
}
