import { randomBytes } from "node:crypto";

export const STAGING_API_URL = "https://api-staging.kumiro.dev";
export const PROD_API_URL = "https://api.kumiro.dev";
export const ALLOWED_MODES = Object.freeze(["push", "stream", "hosted_runner", "bridge"]);
export const RUNNER_PROVIDERS = Object.freeze([
  "openai",
  "anthropic",
  "gemini",
  "openai_compatible",
]);

const COMMANDS = new Set(["up", "status", "revoke"]);
const MODE_ENV_KEYS = Object.freeze({
  push: "G7_PUSH_ID",
  stream: "G7_STREAM_ID",
  hosted_runner: "G7_HOSTED_RUNNER_ID",
  bridge: "G7_BRIDGE_ID",
});

const RUN_RE = /^[a-z0-9-]{12,48}$/;
const ORG_RE = /^org_[0-9a-f]{32}$/;
const ROOM_RE = /^room_[0-9a-f]{32}$/;
const EMP_RE = /^emp_[0-9a-f]{32}$/;

const SECRET_STORE = new WeakMap();

export class ConfigValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ConfigValidationError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new ConfigValidationError(code, message);
}

export function redactSecrets(input, extraSecrets = []) {
  let text = String(input ?? "");
  for (const secret of extraSecrets) {
    if (typeof secret === "string" && secret.length >= 6) {
      text = text.replaceAll(secret, "[REDACTED]");
    }
  }
  return text
    .replace(/\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]")
    .replace(
      /\b(?:hum|kmr_bot|kmr_at|kmr_rt|kmr_inv|whsec|inhsec)_[A-Za-z0-9._-]{6,}\b/gi,
      "[REDACTED]",
    )
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/\b[0-9a-f]{64}\b/gi, "[REDACTED_HEX64]");
}

export function getConfigSecrets(config) {
  return SECRET_STORE.get(config) ?? {};
}

export function collectSecretValues(config, extra = []) {
  const secrets = getConfigSecrets(config);
  return [
    secrets.humanToken,
    secrets.runnerApiKey,
    secrets.pushPat,
    secrets.mcpToken,
    secrets.bridgeToken,
    secrets.cfAccessClientSecret,
    ...extra,
  ].filter((v) => typeof v === "string" && v.length >= 6);
}

function generateRunId() {
  return `g7-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

function parseIntInRange(raw, name, min, max) {
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    fail("INVALID_CONFIG", `${name} must be an integer between ${min} and ${max}.`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail("INVALID_CONFIG", `${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function isLocalLoopbackUrl(parsed) {
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
}

function isPrivateOrBlockedWebhookHost(host) {
  const clean = host.toLowerCase().replace(/\.$/, "");
  if (!clean || !clean.includes(".")) return true;
  if (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".internal") ||
    clean.endsWith(".home.arpa") ||
    [".nip.io", ".sslip.io", ".xip.io", ".localtest.me", ".lvh.me"].some((s) => clean.endsWith(s))
  ) {
    return true;
  }
  const parts = clean.split(".");
  if (parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p))) {
    const octets = parts.map(Number);
    if (octets.some((o) => o > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (clean.startsWith("[") || clean.includes(":")) return true;
  return false;
}

function parseExternalHttpsUrl(raw, name, allowLocalTestOrigin) {
  if (typeof raw !== "string" || !raw.trim()) {
    fail("INVALID_CONFIG", `${name} is required.`);
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    fail("INVALID_CONFIG", `${name} must be a valid URL.`);
  }
  if (parsed.username || parsed.password) {
    fail("INVALID_CONFIG", `${name} must not include URL credentials.`);
  }
  if (allowLocalTestOrigin && isLocalLoopbackUrl(parsed)) {
    return parsed.toString().replace(/\/+$/, "");
  }
  if (parsed.protocol !== "https:") {
    fail("INVALID_CONFIG", `${name} must use https://.`);
  }
  if (isPrivateOrBlockedWebhookHost(parsed.hostname)) {
    fail("INVALID_CONFIG", `${name} must use a public non-private host.`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

function parseCliArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    fail("INVALID_ARGS", "Subcommand is required (up, status, or revoke).");
  }
  const command = argv[0];
  if (!COMMANDS.has(command)) {
    fail("INVALID_ARGS", "Subcommand must be up, status, or revoke.");
  }

  let modesRaw;
  let runFlag;
  let durationSec;
  let ensureMembers = false;
  let provisionMissing = false;
  let keepAlive = false;
  let allAgentCredentials = false;
  const seen = new Set();

  for (const arg of argv.slice(1)) {
    if (typeof arg !== "string" || !arg.startsWith("--")) {
      fail("INVALID_ARGS", "Unexpected positional argument.");
    }
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg : arg.slice(0, eq);
    if (seen.has(key)) {
      fail("INVALID_ARGS", `Duplicate flag ${key}.`);
    }
    seen.add(key);

    if (arg.startsWith("--modes=")) {
      modesRaw = arg.slice("--modes=".length);
    } else if (arg.startsWith("--run=")) {
      runFlag = arg.slice("--run=".length);
    } else if (arg.startsWith("--duration-sec=")) {
      durationSec = parseIntInRange(
        arg.slice("--duration-sec=".length),
        "--duration-sec",
        1,
        86400,
      );
    } else if (arg === "--ensure-members") {
      ensureMembers = true;
    } else if (arg === "--provision-missing") {
      provisionMissing = true;
    } else if (arg === "--keep-alive") {
      keepAlive = true;
    } else if (arg === "--all-agent-credentials") {
      allAgentCredentials = true;
    } else {
      fail("INVALID_ARGS", `Unsupported or malformed flag ${key}.`);
    }
  }

  if (provisionMissing && command !== "up") {
    fail("INVALID_ARGS", "--provision-missing is only valid with up.");
  }
  if (ensureMembers && command !== "up") {
    fail("INVALID_ARGS", "--ensure-members is only valid with up.");
  }
  if ((keepAlive || durationSec !== undefined) && command !== "up") {
    fail("INVALID_ARGS", "--keep-alive and --duration-sec are only valid with up.");
  }
  if (keepAlive && durationSec !== undefined) {
    fail("INVALID_ARGS", "--keep-alive and --duration-sec cannot be combined.");
  }
  if (allAgentCredentials && command !== "revoke") {
    fail("INVALID_ARGS", "--all-agent-credentials is only valid with revoke.");
  }

  let modes = [...ALLOWED_MODES];
  if (modesRaw !== undefined) {
    if (!modesRaw.trim()) {
      fail("INVALID_ARGS", "--modes must list at least one mode.");
    }
    const list = modesRaw.split(",").map((m) => m.trim());
    if (list.some((m) => !ALLOWED_MODES.includes(m)) || new Set(list).size !== list.length) {
      fail("INVALID_ARGS", "--modes contains an invalid or duplicate mode.");
    }
    modes = list;
  }

  return {
    command,
    modes,
    runFlag,
    durationSec: durationSec ?? null,
    ensureMembers,
    provisionMissing,
    keepAlive,
    allAgentCredentials,
  };
}

function validateApiUrl(rawApiUrl, allowLocalTestOrigin) {
  if (typeof rawApiUrl !== "string" || !rawApiUrl.trim()) {
    fail("INVALID_CONFIG", "G7_API_URL is required.");
  }
  const trimmed = rawApiUrl.trim();
  if (trimmed.replace(/\/+$/, "") === PROD_API_URL) {
    fail("FORBIDDEN_ORIGIN", "Production API URL is never allowed.");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    fail("INVALID_CONFIG", "G7_API_URL must be a valid URL.");
  }
  if (parsed.origin === PROD_API_URL || parsed.hostname.toLowerCase() === "api.kumiro.dev") {
    fail("FORBIDDEN_ORIGIN", "Production API URL is never allowed.");
  }
  if (trimmed === STAGING_API_URL) {
    return STAGING_API_URL;
  }
  if (
    (allowLocalTestOrigin === true ||
      (typeof allowLocalTestOrigin === "string" && parsed.origin === allowLocalTestOrigin)) &&
    isLocalLoopbackUrl(parsed) &&
    parsed.pathname === "/"
  ) {
    return parsed.origin;
  }
  fail("INVALID_CONFIG", `G7_API_URL must be ${STAGING_API_URL}.`);
}

function validateToken(raw, name) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/\s/.test(trimmed)) {
    fail("INVALID_CONFIG", `${name} must not contain whitespace.`);
  }
  return trimmed;
}

export function parseConfig(argv = [], env = process.env, opts = {}) {
  const cli = parseCliArgs(argv);

  if (env.G7_OBSERVE !== "staging") {
    fail("INVALID_CONFIG", "G7_OBSERVE must be set to 'staging'.");
  }

  const allowLocalTestOrigin =
    opts.allowLocalTestOrigin === true ||
    (typeof opts.allowLocalTestOrigin === "string" && opts.allowLocalTestOrigin.length > 0);
  const apiUrl = validateApiUrl(env.G7_API_URL, opts.allowLocalTestOrigin);

  const orgId = typeof env.G7_ORG_ID === "string" ? env.G7_ORG_ID.trim() : "";
  const roomId = typeof env.G7_ROOM_ID === "string" ? env.G7_ROOM_ID.trim() : "";
  if (!ORG_RE.test(orgId)) {
    fail("INVALID_CONFIG", "G7_ORG_ID must match org_<32-hex>.");
  }
  if (!ROOM_RE.test(roomId)) {
    fail("INVALID_CONFIG", "G7_ROOM_ID must match room_<32-hex>.");
  }

  const humanToken = validateToken(env.G7_HUMAN_TOKEN, "G7_HUMAN_TOKEN");
  if (!humanToken) {
    fail("INVALID_CONFIG", "G7_HUMAN_TOKEN must be a non-empty token.");
  }

  const runCandidate = cli.runFlag ?? env.G7_RUN;
  const run = runCandidate === undefined ? generateRunId() : String(runCandidate).trim();
  if (!RUN_RE.test(run)) {
    fail("INVALID_CONFIG", "G7_RUN must match /^[a-z0-9-]{12,48}$/.");
  }

  const agents = {};
  const seenAgentIds = new Set();
  for (const mode of ALLOWED_MODES) {
    const envKey = MODE_ENV_KEYS[mode];
    const rawId = env[envKey];
    if (rawId === undefined || rawId.trim() === "") {
      agents[mode] = null;
      continue;
    }
    const cleanId = rawId.trim();
    if (!EMP_RE.test(cleanId)) {
      fail("INVALID_CONFIG", `${envKey} must match emp_<32-hex>.`);
    }
    if (seenAgentIds.has(cleanId)) {
      fail("INVALID_CONFIG", "Agent IDs must be distinct across modes.");
    }
    seenAgentIds.add(cleanId);
    agents[mode] = cleanId;
  }

  const allowMissingAgents = cli.command === "up" && cli.provisionMissing;
  for (const mode of cli.modes) {
    if (!agents[mode] && !allowMissingAgents) {
      fail("INVALID_CONFIG", `${MODE_ENV_KEYS[mode]} is required for mode '${mode}'.`);
    }
  }

  let push = null;
  if (cli.command === "up" && cli.modes.includes("push")) {
    const pushPort =
      env.G7_PUSH_PORT !== undefined && env.G7_PUSH_PORT.trim() !== ""
        ? parseIntInRange(env.G7_PUSH_PORT, "G7_PUSH_PORT", 0, 65535)
        : 0;
    const rawPublicUrl = opts.pushPublicUrl ?? env.G7_PUSH_PUBLIC_URL;
    const pushPublicUrl = parseExternalHttpsUrl(
      rawPublicUrl,
      "G7_PUSH_PUBLIC_URL",
      allowLocalTestOrigin,
    );
    push = { port: pushPort, publicUrl: pushPublicUrl };
  }

  let hostedRunner = null;
  let runnerApiKey = null;
  if (cli.command === "up" && cli.modes.includes("hosted_runner")) {
    const provider =
      typeof env.G7_RUNNER_PROVIDER === "string" ? env.G7_RUNNER_PROVIDER.trim() : "";
    if (!RUNNER_PROVIDERS.includes(provider)) {
      fail("INVALID_CONFIG", `G7_RUNNER_PROVIDER must be one of: ${RUNNER_PROVIDERS.join(", ")}.`);
    }
    const model = typeof env.G7_RUNNER_MODEL === "string" ? env.G7_RUNNER_MODEL.trim() : "";
    if (model.length < 1 || model.length > 120) {
      fail("INVALID_CONFIG", "G7_RUNNER_MODEL must be 1 to 120 characters.");
    }
    runnerApiKey = validateToken(env.G7_RUNNER_API_KEY, "G7_RUNNER_API_KEY");
    if (!runnerApiKey) {
      fail("INVALID_CONFIG", "G7_RUNNER_API_KEY must be a non-empty string.");
    }
    let baseUrl = null;
    if (provider === "openai_compatible") {
      baseUrl = parseExternalHttpsUrl(
        env.G7_RUNNER_BASE_URL,
        "G7_RUNNER_BASE_URL",
        allowLocalTestOrigin,
      );
    } else if (typeof env.G7_RUNNER_BASE_URL === "string" && env.G7_RUNNER_BASE_URL.trim()) {
      baseUrl = parseExternalHttpsUrl(
        env.G7_RUNNER_BASE_URL,
        "G7_RUNNER_BASE_URL",
        allowLocalTestOrigin,
      );
    }
    const maxTokens =
      env.G7_RUNNER_MAX_TOKENS !== undefined && env.G7_RUNNER_MAX_TOKENS.trim() !== ""
        ? parseIntInRange(env.G7_RUNNER_MAX_TOKENS, "G7_RUNNER_MAX_TOKENS", 64, 8192)
        : 512;
    const monthlyBudgetCents =
      env.G7_RUNNER_MONTHLY_BUDGET_CENTS !== undefined &&
      env.G7_RUNNER_MONTHLY_BUDGET_CENTS.trim() !== ""
        ? parseIntInRange(
            env.G7_RUNNER_MONTHLY_BUDGET_CENTS,
            "G7_RUNNER_MONTHLY_BUDGET_CENTS",
            10,
            100000,
          )
        : 500;
    const systemPrompt =
      typeof env.G7_RUNNER_SYSTEM_PROMPT === "string" && env.G7_RUNNER_SYSTEM_PROMPT.trim()
        ? env.G7_RUNNER_SYSTEM_PROMPT.trim().slice(0, 2000)
        : "You are a Kumiro G7 staging test agent. Reply concisely.";
    hostedRunner = {
      provider,
      model,
      baseUrl,
      maxTokens,
      monthlyBudgetCents,
      systemPrompt,
    };
  }

  const pushPat = validateToken(env.G7_PUSH_PAT, "G7_PUSH_PAT");
  const mcpToken = validateToken(env.G7_MCP_TOKEN, "G7_MCP_TOKEN");
  const bridgeToken = validateToken(env.G7_BRIDGE_TOKEN, "G7_BRIDGE_TOKEN");
  const cfAccessClientId = validateToken(env.CF_ACCESS_CLIENT_ID, "CF_ACCESS_CLIENT_ID");
  const cfAccessClientSecret = validateToken(
    env.CF_ACCESS_CLIENT_SECRET,
    "CF_ACCESS_CLIENT_SECRET",
  );

  const config = {
    command: cli.command,
    apiUrl,
    orgId,
    roomId,
    run,
    modes: cli.modes,
    agents,
    ensureMembers: cli.ensureMembers,
    provisionMissing: cli.provisionMissing,
    durationSec: cli.durationSec,
    keepAlive: cli.keepAlive,
    allAgentCredentials: cli.allAgentCredentials,
    allowLocalTestOrigin,
    push,
    hostedRunner,
  };

  SECRET_STORE.set(config, {
    humanToken,
    runnerApiKey,
    pushPat,
    mcpToken,
    bridgeToken,
    cfAccessClientId,
    cfAccessClientSecret,
  });

  return config;
}
