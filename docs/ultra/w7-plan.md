# Wave W7 Implementation Plan: Monetization, Team, Enterprise & Growth (`0100..0109`)

- **Branch:** `ultra/w7-integration` (stacked on `ultra/w5-integration` @ `3e7c64f`)
- **Migrations:** `0100..0109` (`0001..0099` untouched byte-for-byte; `-- Rollback:` header in every migration; verified with `W7PopulatedDatabaseMigrationTests` & `d1_preflight.py`)
- **Public Pricing Guardrail:** Public `/pricing` and `/billing/plans` remain strictly `Free`, `Pro` (`$8/mo` or `$80/yr`), `Team` (`$20/seat/mo` or `$200/seat/yr`), 14-day trial, 100% 14-day refund, USD, Dodo. No unapproved commercial tiers appear publicly while Part D flags are `"0"`.
- **Default-OFF Flags (`"0"`):**
  - Backend: `W7_METERING_V2_ENABLED`, `BILLING_OVERAGE_ENABLED` (D3), `W7_DODO_LIFECYCLE_ENABLED`, `W7_ENTITLEMENTS_V2_ENABLED`, `W7_TEAM_RBAC_V2_ENABLED`, `BILLING_EXTENDED_PLANS_ENABLED` (D1), `W7_ENTERPRISE_ENABLED` (D1), `DATA_RESIDENCY_ENABLED` (D5), `W7_ADMIN_OPS_ENABLED`, `W7_PRIVACY_ANALYTICS_ENABLED`, `W7_REFERRALS_ENABLED`
  - Frontend: `VITE_W7_BILLING_V2_ENABLED`, `VITE_W7_TEAM_RBAC_V2_ENABLED`, `VITE_W7_ENTERPRISE_ENABLED`, `VITE_W7_REFERRALS_ENABLED`, `VITE_W7_ADMIN_OPS_ENABLED` (default `"0"`)

## 1. Scope (`W7-1..W7-8`)

- **W7-1 Usage Metering & Overage Prep (`apps/api/src/w7-metering-billing.ts`):**
  - Meter tracking & live D1 aggregation (`agent_messages`, `tasks_completed`, `runner_minutes`, `storage_bytes`, `packs_installed`, `integrations_active`) per `(org_id, period_ym)`.
  - Configurable overage ledger gated behind `BILLING_OVERAGE_ENABLED` (`"0"` default -> zero overage charges).
- **W7-2 Complete Dodo Billing Lifecycle (`apps/api/src/w7-metering-billing.ts`):**
  - `/orgs/:orgId/billing/v2/*` & HMAC-verified idempotent `/billing/v2/webhook`: 14-day trial -> paid conversion -> upgrade/downgrade (`pro` <-> `team`, plus `BILLING_EXTENDED_PLANS_ENABLED` configurable specs) -> monthly/yearly switch -> seat quantity adjustments -> invoices -> payment failure dunning (`payment_failed` -> grace window & retries) -> cancellation -> 14-day 100% refund (`<= 14 days` eligible, `> 14 days` `409 REFUND_WINDOW_EXPIRED`).
  - Full simulated Dodo test-mode lifecycle E2E test verifying exact invoice amounts and state transitions end-to-end.
- **W7-3 Server-Side Entitlements (`apps/api/src/w7-metering-billing.ts`):**
  - Checks active rooms, agents, history retention days, installed Packs, and active integrations; returns structured `UPGRADE_REQUIRED` responses on new resource creation while **never interrupting in-flight running tasks/step runs**.
- **W7-4 Team & Organization RBAC (`apps/api/src/w7-team-enterprise-growth.ts`):**
  - 5 roles (`owner`, `admin`, `member`, `guest`, `billing` — with `billing` limited to billing/invoices and `guest` scoped to invited rooms), user groups CRUD, and atomic 2-step ownership transfer (`initiate` -> `accept`).
- **W7-5 Enterprise Suite (Flag-Gated, Part D1/D5):**
  - OIDC/SAML SSO config & verified assertions, SCIM v2 (`/v1/scim/v2/Users` bearer-hashed provisioning/deprovisioning), scheduled audit exports (`daily|weekly|monthly` `csv|jsonl`), DO `locationHint` & R2 prefix residency (`DATA_RESIDENCY_ENABLED`), and `/v1/enterprise/contact-sales` lead intake (email hashed; zero PII leaks).
- **W7-6 Internal Admin Ops (`apps/api/src/w7-team-enterprise-growth.ts` & `apps/admin/src/`):**
  - `/admin/w7/*` guarded by `verifyPlatformAdmin`: org lookup (plan, meters, invoices, lock), record-only manual refund notes (explicitly noting real funds execute in Dodo), and abuse lock/unlock.
  - Preserves all 5 existing `apps/admin/e2e/access.spec.ts` browser flows (zero background fetches on existing admin pages).
- **W7-7 First-Party Privacy Analytics:**
  - `POST /v1/analytics/funnel` & `GET /admin/w7/analytics/funnel` storing hashed org buckets + stage (`signup`, `activated`, `room_created`, `agent_connected`, `trial_started`, `paid_converted`) + day bucket in D1 (zero third-party trackers or PII).
- **W7-8 Referrals & Affiliates:**
  - Code creation, referral attribution (`signed_up -> activated -> paid`), and report export with `payout_status = 'recorded_only'` (never auto-paying).

## 2. File Ownership Split

- **Subagent 1 (`W7-Metering-Billing`):** `apps/api/src/w7-metering-billing.ts`, `apps/api/test/w7-billing-lifecycle.test.ts`.
- **Subagent 2 (`W7-Team-Enterprise-Growth`):** `apps/api/src/w7-team-enterprise-growth.ts`, `apps/api/test/w7-team-enterprise-growth.test.ts`.
- **Subagent 3 (`W7-Console-and-Admin-UI`):** `apps/web/src/api/w7.ts`, `apps/web/src/console/W7CommercialPage.tsx`, `apps/web/src/console/ConsoleRoutes.tsx`, `apps/web/src/console/ConsoleLayout.tsx`, `apps/web/src/shared/i18n.tsx`, `apps/web/src/test/w7-commercial.test.tsx`, `apps/web/e2e/w7-commercial.spec.ts`, `apps/web/playwright.v8.config.ts`, `apps/admin/src/model.ts`, `apps/admin/src/views.tsx`, `apps/admin/src/admin.test.tsx`.
- **Coordinator:** Migrations `0100..0109` + manifest + `scripts/test-migrations.py`, wire W7 routes & `isUltraOwnedV1Path` in `apps/api/src/index.ts`, run Reviewer + full 9-Point Self-Check Gate.
