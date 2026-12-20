# Kumiro V8 Ultra Production Release & Rollback Runbook (`docs/runbooks/prod-release-v8-ultra.md`)

> [!CAUTION]
> **NO REMOTE PRODUCTION ACTION WITHOUT EXPLICIT OWNER AUTHORIZATION.**
>
> - Production API Worker: `kumiro-api` (`apps/api/wrangler.kumiro.jsonc`, endpoint `https://api.kumiro.dev`, D1 `kumiro-prod-db`, R2 `kumiro-prod-artifacts`).
> - Production Console / Landing / Admin: `https://console.kumiro.dev`, `https://kumiro.dev`, `https://admin.kumiro.dev`.
> - **Never** run staging gate tools (`scripts/g7-staging.mjs`, `scripts/g7-agents/index.mjs`) against production.
> - **Never** commit real emails, API keys, tokens, secrets, `.env` files, or raw account IDs into git. Use `@kumiro.example` or `placeholder_*` in examples.

Related runbooks & governance docs:

- Staging 5-Gate Verification: [`docs/runbooks/v7-staging-gates.md`](v7-staging-gates.md)
- D1 FTS5-Safe Backup & Time Travel: [`docs/runbooks/d1-backup-restore.md`](d1-backup-restore.md)
- V7 Core Rollout & Duplicate-Checkout Preflight: [`docs/runbooks/kumiro-v7-prod-rollout.md`](kumiro-v7-prod-rollout.md)
- Feature Flags Registry: [`docs/flags.md`](../flags.md)
- Owner-Gated Decisions (Part D1–D7): [`docs/decisions-pending.md`](../decisions-pending.md)
- Unexecuted Remote / Staging Status: [`docs/ultra/blocked.md`](../ultra/blocked.md)

---

## 1. Pre-Release Preconditions

Every precondition below MUST be satisfied before touching production D1, R2, or Workers:

1. **Local Wave `W0..W8` 9-Point Self-Check Gates & CI Green:**
   - All Wave self-check reports [`docs/ultra/w0-selfcheck.md`](../ultra/w0-selfcheck.md) through `docs/ultra/w8-selfcheck.md` passed locally (`pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm format`, offline migration/preflight/security checks, bundle budgets, 5-viewport Playwright & axe audits, immutable-file diff checks, and secret scans).
   - GitHub CI green on Wave PRs `#78..#86` prior to merge onto the release branch.
2. **Hark 5-Gate Live Staging Verification Completed:**
   - Hark (or an authorized staging operator) has executed [`docs/runbooks/v7-staging-gates.md`](v7-staging-gates.md) (`Gate 1` through `Gate 5`) against `https://api-staging.kumiro.dev` and `https://console-staging.kumiro.dev` (`apps/api/wrangler.kumiro.staging.jsonc`).
   - Final staging verdict is **`PASS`** or **`PASS_WITH_NOTES`** with **`0` unresolved `HIGH` findings**, and temporary `g7-agents-*` resources on staging have been revoked and verified at `0`.
3. **Explicit Owner Promotion Approval:**
   - Written owner sign-off recorded for promoting `ultra/w8-integration` to production.
   - Any Part D flags (`D1..D7`) not yet signed off in [`docs/decisions-pending.md`](../decisions-pending.md) remain strictly `"0"` (`false` on frontend builds).
4. **Read-Only Production V7 Data Preflight (`blockers: 0`):**
   - Run the aggregate-only preflight check against `kumiro-prod-db` (outputs row counts only, zero PII):
     ```bash
     node scripts/preflight-v7-prod.mjs \
       --config apps/api/wrangler.kumiro.jsonc \
       --db kumiro-prod-db
     ```
   - Confirm `blockers: 0` across `artifact_github_state_unmapped_org`, `artifact_github_state_duplicate_repo_pr`, and `orgs_with_duplicate_pending_checkouts`. If `orgs_with_duplicate_pending_checkouts > 0`, follow Section 3 of [`kumiro-v7-prod-rollout.md`](kumiro-v7-prod-rollout.md) and re-run until `blockers: 0`.
5. **Out-of-Band Production Secrets Provisioned:**
   - Confirm required Worker secrets are already set on `kumiro-api` via `wrangler secret put --config apps/api/wrangler.kumiro.jsonc` (never stored in `.jsonc` or git):
     - `WEBHOOK_ENCRYPTION_KEY` (>= 16 chars; required fail-closed for push targets, TOTP, connectors, public API webhooks)
     - `DODO_PAYMENTS_API_KEY` and `DODO_PAYMENTS_WEBHOOK_KEY` (plus `DODO_PRODUCT_*` vars when active)
     - `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `ADMIN_ACCESS_AUD`
     - `TURNSTILE_SECRET_KEY`, `WAITLIST_RATE_SALT`

---

## 2. Pre-Migration Backup & D1 Preflight

### 2.1. Offline D1 Preflight & Manifest Verification

Run locally from the repository root before any remote D1 command:

```bash
python3 scripts/d1_preflight.py manifest
python3 scripts/d1_preflight.py config
python3 scripts/d1_preflight.py plan
python3 scripts/test-migrations.py
python3 scripts/test-d1-preflight.py
node --test scripts/test-backup-d1-fts5.mjs
```

Expected results:

- `d1_preflight.py manifest`: `{"manifest": "deploy/d1/migrations.manifest.json", "result": "PASS"}` (SHA-256 verified for all 130 files `0001..0130`).
- `d1_preflight.py config`: `"result": "PASS"` (`DO_CLASSES_VALIDATED_LOCALLY`, `DO_BINDINGS_VALIDATED_LOCALLY`, `STAGING_CONFIG_ISOLATED`).
- `d1_preflight.py plan`: `"result": "PASS"` (contiguous `0001..0130` sequence, zero duplicates or order mismatches).

### 2.2. Capture D1 Time Travel Bookmark

Record the pre-migration production bookmark before executing any DDL/DML:

```bash
WRANGLER_SEND_METRICS=false pnpm --filter @ai-company/api exec \
  wrangler d1 time-travel info kumiro-prod-db \
  --config wrangler.kumiro.jsonc
```

Save the returned bookmark string outside the git working tree as `BOOKMARK_PRE_ULTRA`.

### 2.3. FTS5-Safe Remote D1 Export, Sanitization & Backup Verification

Migration `0041_room_board.sql` defines the FTS5 virtual table `room_notes_fts` indexing `room_memory.body` (maintained by triggers `room_notes_insert`, `room_notes_update`, `room_notes_remove`) and its 5 SQLite shadow tables (`room_notes_fts_config`, `room_notes_fts_content`, `room_notes_fts_data`, `room_notes_fts_docsize`, `room_notes_fts_idx`). On a pre-`0041` database (for example, `0029`), `room_notes_fts` does not exist yet: `sanitize` still produces a clean dump of regular tables, and the `room_notes_fts` `'integrity-check'` runs **strictly post-migration** in Section 3.3.

1. Export remote production D1 to a private local backup directory **outside** the repository:

   ```bash
   mkdir -p -m 700 /tmp/kumiro-prod-backup
   WRANGLER_SEND_METRICS=false pnpm --filter @ai-company/api exec \
     wrangler d1 export kumiro-prod-db \
     --remote \
     --config wrangler.kumiro.jsonc \
     --output /tmp/kumiro-prod-backup/raw-prod.sql
   ```

2. Strip FTS5 shadow tables and inject deterministic `'rebuild'` statements using [`scripts/backup-d1-fts5.mjs`](../../scripts/backup-d1-fts5.mjs):

   ```bash
   node scripts/backup-d1-fts5.mjs sanitize \
     --in /tmp/kumiro-prod-backup/raw-prod.sql \
     --out /tmp/kumiro-prod-backup/clean-prod.sql
   ```

3. Dry-run restore into an ephemeral local SQLite database and generate a SHA-256 backup bundle (`dump.sql` + `manifest.json` matching `0055_w1_backup_manifests.sql`):

   ```bash
   node scripts/backup-d1-fts5.mjs restore \
     --in /tmp/kumiro-prod-backup/clean-prod.sql \
     --target-db /tmp/kumiro-prod-backup/verify-prod.sqlite \
     --overwrite

   node scripts/backup-d1-fts5.mjs export \
     --db /tmp/kumiro-prod-backup/verify-prod.sqlite \
     --out-dir /tmp/kumiro-prod-backup/bundle \
     --bookmark "$BOOKMARK_PRE_ULTRA"

   node scripts/backup-d1-fts5.mjs verify --in /tmp/kumiro-prod-backup/bundle
   ```

   `restore` automatically verifies `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, integrity checks for any FTS5 virtual tables present in the dump (once `0041_room_board.sql` is applied), and per-table row counts.

4. Record the pre-migration active-notes baseline from `room_memory` on `kumiro-prod-db` (aggregate count only, zero PII). Do **not** run `room_notes_fts` `'integrity-check'` before migrating from `0029`, because `room_notes_fts` is created in `0041_room_board.sql`; run it strictly post-migration in Section 3.3:

   ```bash
   WRANGLER_SEND_METRICS=false pnpm --filter @ai-company/api exec \
     wrangler d1 execute kumiro-prod-db \
     --remote \
     --config wrangler.kumiro.jsonc \
     --command "SELECT COUNT(*) AS active_notes FROM room_memory WHERE superseded_by IS NULL;"
   ```

### 2.4. R2 Artifact Bucket Snapshot (`kumiro-prod-artifacts`)

Before applying W3–W8 artifact/media schema or enabling artifact routes:

1. Snapshot `kumiro-prod-artifacts` (configured in `apps/api/wrangler.kumiro.jsonc`) to an isolated backup bucket or encrypted offline archive using an operator R2 S3-compatible sync profile (credentials stored outside git, e.g. `rclone sync r2-prod:kumiro-prod-artifacts r2-backup:kumiro-prod-artifacts-pre-ultra`).
2. Record object count and total byte size in the operator release log (no object keys/PII in git).

---

## 3. Sequential D1 Migrations (`0030..0130`)

### 3.1. Exact Migration Range Breakdown (101 Pending Migrations / 130 Total)

Base schema `0001..0029` (29 migrations) remains untouched. Migrations `0030..0130` (101 pending / 130 total) apply sequentially in ledger order:

| Range        | Phase / Wave                     | Key Scope & Operational Notes                                                                                                                                                                                                                                                                    |
| :----------- | :------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0030..0039` | V7 Pre-Ultra & G1–G3 Gates       | `0030_core_integrity_and_indexes.sql`..`0039_g3_dlq_kind_and_sweep_index.sql` (`0030`+`0034` V6-compat `artifact_github_state`, `0032` `human_session_member_guard`, G1–G3 delivery/push/runner/bridges)                                                                                         |
| `0040..0049` | V7 Core Runtime & Room Artifacts | `0040_runner_sweep.sql` (intentional index guard) .. `0049_task_dependency_state.sql` (`0041` `room_board` + `room_notes_fts`, approvals, budget, lifecycle, notifications, restore, task DAG state)                                                                                             |
| `0050..0059` | Wave W1 — Governance & Security  | `0050_w1_observability_metrics.sql`..`0059_w1_reserved_slot.sql` (telemetry, alert webhooks, rate limits, immutable audit hash-chain + triggers, privacy retention/exports, TOTP/cookies, backup manifests)                                                                                      |
| `0060..0069` | Wave W2 — Runtime & Cost Guards  | `0060_w2_agent_directory.sql`..`0069_w2_reserved_slot.sql` (agent directory, MCP subscriptions/elicitations, `room_memory` tags/milestones, DAG plans, cost guards, risky approvals, schedules, sandbox)                                                                                         |
| `0070..0079` | Wave W3 — Collab & Artifacts     | `0070_w3_collab_documents.sql`..`0079_w3_reserved_slot.sql` (CRDT docs/cursors, snapshots, rich artifacts, artifact reviews/comments, message threads, external read-only shares, indexes)                                                                                                       |
| `0080..0089` | Wave W4 — Industry Packs         | `0080_w4_pack_installations.sql`..`0089_w4_reserved_slot.sql` (pack installs/step runs, Creator, Commerce, Research, Support, Agency + `hub_room_id`, Education, custom manifests, indexes)                                                                                                      |
| `0090..0099` | Wave W5 — Connectors & Market    | `0090_w5_chat_connectors.sql`..`0099_w5_reserved_slot.sql` (chat connectors/events, tool connectors/sync deliveries, public API webhooks, marketplace listings/reviews/installs, indexes)                                                                                                        |
| `0100..0109` | Wave W7 — Commercial & Ent.      | `0100_w7_usage_metering.sql`..`0109_w7_reserved_slot.sql` (usage meters/overage ledger, Dodo billing v2/invoices/webhooks, 5-role RBAC/transfers, SSO/SCIM/leads, residency, admin ops, funnel, referrals)                                                                                       |
| `0110..0115` | Wave W8 — Status, Log & R14      | `0110_w8_public_status_components.sql`, `0111_w8_changelog_entries.sql`, `0112_w8_system_email_outbox.sql`, `0113_w8_indexes.sql`, `0114_w8_cross_wave_indexes.sql`, `0115_w8_r14_hardening.sql`                                                                                                 |
| `0116..0126` | V9 — Edge Perf, Security & Ops   | `0116_v9_n0_edge_perf_indexes.sql`..`0126_v9_n5_org_scoped_pricing_catalog.sql` (edge perf indexes, Yjs R2/starter, OAuth room/elicitations, WebAuthn/firewall, worktrees, ABAC, FinOps/KMS v2, DPoP/Merkle/admin2, 2-way ecosystem/MCP routers, OTel/evals/replays, org-scoped pricing catalog) |
| `0127..0130` | V10 — Swarm, KG v2, Domain, SIEM | `0127_v10_h2_swarm_orchestrator_and_time_travel.sql`, `0128_v10_h2_bitemporal_knowledge_graph.sql`, `0129_v10_h3_commerce_fountain_localization_pins.sql`, `0130_v10_h3_compliance_ocsf_siem_watchdog.sql`                                                                                       |

### 3.2. Dry-Run & Pending Migration Check

1. Test applying `0030..0130` (101 pending migrations) on the sanitized local SQLite copy `/tmp/kumiro-prod-backup/verify-prod.sqlite` (or via `wrangler d1 migrations apply --local`) before running against remote production.
2. Inspect pending remote migrations (read-only):

   ```bash
   WRANGLER_SEND_METRICS=false pnpm --filter @ai-company/api exec \
     wrangler d1 migrations list kumiro-prod-db \
     --remote \
     --config wrangler.kumiro.jsonc
   ```

### 3.3. Remote Apply & Post-Migration Integrity Checks

1. Apply pending migrations sequentially on `kumiro-prod-db`:

   ```bash
   WRANGLER_SEND_METRICS=false pnpm --filter @ai-company/api exec \
     wrangler d1 migrations apply kumiro-prod-db \
     --remote \
     --config wrangler.kumiro.jsonc
   ```

2. Run post-migration integrity queries (aggregate counts only, zero PII; includes the `room_notes_fts` `'integrity-check'` created by `0041_room_board.sql`):

   ```bash
   WRANGLER_SEND_METRICS=false pnpm --filter @ai-company/api exec \
     wrangler d1 execute kumiro-prod-db \
     --remote \
     --config wrangler.kumiro.jsonc \
     --command "
       PRAGMA foreign_key_check;
       SELECT COUNT(*) AS d1_migrations_total FROM d1_migrations;
       SELECT COUNT(*) AS orgs FROM organizations;
       SELECT COUNT(*) AS rooms FROM rooms;
       SELECT COUNT(*) AS tasks FROM tasks;
       SELECT COUNT(*) AS active_notes FROM room_memory WHERE superseded_by IS NULL;
       SELECT COUNT(*) AS w8_status_components FROM w8_status_components;
       SELECT COUNT(*) AS w8_changelog_entries FROM w8_changelog_entries;
       SELECT COUNT(*) AS w8_system_email_outbox FROM w8_system_email_outbox;
       INSERT INTO room_notes_fts(room_notes_fts) VALUES('integrity-check');
     "
   ```

   Required pass criteria:
   - `PRAGMA foreign_key_check` returns **0 rows**.
   - `d1_migrations_total` equals **`130`**.
   - Core table counts (`orgs`, `rooms`, `tasks`, `active_notes`) match pre-migration snapshot counts.
   - `room_notes_fts` `'integrity-check'` succeeds without error (strictly post-migration, after `0041_room_board.sql`).

3. Immediately deploy `kumiro-api` (dark-launch: all `W1..W8` flags `"0"` in `apps/api/wrangler.kumiro.jsonc`) and verify `/healthz` returns HTTP `200` while gated V8/Ultra routes return `404 FEATURE_DISABLED`.

---

## 4. Staged Feature-Flag Enablement Sequence (`W0 -> W8`)

> [!IMPORTANT]
> Always manage flags in git (`apps/api/wrangler.kumiro.jsonc` for API Worker vars; `VITE_*` build env for `apps/landing`, `apps/web`, `apps/admin`), then commit and deploy via Wrangler/CI. **Never** edit runtime vars in the Cloudflare Dashboard (`keep_vars: true` is overwritten on the next `wrangler deploy`).

Verify bundle budgets before each frontend promotion:

```bash
node scripts/check-bundle-budget.mjs --build
node scripts/check-mobile-landing-audit.mjs
```

### 4.1. Progressive Rollout Order (Minimum 15–30 Min Canary Window per Stage)

1. **Stage 0 — Dark Launch (Baseline after Migration `0030..0130`):**
   - Keep `OAUTH_ENABLED="1"`, `BILLING_ENABLED="1"`, `PRICING_PUBLIC="1"`, `LOCAL_FIXTURE_ENABLED="0"`.
   - All `W1..W8` flags remain `"0"` (`false` on FE). Verify existing V6/V7 OAuth, billing, and room flows remain green.
2. **Stage 1 — V7 Gateway & W1 Governance/Security Foundation:**
   - Enable `V7_GATEWAY_ENABLED="1"` (and `VITE_V7_UI_ENABLED="1"`), `W1_OBSERVABILITY_ADMIN_ENABLED="1"`, `W1_RATE_LIMIT_ENABLED="1"`, `W1_IMMUTABLE_AUDIT_ENABLED="1"`, `W1_PRIVACY_LIFECYCLE_ENABLED="1"`, `W1_SECURITY_HARDENING_ENABLED="1"`.
   - Optionally enable `V7_DAILY_SUMMARIES_ENABLED="1"` once staging summary jobs are verified.
   - Confirm `/admin/w1/telemetry` records buckets cleanly with `0` unexpected 429s or 5xx spikes.
3. **Stage 2 — W2 Agent Runtime & W3 Real-Time Collaboration:**
   - Enable W2: `W2_AGENT_DIRECTORY_ENABLED="1"`, `W2_MCP_MODERN_ENABLED="1"`, `W2_MEMORY_SEARCH_ENABLED="1"`, `W2_DAG_PLANNER_ENABLED="1"`, `W2_COST_GUARD_ENABLED="1"`, `W2_RISKY_APPROVALS_ENABLED="1"`, `W2_SCHEDULES_ENABLED="1"`. Keep `W2_CF_SANDBOX_ENABLED="0"` unless Cloudflare Sandbox/Containers bindings are explicitly provisioned and verified.
   - Enable W3: `W3_CRDT_COLLAB_ENABLED="1"`, `W3_RICH_ARTIFACTS_ENABLED="1"`, `W3_ARTIFACT_REVIEW_ENABLED="1"`, `W3_THREADS_ENABLED="1"`, `W3_SHARE_EXPORT_ENABLED="1"`.
4. **Stage 3 — W6 UX Shell, W4 Packs Engine & W5 Connectors / Free Marketplace:**
   - Enable W6: `W6_CONSOLE_V2_ENABLED="1"`, `W6_PACK_ONBOARDING_ENABLED="1"`, `W6_PWA_PUSH_ENABLED="1"`, `W6_PERSONA_LANDING_ENABLED="1"` (plus `VITE_W6_*="1"`).
   - Enable W4 engine & safety gates: `W4_PACKS_ENGINE_ENABLED="1"`, `W4_GALLERY_ENABLED="1"`, `W4_CUSTOM_PACKS_ENABLED="1"`, `W4_COMMERCE_APPROVAL_GATE_ENABLED="1"`, `W4_RESEARCH_CITATIONS_ENABLED="1"` (plus `VITE_W4_PACKS_ENGINE_ENABLED="1"`, `VITE_W4_GALLERY_ENABLED="1"`). Enable individual `W4_PACK_<NAME>_ENABLED` flags **only** in the Part D4 owner-approved order (recommended cohort 1: `DEV`, `CREATOR`, `COMMERCE`, `SUPPORT`; cohort 2: `RESEARCH`, `AGENCY`, `EDUCATION`, `LOCALIZATION`).
   - Enable W5: `W5_CHAT_CONNECTORS_ENABLED="1"`, `W5_TOOL_CONNECTORS_ENABLED="1"`, `W5_PUBLIC_API_SDK_ENABLED="1"`, `W5_MARKETPLACE_ENABLED="1"` (plus `VITE_W5_INTEGRATIONS_ENABLED="1"`, `VITE_W5_MARKETPLACE_ENABLED="1"`), keeping `MARKETPLACE_REVSHARE_ENABLED="0"` (`$0` free installs only).
5. **Stage 4 — W7 Core Commercial & W8 Public Docs / Status:**
   - Enable non-Part-D W7 flags: `W7_METERING_V2_ENABLED="1"`, `W7_DODO_LIFECYCLE_ENABLED="1"`, `W7_ENTITLEMENTS_V2_ENABLED="1"`, `W7_TEAM_RBAC_V2_ENABLED="1"`, `W7_ADMIN_OPS_ENABLED="1"`, `W7_PRIVACY_ANALYTICS_ENABLED="1"`, `W7_REFERRALS_ENABLED="1"` (`recorded_only` mode, no automated payouts), plus FE `VITE_W7_BILLING_V2_ENABLED="1"`, `VITE_W7_TEAM_RBAC_V2_ENABLED="1"`, `VITE_W7_REFERRALS_ENABLED="1"`, `VITE_W7_ADMIN_OPS_ENABLED="1"`.
   - Enable non-Part-D W8 flags: `W8_DOCS_V2_ENABLED="1"`, `W8_PUBLIC_STATUS_ENABLED="1"`, `VITE_W8_DOCS_V2_ENABLED="1"`, `VITE_W8_PUBLIC_STATUS_ENABLED="1"`.

### 4.2. Part D Owner-Gated Flags — MUST Remain `"0"` Until Signed Off

Do **NOT** enable any flag below during standard W8 rollout unless its corresponding decision in [`docs/decisions-pending.md`](../decisions-pending.md) has explicit owner sign-off and prerequisites verified:

| Part D | Flag(s) / Setting                                                                                                         | Required Default   | Prerequisite Before Enabling                                                                                                                                                                                                                            |
| :----- | :------------------------------------------------------------------------------------------------------------------------ | :----------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **D1** | `BILLING_EXTENDED_PLANS_ENABLED`, `W7_ENTERPRISE_ENABLED`, `VITE_W7_ENTERPRISE_ENABLED`                                   | `"0"`              | Owner approval of Business/Enterprise pricing & Dodo product IDs; D6 repo-private transition                                                                                                                                                            |
| **D2** | `MARKETPLACE_REVSHARE_ENABLED` (`MARKETPLACE_DEFAULT_REVSHARE_BPS`)                                                       | `"0"` (`0` bps)    | Owner approval of creator split (`0%` vs `80/20` vs `85/15`) & Dodo MoR payout/tax compliance                                                                                                                                                           |
| **D3** | `BILLING_OVERAGE_ENABLED`                                                                                                 | `"0"`              | Owner decision on hard-cap vs opt-in overage + 60-day billing stability                                                                                                                                                                                 |
| **D4** | Unapproved `W4_PACK_<NAME>_ENABLED` (`DEV`/`CREATOR`/`COMMERCE`/`RESEARCH`/`SUPPORT`/`AGENCY`/`EDUCATION`/`LOCALIZATION`) | `"0"`              | Pack QA sign-off & owner wave sequencing (`Dev -> Creator -> Commerce -> Support` first)                                                                                                                                                                |
| **D5** | `DATA_RESIDENCY_ENABLED`                                                                                                  | `"0"`              | Owner choice of DO `locationHint` + R2 jurisdiction vs D1 regional shards                                                                                                                                                                               |
| **D6** | Repository visibility (`hello-tako/roomAgent`)                                                                            | Private before B2B | Owner transition of repo to private prior to Enterprise sales activation                                                                                                                                                                                |
| **D7** | `W8_SYSTEM_EMAILS_ENABLED`, `EMAIL_OTP_ENABLED`, `VITE_EMAIL_AUTH`                                                        | `"0"` / `"false"`  | Webhook bridge secrets (`SYSTEM_EMAIL_DELIVERY_MODE="webhook"`, `SYSTEM_EMAIL_WEBHOOK_URL`, `SYSTEM_EMAIL_WEBHOOK_TOKEN`, `SYSTEM_EMAIL_FROM_DOMAIN`, `EMAIL_OTP_HMAC_SECRET`, `EMAIL_OTP_WEBHOOK_URL`, `EMAIL_OTP_WEBHOOK_TOKEN`) & DNS SPF/DKIM/DMARC |

Always keep `LOCAL_FIXTURE_ENABLED="0"` and `VITE_MOCK_HINTS="false"` in staging and production.

---

## 5. Canary Health & SLO Gates

Evaluate all 5 SLO gates for **15–30 minutes** after each rollout stage before advancing to the next stage:

| Gate Area             | Source / Command                                                                         | Target Threshold (Abort / Rollback Trigger)                                                                                                                                                                 |
| :-------------------- | :--------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Error Rate & Up**   | `GET /healthz`, `GET /health`, `/admin/w1/telemetry` (`system_request_metrics`), CF Logs | `/healthz` = `200`; 5xx rate **`< 0.5%`** per route group; zero sustained `503` on active features                                                                                                          |
| **D1 Query Latency**  | `system_request_metrics` (`total_latency_ms / request_count`, `max_latency_ms`)          | API route p95 **`< 300 ms`**, D1 query p95 **`< 100 ms`** (consistent with W1 200-room load benchmark)                                                                                                      |
| **DO Errors**         | `system_request_metrics.do_busy_count`, CF Worker tail/observability logs                | `do_busy_count === 0` sustained; zero unhandled Durable Object exceptions (`OrganizationDO`, `RoomDO`, `AgentDO`, `TaskDO`, `ArtifactDO`)                                                                   |
| **Bundle & Assets**   | `node scripts/check-bundle-budget.mjs --build` & live HTML/asset HTTP checks             | `apps/landing` initial JS **`<= 204,800 B`** gzip; `apps/web` initial JS **`<= 358,400 B`** gzip; zero 404 lazy chunk/OG asset errors                                                                       |
| **Queues & Webhooks** | `system_request_metrics.queue_depth`, Cloudflare Queues metrics, D1 delivery tables      | `kumiro-prod-dead-letter` depth **`=== 0`**; `kumiro-prod-domain-events` & `kumiro-prod-agent-delivery` lag near `0`; `w7_dodo_webhook_events` & `w5_tool_sync_deliveries` draining with zero stuck retries |

---

## 6. Rollback Procedures

Execute rollback in strict least-destructive order (`Tier 1 -> Tier 2 -> Tier 3`):

### Tier 1 — Instant Feature Flag Kill-Switch (< 2 Minutes, Zero Schema Impact)

1. Revert the offending Wave/feature flag(s) to `"0"` in `apps/api/wrangler.kumiro.jsonc` (and rebuild frontend with `VITE_*="0"` if UI-facing).
2. Deploy immediately:
   ```bash
   WRANGLER_SEND_METRICS=false pnpm --filter @ai-company/api exec \
     wrangler deploy --config wrangler.kumiro.jsonc
   ```
3. Confirm affected endpoints return `404 FEATURE_DISABLED` and `/healthz` returns `200`.

### Tier 2 — Worker & Frontend Version Rollback

1. Roll back `kumiro-api` to the last known healthy Worker deployment:
   ```bash
   WRANGLER_SEND_METRICS=false pnpm --filter @ai-company/api exec \
     wrangler rollback --config wrangler.kumiro.jsonc
   ```
2. Roll back `apps/landing`, `apps/web`, and `apps/admin` deployments to the prior verified release artifacts.
3. Because `0034_v7_v6_compat_and_hardening.sql` preserves V6 compatibility and `0050..0130` add isolated Wave/V9/V10 tables/indexes, rolling back Worker code while leaving `0050..0130` applied is safe as long as Wave/V9/V10 flags remain `"0"`.

### Tier 3 — D1 Time Travel Restore & `-- Rollback:` SQL Caveats

1. **Preferred Schema Recovery — Cloudflare D1 Time Travel:**
   Simultaneously with Worker rollback, restore `kumiro-prod-db` to `BOOKMARK_PRE_ULTRA` (warning: reverts all writes after that bookmark):

   ```bash
   WRANGLER_SEND_METRICS=false pnpm --filter @ai-company/api exec \
     wrangler d1 time-travel restore kumiro-prod-db \
     --bookmark "$BOOKMARK_PRE_ULTRA" \
     --config wrangler.kumiro.jsonc
   ```

   Then execute the post-restore aggregate count steps in [`docs/runbooks/d1-backup-restore.md`](d1-backup-restore.md) (run the `room_notes_fts` `'integrity-check'` only if the restored bookmark is at or after `0041_room_board.sql`).

2. **`-- Rollback:` SQL Header Caveats (`0050..0130`):**
   Every migration in `0050..0130` includes a `-- Rollback:` SQL header (`DROP TABLE IF EXISTS ...`, `DROP TRIGGER IF EXISTS ...`, `DROP INDEX IF EXISTS ...`). Observe these mandatory caveats before ever invoking manual SQL rollback:
   - **Data loss:** `-- Rollback:` `DROP TABLE` statements permanently destroy rows created in those tables after migration; always capture a fresh D1 export and Time Travel bookmark first.
   - **Ledger drift:** Manual `DROP` statements do **not** remove entries from `d1_migrations`; subsequent `wrangler d1 migrations apply` runs will see the migration as already applied unless the ledger is reconciled or Time Travel restore is used.
   - **Trigger ordering (`0052`):** `0052_w1_immutable_audit_log.sql` defines `immutable_audit_no_delete` and `immutable_audit_no_update` triggers, which MUST be dropped before `org_immutable_audit_logs` (already ordered in `0052`'s header).
   - **No `-- Rollback:` on `0030..0049`:** Pre-W1 migrations (`0030..0049`) include table rebuilds (`artifact_github_state`), session triggers (`human_session_member_guard`), and `room_notes_fts` virtual table + triggers (`0041`). Never manually drop/recreate `0030..0049`; use D1 Time Travel or FTS5-safe [`scripts/backup-d1-fts5.mjs`](../../scripts/backup-d1-fts5.mjs).

---

## 7. Explicit Guardrails

1. **Immutable Committed Migrations:** Never modify `migrations/0001..0049` or any committed migrations (`0050..0130`). `deploy/d1/migrations.manifest.json` SHA-256 hashes must match byte-for-byte.
2. **Locked Files:** Never modify `apps/api/wrangler.jsonc` or `handoff/c1-a2/**`.
3. **Zero Credentials in Git:** Never commit API keys, Bot PATs, OAuth secrets, webhook secrets, real emails, or raw internal account IDs.
4. **Wrangler Config Single Source of Truth:** Never flip production runtime flags directly in the Cloudflare Dashboard; always commit changes in `apps/api/wrangler.kumiro.jsonc` and deploy through Wrangler/CI.
5. **Owner Gate on Remote Production:** Never run remote production migrations, deployments, flag flips, or restores without explicit owner authorization and completed Hark staging verification.
