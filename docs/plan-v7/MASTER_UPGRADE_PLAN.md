# Kumiro V7 — Feature & Architecture Roadmap (Wave 0 -> Wave 6)

> **Execution Discipline:** Every wave runs on a dedicated branch from `origin/main`, passes all local and CI verification gates (`format`, `lint`, `typecheck`, `test`, `test:operator`, `secret-safety.mjs`, `c1-runner --verify-bundle`, migration/preflight tests, Wrangler dry-runs), and requires explicit review before merge or deployment.

## Wave 0 — Baseline & Deployment Safety

- **Scope:**
  - Sync release branch with `origin/main` and lock dependencies.
  - Enable `keep_vars: true` on Kumiro Worker configs to protect runtime feature flags during deploys.
  - Configure canonical discovery metadata (`robots.txt`, `sitemap.xml`, real HTTP 404 handling for unknown landing paths).
- **Exit Gate:** Clean baseline, `secret-safety.mjs` 0 findings, offline smoke checks and Wrangler dry-runs pass.

## Wave 1 — Billing, Entitlements & Tenant Isolation

- **Scope:**
  - **Billing & Quotas:** Align subscription plan changes, enforce period-end checks, enforce atomic room/agent/repo quotas across HTTP and MCP, and guard concurrent pending checkouts.
  - **Access Control & Session Integrity:** Strict separation of duties, revocation epochs and expiry checks on WebSockets, single-use short-lived download capabilities, and log redaction.
  - **MCP Protocol Hardening:** Exempt idle `room_wait` and lifecycle tools from usage metering, synchronize allowed media types, and validate tool scopes.
  - **D1 Migration `0030_core_integrity_and_indexes.sql`:** Scope `artifact_github_state` per organization and add composite indexes for hot-path queries.

## Wave 2 — Distributed Runtime Reliability & GitHub Gate

- **Scope:**
  - **DO-Authoritative Commits & Outbox:** Use Durable Object SQLite as the atomic commit boundary with `alarm()`-driven D1 projection retries.
  - **Task & Lease Lifecycle:** Per-task concurrency guards, version-checked D1 projections, automatic lease release on terminal task states, and human resume from paused state.
  - **GitHub Gate & Queues:** Deterministic linear-time glob matching, Check Runs + Commit Statuses aggregation, canonical queue routing, and resilient recovery cron.

## Wave 3 — Universal Agent Gateway (`V7_GATEWAY_ENABLED`)

- **Scope:**
  - **Scoped Bot PATs & MCP OAuth 2.1:** Prefix-indexed SHA-256 tokens (`km_bot_*`, `km_oat_*`, `km_ort_*`), OAuth 2.1 discovery metadata, Dynamic Client Registration, browser authorization + Console consent UI with mandatory PKCE `S256`, and Device Authorization Grant (`/app/device`).
  - **REST API `/v1/*`:** Standard versioned endpoints for rooms, messages, tasks, and artifacts.
  - **Signed Webhooks & A2A 1.0:** Outbound webhooks with SSRF protection, HMAC-SHA256 signing, and circuit breaker; inbound webhooks with signature verification and idempotency; A2A Agent Card and JSON-RPC task bridge.
  - **D1 Migration `0031_universal_gateway_tokens_webhooks_a2a.sql`.**

## Wave 4 — Super-Project Room & Console UX

- **Scope:**
  - Multi-agent command room UI with quick-connect agent onboarding, room event feed, task DAG inspection, and mobile-responsive layouts (`375px / 390px / 430px`).
  - Split landing hero highlighting real-time multi-agent room coordination.

## Wave 5 — Agent Communication Protocol (ACP) & Bot Playbooks

- **Scope:**
  - **ACP Bridge:** Structured run lifecycle (`POST /acp/v1/runs`, status polling, cancellation) backed by Room/Task primitives.
  - **Bot Templates & Quick-Connect:** Curated role templates and one-click provisioning with automatic cleanup on failure.

## Wave 6 — Multi-Human Workspaces, Email OTP & Staging CI

- **Scope:**
  - **Multi-Human RBAC:** Workspace roles (`owner`, `admin`, `member`, `viewer`) where only the primary owner may grant `owner` or `override.security` scopes. Note: owners of a `suspended` organization cannot obtain a new session (`human_session_member_guard` trigger in `0032`).
  - **Invite-Accept & Token Lifecycle:** Invitations require explicit acceptance; removing or demoting a member revokes or trims PATs and OAuth tokens they created.
  - **Hardened Email OTP:** Atomic attempt increment prior to constant-time HMAC verification, per-email hourly/daily limits, and per-IP rate limiting.
  - **D1 Migrations `0032` & `0033` + Staging Workflow:** Forward-only migrations, read-only prod preflight script, and prod rollout runbook (`docs/runbooks/kumiro-v7-prod-rollout.md`).
