#!/usr/bin/env node
/**
 * Read-only production preflight check before applying V7 D1 migrations (0030-0033).
 *
 * Prints aggregate row counts only — NEVER prints emails, tokens, org IDs, or PII.
 *
 * Usage:
 *   node scripts/preflight-v7-prod.mjs [--config apps/api/wrangler.kumiro.jsonc] [--db kumiro-prod-db] [--local]
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";

const args = process.argv.slice(2);
function flagValue(name, fallback) {
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}

const rawConfig = flagValue("--config", "apps/api/wrangler.kumiro.jsonc");
const config = existsSync(resolve(rawConfig))
  ? resolve(rawConfig)
  : existsSync(resolve("apps/api", rawConfig))
    ? resolve("apps/api", rawConfig)
    : rawConfig;
const dbName = flagValue("--db", "kumiro-prod-db");
const isLocal = args.includes("--local");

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

function runReadOnlyQuery(sql) {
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

let blockers = 0;
const report = [];

for (const q of QUERIES) {
  const count = runReadOnlyQuery(q.sql);
  const isBlocker =
    (q.id === "artifact_github_state_unmapped_org" ||
      q.id === "artifact_github_state_duplicate_repo_pr" ||
      q.id === "orgs_with_duplicate_pending_checkouts") &&
    count > 0;
  if (isBlocker) blockers += 1;
  report.push({ check: q.id, count, status: isBlocker ? "BLOCKER" : "OK" });
}

console.log(
  JSON.stringify(
    {
      mode: isLocal ? "local" : "remote",
      database: dbName,
      blockers,
      checks: report,
    },
    null,
    2,
  ),
);

if (blockers > 0) {
  process.exitCode = 1;
}
