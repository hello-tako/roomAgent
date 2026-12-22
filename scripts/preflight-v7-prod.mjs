#!/usr/bin/env node
/**
 * Read-only production preflight check before applying D1 migrations and deploying Prod API.
 *
 * Prints aggregate row counts and secret names ONLY — NEVER prints emails, tokens, org IDs,
 * secret values, or PII.
 *
 * Usage:
 *   node scripts/preflight-v7-prod.mjs [--config apps/api/wrangler.kumiro.jsonc] [--db kumiro-prod-db] [--local]
 *   node scripts/preflight-v7-prod.mjs --config apps/api/wrangler.kumiro.jsonc --print-required-secrets
 *   node scripts/preflight-v7-prod.mjs --config apps/api/wrangler.kumiro.jsonc --check-secrets-only [--remote | --available-secrets A,B,C | --secrets-json file.json]
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const LEGACY_TO_BUNDLE = {
  V7_GATEWAY_ENABLED: "CORE_GATEWAY_ENABLED",
  W1_OBSERVABILITY_ADMIN_ENABLED: "CORE_GATEWAY_ENABLED",
  W1_SECURITY_HARDENING_ENABLED: "CORE_GATEWAY_ENABLED",
  W1_IMMUTABLE_AUDIT_ENABLED: "CORE_GATEWAY_ENABLED",
  W2_RISKY_APPROVALS_ENABLED: "CORE_GATEWAY_ENABLED",
  V9_FINOPS_ROUTER_KMS_V2_ENABLED: "CLOUD_AUTOPILOT_RUNNER_ENABLED",
  V11_HOSTED_RUNNER_V2_ENABLED: "CLOUD_AUTOPILOT_RUNNER_ENABLED",
  V11_KNOCK_PAIR_ENABLED: "PERSONAL_AGENTS_PROTOCOL_ENABLED",
  W5_CHAT_CONNECTORS_ENABLED: "OMNICHANNEL_BRIDGES_ENABLED",
  W5_TOOL_CONNECTORS_ENABLED: "OMNICHANNEL_BRIDGES_ENABLED",
  W6_PWA_PUSH_ENABLED: "OMNICHANNEL_BRIDGES_ENABLED",
  W7_ENTERPRISE_ENABLED: "ENTERPRISE_SUITE_ENABLED",
};

/**
 * Strips JSONC line/block comments and trailing commas strictly outside string literals.
 */
export function parseJsonc(input) {
  let noComments = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        noComments += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        noComments += " ";
        i += 1;
      }
      continue;
    }
    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      noComments += ch;
    } else if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
    } else if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
    } else {
      noComments += ch;
    }
  }

  if (inBlockComment) {
    throw new SyntaxError("Unterminated block comment in JSONC");
  }

  let clean = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < noComments.length; i += 1) {
    const ch = noComments[i];
    if (inString) {
      clean += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      clean += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) {
        j += 1;
      }
      if (noComments[j] === "}" || noComments[j] === "]") {
        continue;
      }
    }
    clean += ch;
  }

  return JSON.parse(clean);
}

export function isFlagOn(vars, flag) {
  if (!vars || typeof vars !== "object") return false;
  const explicit = vars[flag];
  if (explicit !== undefined) return explicit === "1";
  const bundle = LEGACY_TO_BUNDLE[flag];
  return Boolean(bundle && vars[bundle] === "1");
}

/**
 * Computes required Cloudflare Worker secret names for the given wrangler `vars` map.
 * Never returns secret values — only secret names and rationale.
 */
export function requiredSecretsForVars(vars) {
  const required = new Map();
  const add = (name, reason) => {
    const existing = required.get(name);
    if (existing) {
      if (!existing.reasons.includes(reason)) existing.reasons.push(reason);
    } else {
      required.set(name, { name, reasons: [reason] });
    }
  };

  if (isFlagOn(vars, "W1_SECURITY_HARDENING_ENABLED")) {
    add("TOTP_ENCRYPTION_KEY", "W1_SECURITY_HARDENING_ENABLED=1 requires TOTP 2FA encryption key");
    add("KMS_MASTER_KEK", "W1_SECURITY_HARDENING_ENABLED=1 requires KMS v2 master key");
    add("AUDIT_CHAIN_KEY", "W1_SECURITY_HARDENING_ENABLED=1 requires HMAC audit chain key");
  }
  if (isFlagOn(vars, "W1_IMMUTABLE_AUDIT_ENABLED")) {
    add("AUDIT_CHAIN_KEY", "W1_IMMUTABLE_AUDIT_ENABLED=1 requires HMAC audit chain key");
  }
  if (
    isFlagOn(vars, "V9_FINOPS_ROUTER_KMS_V2_ENABLED") ||
    isFlagOn(vars, "V11_HOSTED_RUNNER_V2_ENABLED") ||
    isFlagOn(vars, "V11_KNOCK_PAIR_ENABLED") ||
    isFlagOn(vars, "CLOUD_AUTOPILOT_RUNNER_ENABLED")
  ) {
    add("KMS_MASTER_KEK", "KMS v2 envelope encryption requires KMS_MASTER_KEK");
  }
  if (
    isFlagOn(vars, "V7_GATEWAY_ENABLED") ||
    isFlagOn(vars, "W1_OBSERVABILITY_ADMIN_ENABLED") ||
    isFlagOn(vars, "W2_RISKY_APPROVALS_ENABLED") ||
    isFlagOn(vars, "W5_CHAT_CONNECTORS_ENABLED") ||
    isFlagOn(vars, "W5_TOOL_CONNECTORS_ENABLED") ||
    isFlagOn(vars, "W6_PWA_PUSH_ENABLED") ||
    isFlagOn(vars, "W7_ENTERPRISE_ENABLED")
  ) {
    add(
      "WEBHOOK_ENCRYPTION_KEY",
      "Gateway / connectors / alerts / push / enterprise SSO require WEBHOOK_ENCRYPTION_KEY",
    );
  }

  return [...required.values()];
}

export function evaluateRequiredSecrets(vars, availableSecretNames) {
  const required = requiredSecretsForVars(vars);
  const availableSet = new Set(
    [...availableSecretNames].map((s) => String(s).trim()).filter(Boolean),
  );
  const missing = required.filter((r) => !availableSet.has(r.name));
  const present = required.filter((r) => availableSet.has(r.name)).map((r) => r.name);
  return {
    ok: missing.length === 0,
    required: required.map((r) => r.name),
    present,
    missing,
  };
}

export function loadWranglerVars(configPath) {
  const raw = readFileSync(configPath, "utf8");
  const parsed = parseJsonc(raw);
  return parsed?.vars && typeof parsed.vars === "object" ? parsed.vars : {};
}

const QUERIES = [
  {
    id: "artifact_github_state_unmapped_org",
    description:
      "Rows in artifact_github_state whose artifact_id has no matching artifacts.org_id (blocks 0030 rebuild)",
    sql: `SELECT COUNT(*) AS count FROM artifact_github_state s LEFT JOIN artifacts a ON a.id = s.artifact_id WHERE a.id IS NULL OR a.org_id IS NULL;`,
  },
  {
    id: "artifact_github_state_total",
    description: "Total rows in artifact_github_state (copied during 0030 rebuild)",
    sql: `SELECT COUNT(*) AS count FROM artifact_github_state;`,
  },
  {
    id: "artifact_github_state_duplicate_repo_pr",
    description:
      "Duplicate (repo_full_name, pr_number) pairs in artifact_github_state (blocks 0034 V6-compat UNIQUE index)",
    sql: `SELECT COUNT(*) AS count FROM (SELECT repo_full_name, pr_number FROM artifact_github_state GROUP BY repo_full_name, pr_number HAVING COUNT(*) >= 2);`,
  },
  {
    id: "orgs_with_duplicate_pending_checkouts",
    description:
      "Organizations with >= 2 pending billing_checkout_requests rows (blocks 0030 unique partial index)",
    sql: `SELECT COUNT(*) AS count FROM (SELECT org_id FROM billing_checkout_requests WHERE status = 'pending' GROUP BY org_id HAVING COUNT(*) >= 2);`,
  },
  {
    id: "extra_pending_checkout_rows",
    description:
      "Excess pending billing_checkout_requests rows to mark failed before applying 0030",
    sql: `SELECT COALESCE(SUM(cnt - 1), 0) AS count FROM (SELECT COUNT(*) AS cnt FROM billing_checkout_requests WHERE status = 'pending' GROUP BY org_id HAVING COUNT(*) >= 2);`,
  },
];

function resolveConfigPath(rawConfig) {
  return existsSync(resolve(rawConfig))
    ? resolve(rawConfig)
    : existsSync(resolve("apps/api", rawConfig))
      ? resolve("apps/api", rawConfig)
      : rawConfig;
}

function runReadOnlyQuery(config, dbName, isLocal, sql) {
  const cmdArgs = [
    "--filter",
    "@ai-company/api",
    "exec",
    "wrangler",
    "d1",
    "execute",
    dbName,
    "--config",
    config,
    isLocal ? "--local" : "--remote",
    "--json",
    "--command",
    sql,
  ];
  const raw = execFileSync("pnpm", cmdArgs, {
    encoding: "utf8",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed = JSON.parse(raw);
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  const rows = first?.results ?? [];
  const val = Number(rows[0]?.count ?? 0);
  if (!Number.isFinite(val)) {
    throw new Error("Unexpected non-numeric count from D1");
  }
  return val;
}

function readRemoteSecretNames(config) {
  const raw = execFileSync(
    "pnpm",
    [
      "--filter",
      "@ai-company/api",
      "exec",
      "wrangler",
      "secret",
      "list",
      "--config",
      config,
      "--format",
      "json",
    ],
    {
      encoding: "utf8",
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("Unexpected output from wrangler secret list");
  }
  return parsed
    .map((entry) => (typeof entry === "string" ? entry : entry?.name))
    .filter((name) => typeof name === "string" && name.length > 0);
}

function main() {
  const args = process.argv.slice(2);
  const hasFlag = (name) => args.includes(name);
  const flagValue = (name, fallback) => {
    const idx = args.indexOf(name);
    if (idx === -1) return fallback;
    const next = args[idx + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Flag ${name} requires a value`);
    }
    return next;
  };

  const config = resolveConfigPath(flagValue("--config", "apps/api/wrangler.kumiro.jsonc"));
  const dbName = flagValue("--db", "kumiro-prod-db");
  const isLocal = hasFlag("--local");
  const printRequiredSecrets = hasFlag("--print-required-secrets");
  const checkSecretsOnly = hasFlag("--check-secrets-only");
  const checkSecrets = checkSecretsOnly || hasFlag("--check-secrets");
  const hasAvailableSecrets = hasFlag("--available-secrets");
  const availableSecretsCsv = hasAvailableSecrets ? flagValue("--available-secrets", "") : "";
  const hasSecretsJson = hasFlag("--secrets-json");
  const secretsJsonPath = hasSecretsJson ? flagValue("--secrets-json", "") : "";

  if (printRequiredSecrets) {
    const vars = loadWranglerVars(config);
    const required = requiredSecretsForVars(vars);
    console.log(
      JSON.stringify(
        {
          config,
          env: vars.ENV ?? null,
          required_secrets: required,
        },
        null,
        2,
      ),
    );
    return;
  }

  let secretResult = null;
  if (checkSecrets) {
    const vars = loadWranglerVars(config);
    let availableNames;
    if (hasAvailableSecrets) {
      availableNames = availableSecretsCsv
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (hasSecretsJson) {
      const parsed = JSON.parse(readFileSync(resolve(secretsJsonPath), "utf8"));
      availableNames = Array.isArray(parsed)
        ? parsed.map((e) => (typeof e === "string" ? e : e?.name)).filter(Boolean)
        : [];
    } else if (isLocal) {
      throw new Error(
        "--local cannot query remote wrangler secrets; pass --available-secrets or --secrets-json",
      );
    } else {
      availableNames = readRemoteSecretNames(config);
    }
    secretResult = evaluateRequiredSecrets(vars, availableNames);
  }

  if (checkSecretsOnly) {
    console.log(
      JSON.stringify(
        {
          config,
          blockers: secretResult.missing.length,
          secrets: secretResult,
        },
        null,
        2,
      ),
    );
    if (!secretResult.ok) {
      process.exitCode = 1;
    }
    return;
  }

  let blockers = 0;
  const report = [];

  for (const q of QUERIES) {
    const count = runReadOnlyQuery(config, dbName, isLocal, q.sql);
    const isBlocker =
      (q.id === "artifact_github_state_unmapped_org" ||
        q.id === "artifact_github_state_duplicate_repo_pr" ||
        q.id === "orgs_with_duplicate_pending_checkouts") &&
      count > 0;
    if (isBlocker) blockers += 1;
    report.push({ check: q.id, count, status: isBlocker ? "BLOCKER" : "OK" });
  }

  if (secretResult && !secretResult.ok) {
    blockers += secretResult.missing.length;
  }

  console.log(
    JSON.stringify(
      {
        mode: isLocal ? "local" : "remote",
        database: dbName,
        blockers,
        checks: report,
        ...(secretResult ? { secrets: secretResult } : {}),
      },
      null,
      2,
    ),
  );

  if (blockers > 0) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
