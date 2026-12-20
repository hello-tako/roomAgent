# Kumiro V7 Production Rollout & Rollback Runbook

## Overview

- Migration `0030_core_integrity_and_indexes.sql` rebuilds `artifact_github_state` with `org_id TEXT NOT NULL` and `UNIQUE (org_id, repo_full_name, pr_number)`, and adds a partial unique index `billing_checkout_active_org_idx` on `billing_checkout_requests (org_id) WHERE status = 'pending'`.
- Migration `0033_v7_audit_hardening.sql` adds a non-unique lookup index on `(repo_full_name, pr_number)` plus audit/OTP/invite tables. That non-unique index alone does **not** satisfy V6's `ON CONFLICT(repo_full_name, pr_number)` clause or omitted `org_id`.
- Migration `0034_v7_v6_compat_and_hardening.sql` restores full backward compatibility for V6 Worker (`8068e819`) on the `0001–0034` schema by adding `UNIQUE INDEX artifact_github_state_repo_pr_uq (repo_full_name, pr_number)` alongside `UNIQUE (org_id, repo_full_name, pr_number)`, allowing `org_id` to be omitted on V6 `INSERT` and auto-populating it from `artifacts.org_id` via trigger while preserving tenant-mismatch guards.
- Migration `0040_runner_sweep.sql` is an intentional no-op after `0039_g3_dlq_kind_and_sweep_index.sql`. Both use `CREATE INDEX IF NOT EXISTS` for `hosted_runner_runs_status_created_idx` on `(status, created_at)`. Keep both entries in the migration manifest.

### Operational Notes

- **Primary Owner Exclusivity (L5):** Only the primary organization owner (`organizations.created_by_user_id`) may assign the `owner` role to another member or mint tokens containing `override.security`.
- **Suspended Organization Guard (L9):** Trigger `human_session_member_guard` (`0032`) enforces `organizations.status = 'active'` for all human sessions. The owner of a `suspended` organization cannot obtain a new session until the organization is reactivated.
- **Production Runtime Flags (Wrangler-Managed Only):** Keep `OAUTH_ENABLED=1`, `BILLING_ENABLED=1`, `PRICING_PUBLIC=1`, `BILLING_OVERAGE_ENABLED=0`, and `V7_GATEWAY_ENABLED=0` until post-rollout verification completes.
- **Enabling `V7_GATEWAY_ENABLED`:** Always enable or disable `V7_GATEWAY_ENABLED` by editing `apps/api/wrangler.kumiro.jsonc` (commit + `wrangler deploy`), **never** by toggling vars in the Cloudflare Dashboard — a subsequent `wrangler deploy` will overwrite Dashboard-edited vars with the Wrangler config file.

## 1. Create a D1 Time Travel Bookmark

Capture and record the current D1 bookmark before any schema change:

- Command: `wrangler d1 time-travel info kumiro-prod-db --config apps/api/wrangler.kumiro.jsonc`
- Save the returned bookmark string as `BOOKMARK_PRE_V7`.

## 2. Run Read-Only Preflight Checks (Counts Only, Zero PII)

Run the read-only preflight script:

- Command: `node scripts/preflight-v7-prod.mjs --config apps/api/wrangler.kumiro.jsonc --db kumiro-prod-db`

This script checks three blockers without printing any emails, tokens, or org IDs:

1. `artifact_github_state` rows that cannot map to `artifacts.org_id` (`SELECT COUNT(*) FROM artifact_github_state s LEFT JOIN artifacts a ON a.id = s.artifact_id WHERE a.id IS NULL OR a.org_id IS NULL`). Must be `0`.
2. Duplicate `(repo_full_name, pr_number)` pairs in `artifact_github_state` (`SELECT COUNT(*) FROM (SELECT repo_full_name, pr_number FROM artifact_github_state GROUP BY repo_full_name, pr_number HAVING COUNT(*) >= 2)`). Must be `0` before `0034`.
3. Organizations with 2 or more `pending` rows in `billing_checkout_requests` (`SELECT COUNT(*) FROM (SELECT org_id FROM billing_checkout_requests WHERE status = 'pending' GROUP BY org_id HAVING COUNT(*) >= 2)`). Must be `0` before `0030`.

## 3. Clean Up Duplicate Pending Checkouts (If Reported > 0)

`billing_checkout_requests` uses composite PK `(user_id, idempotency_key)` (no `id` column) and enforces `CHECK (status IN ('pending','created','failed'))`. Mark older duplicate `pending` rows as `'failed'` using `rowid`, keeping only the newest pending row per organization:

```sql
UPDATE billing_checkout_requests
SET status = 'failed',
    error_code = COALESCE(error_code, 'superseded_pending_dedupe'),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE status = 'pending'
  AND rowid NOT IN (
    SELECT rowid FROM (
      SELECT rowid,
             ROW_NUMBER() OVER (PARTITION BY org_id ORDER BY created_at DESC, rowid DESC) AS rn
      FROM billing_checkout_requests
      WHERE status = 'pending'
    )
    WHERE rn = 1
  );
```

Re-run `node scripts/preflight-v7-prod.mjs` and confirm `blockers: 0`.

## 4. Minimal-Window Rollout Sequence

Apply `0030`–`0034` together so `0034` restores V6 `artifact_github_state` compatibility immediately, then deploy the V7 Worker:

1. Apply D1 migrations `0030`–`0034` to `kumiro-prod-db` (`wrangler d1 migrations apply kumiro-prod-db --remote --config apps/api/wrangler.kumiro.jsonc`).
2. Immediately publish the V7 `kumiro-api` Worker (`wrangler deploy --config apps/api/wrangler.kumiro.jsonc`).
3. Verify `/healthz` returns `200`, V7 routes return `404` (`FEATURE_DISABLED` with `V7_GATEWAY_ENABLED=0`), and V6 OAuth + MCP + GitHub PR webhook flows continue working.
4. When ready to turn on V7 gateway routes, set `"V7_GATEWAY_ENABLED": "1"` in `apps/api/wrangler.kumiro.jsonc` (never in the Cloudflare Dashboard) and re-deploy via `wrangler deploy --config apps/api/wrangler.kumiro.jsonc`.

## 5. Emergency Rollback (Worker + D1)

With `0034` applied, rolling back the Worker alone to V6 (`8068e819`) remains compatible with `artifact_github_state` `INSERT ... ON CONFLICT(repo_full_name, pr_number)`. For a full pre-V7 schema rollback, restore Worker and D1 together:

1. Roll back the `kumiro-api` Worker to the previous V6 version (`wrangler rollback --config apps/api/wrangler.kumiro.jsonc`).
2. If restoring pre-`0030` schema is also required, restore D1 simultaneously (`wrangler d1 time-travel restore kumiro-prod-db --bookmark "$BOOKMARK_PRE_V7" --config apps/api/wrangler.kumiro.jsonc`).
3. Re-verify `/healthz`, V6 OAuth login, and GitHub webhook delivery.
