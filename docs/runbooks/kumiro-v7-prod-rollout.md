# Kumiro V7 Production Rollout & Rollback Runbook

## Overview

Migration `0030_core_integrity_and_indexes.sql` rebuilds `artifact_github_state` with `org_id TEXT NOT NULL` and `UNIQUE (org_id, repo_full_name, pr_number)`, and adds a partial unique index `billing_checkout_active_org_idx` on `billing_checkout_requests (org_id) WHERE status = 'pending'`.

Because V6 code inserts into `artifact_github_state` without `org_id` and uses `ON CONFLICT(repo_full_name, pr_number)`, applying `0030` while V6 is serving traffic — or rolling back the Worker to V6 without restoring D1 — will break the GitHub PR gate.

### Operational Notes

- **Primary Owner Exclusivity (L5):** Only the primary organization owner (`organizations.created_by_user_id`) may assign the `owner` role to another member or mint tokens containing `override.security`.
- **Suspended Organization Guard (L9):** Trigger `human_session_member_guard` (`0032`) enforces `organizations.status = 'active'` for all human sessions. The owner of a `suspended` organization cannot obtain a new session until the organization is reactivated.
- **Production Runtime Flags:** Keep `OAUTH_ENABLED=1`, `BILLING_ENABLED=1`, `PRICING_PUBLIC=1`, `BILLING_OVERAGE_ENABLED=0` (protected via `keep_vars: true`), and keep `V7_GATEWAY_ENABLED=0` until post-rollout verification completes.

## 1. Create a D1 Time Travel Bookmark

Capture and record the current D1 bookmark before any schema change:

- Command: `wrangler d1 time-travel info kumiro-prod-db --config apps/api/wrangler.kumiro.jsonc`
- Save the returned bookmark string as `BOOKMARK_PRE_V7`.

## 2. Run Read-Only Preflight Checks (Counts Only, Zero PII)

Run the read-only preflight script:

- Command: `node scripts/preflight-v7-prod.mjs --config apps/api/wrangler.kumiro.jsonc --db kumiro-prod-db`

This script checks two blockers without printing any emails, tokens, or org IDs:

1. `artifact_github_state` rows that cannot map to `artifacts.org_id` (`SELECT COUNT(*) FROM artifact_github_state s LEFT JOIN artifacts a ON a.id = s.artifact_id WHERE a.id IS NULL OR a.org_id IS NULL`). Must be `0`.
2. Organizations with 2 or more `pending` rows in `billing_checkout_requests` (`SELECT COUNT(*) FROM (SELECT org_id FROM billing_checkout_requests WHERE status = 'pending' GROUP BY org_id HAVING COUNT(*) >= 2)`). Must be `0` before `0030`.

## 3. Clean Up Duplicate Pending Checkouts (If Reported > 0)

Mark older duplicate `pending` rows as `expired`, keeping only the newest pending row per organization:

```sql
UPDATE billing_checkout_requests
SET status = 'expired', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE status = 'pending'
  AND id NOT IN (
    SELECT id FROM (
      SELECT id,
             ROW_NUMBER() OVER (PARTITION BY org_id ORDER BY created_at DESC, id DESC) AS rn
      FROM billing_checkout_requests
      WHERE status = 'pending'
    )
    WHERE rn = 1
  );
```

Re-run `node scripts/preflight-v7-prod.mjs` and confirm `blockers: 0`.

## 4. Minimal-Window Rollout Sequence

Run migration and V7 Worker rollout back-to-back with no delay to minimize the skew window:

1. Apply D1 migrations `0030`–`0033` to `kumiro-prod-db` (`wrangler d1 migrations apply kumiro-prod-db --remote --config apps/api/wrangler.kumiro.jsonc`).
2. Immediately publish the V7 `kumiro-api` Worker (`wrangler deploy --config apps/api/wrangler.kumiro.jsonc`).
3. Verify `/healthz` returns `200`, V7 routes return `404` (`FEATURE_DISABLED` with `V7_GATEWAY_ENABLED=0`), and V6 OAuth + MCP + GitHub PR webhook flows continue working.

## 5. Emergency Rollback (Worker + D1 Together)

If rolling back `kumiro-api` to V6, you **must** restore `kumiro-prod-db` to `BOOKMARK_PRE_V7` at the same time so V6 GitHub PR gate queries match the pre-`0030` schema:

1. Roll back the `kumiro-api` Worker to the previous V6 version (`wrangler rollback --config apps/api/wrangler.kumiro.jsonc`).
2. Simultaneously restore D1 (`wrangler d1 time-travel restore kumiro-prod-db --bookmark "$BOOKMARK_PRE_V7" --config apps/api/wrangler.kumiro.jsonc`).
3. Re-verify `/healthz`, V6 OAuth login, and GitHub webhook delivery.
