# UI V1 & SaaS Expansion — Deferred API Requests

Per the strict UI file boundary rules, no backend routes (`apps/api/**`, `durable-objects/**`, `packages/**`) were modified. Where the UI V1 or SaaS completeness screens surface capabilities not yet exposed by the existing control-plane API, the UI degrades gracefully with transparent status notices.

The following additive API enhancements are requested for follow-up backend cycles:

1. **Structured `target_paths` on `POST /orgs/:orgId/tasks`**
   - _Current behavior_: Create Task accepts `title`, `objective`, `room_id`, `assignee_id`. UI appends optional target paths cleanly to `objective`.
   - _Requested_: Optional `target_paths?: string[]` stored on the task record and surfaced on `TaskListItem` / `TaskDetailResponse`.

2. **GitHub PR branch name & per-file diff line counts on `GET /orgs/:orgId/tasks/:taskId`**
   - _Current behavior_: `TaskDetailResponse.artifacts[]` exposes `github_repo_full_name`, `github_pr_number`, `github_head_sha`, `github_ci_state`, `github_review_state`, `github_mergeable`, `github_lease_check`, and `github_violation_paths_json`.
   - _Requested_: Add `github_head_ref: string | null` and optional `changed_files: Array<{ path: string; additions: number; deletions: number }>` to PR artifact metadata.

3. **CI summary & primary PR number on `GET /orgs/:orgId/tasks` (`TaskListItem`)**
   - _Current behavior_: Kanban cards only have `TaskListItem` fields, so CI badges are only available after opening task detail.
   - _Requested_: Include optional `latest_ci_state?: "pending" | "success" | "failure" | "unknown" | null` and `pr_number?: number | null` on `TaskListItem`.

4. **Task priority metadata (optional)**
   - _Current behavior_: Omitted cleanly on Kanban cards rather than fabricated.
   - _Requested_: Optional `priority?: "low" | "medium" | "high" | "urgent"`.

5. **Self-Serve SaaS Auth & Password Recovery (`/login`, `/signup`, `/forgot-password`)**
   - _Current behavior_: Human sign-in uses Cloudflare Access SSO (`GET /access/organizations` + `POST /orgs/:orgId/human-sessions`) or Local Fixture bootstrap (`POST /local/product-fixture`).
   - _Requested_: Optional email/password or magic-link endpoints (`POST /auth/signup`, `POST /auth/login`, `POST /auth/forgot-password`, `POST /auth/reset-password`) for teams running outside Cloudflare Access.

6. **Org-Wide Audit Log Export & Webhook Subscriptions (`/admin` & `/settings`)**
   - _Current behavior_: Admin Governance streams per-room events via `GET /orgs/:orgId/rooms/:roomId/events`.
   - _Requested_: `GET /orgs/:orgId/audit-events?cursor=...&format=json|csv` and `GET/PUT /orgs/:orgId/webhooks` for Slack/Discord/PagerDuty alerts.

7. **Editable Org Merge-Gate Policies & Subscription Billing (`/admin` Billing & `/settings` GitHub Policy)**
   - _Current behavior_: Hardened merge-gate defaults are displayed read-only and live quota counts are computed from active rooms/employees/leases.
   - _Requested_: `GET/PATCH /orgs/:orgId/policy` and `GET /orgs/:orgId/billing` + `POST /orgs/:orgId/billing/portal` for Stripe checkout & invoice history.

For UI-only changes, classify all changed paths (including task, room, and agent Durable Objects) with
`git diff --name-only -z BASE...HEAD | xargs -0 node scripts/check-backend-scope.mjs`.
A nonzero exit indicates a backend path. Check the frontend allowlist separately.
