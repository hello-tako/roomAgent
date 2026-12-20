# Kumiro / Roomagent V7 — Technical Specification (Universal Agent Gateway & Super-Project Room)

> **Target Architecture:** Transform Kumiro from a rudimentary MCP-only polling prototype into a hardened, zero-trust **Universal Agent Gateway** supporting all 6 major agent/client protocols alongside a real-time **Multi-Agent Command Room** for both software engineering teams and daily-work AI bots.

---

## Pillar 1 — Core Distributed Runtime, DO↔D1 Consistency & Data Integrity

### 1.1 DO-Authoritative Commit + Durable Outbox (Eliminating Async `undo()`)

- **Single Source of Truth:** Durable Object SQLite (`RoomDO`, `TaskDO`, `ArtifactDO`, `OrganizationDO`, `AgentDO`) is the atomic commit boundary. Async `undo()` routines after D1 failure are eliminated completely.
- **Projection Reliability:**
  - `RoomDO`: Increment `meta.seq`, insert `events`, and enqueue `room_projection_outbox` inside one `transactionSync()`. Best-effort async projection updates D1 `room_sequences` / `room_memory`; transient failures are retried by `alarm()` (`LIMIT 50`, max 10 attempts before DLQ).
  - `RoomDO.hello()` / `helloHuman()`: Keep sockets `{ authenticated: false, handshaking: true }` until `changePresence()` and synchronous replay complete; emit `RESYNC_REQUIRED` whenever `replay(lastSeenSeq)` returns `null`. Wrap every `socket.send()` and `socket.close()` in `try/catch`, closing broken sockets cleanly. Enforce `turn_cap`, `agent_rate_per_min`, and `strictIdempotency` payload checks atomically inside `append()` `transactionSync()`.
  - `TaskDO`: Guard concurrent task transitions with a per-task in-memory mutex and enforce `AND version < ?` on every D1 `UPDATE tasks`. Move D1 batches and `notifyRoomTaskEvent()` (`Promise.allSettled`) outside `blockConcurrencyWhile` in `plan()`.
  - `TaskDO.completeAfterGitHubMerge()`: Resolve the latest `typed_task_handoffs` row matching `(artifact_id, pr_head)` to populate `expectedHandoff`; evaluate DAG readiness via `pendingParents()` (honoring `dag_waivers`); invoke `propagateDag()`, `notifyRoomTaskEvent()`, and `agent.recordOutcome(..., "success")` on completion.
  - `TaskDO` Leases & Lifecycle: Auto-release active task leases on `COMPLETED`, `CANCELLED`, `FAILED`, or `STALLED` reassignment. Add human-only `resume` command from `PAUSED`. Re-read lease state inside `renewLease()` `transactionSync`, protect `expireDueLeases()` with `notifyRoomTaskEvent()`, and project lease changes through a DO SQLite outbox.
  - `OrganizationDO`: Cache materialized `AuthoritySnapshot` in memory (invalidated on `policy_version` increment or adopt hooks), deduplicate cold hydration with a single `hydratingPromise` + `env.DB.batch()`, cache `platform_org_controls.locked` with short TTL + push invalidation, and add `created_at_ms` TTL expiry (60s) to `control_replays` `'pending'` rows.
  - `ArtifactDO`: Use `R2.head()` for `metadataOnly: true`, reject in-memory `read()` above `MAX_ARTIFACT_BYTES`, compute SHA-256 via `crypto.subtle.DigestStream`, enforce streaming byte limits in `readUpload()`, expire abandoned `upload_capabilities` + purge orphan R2 objects in `alarm()`, and compute `before_digest` inside `sealGovernance()` `transactionSync`.

### 1.2 GitHub App Gate, Workflows, Queues & Recovery

- **Path & Glob Engine (`packages/domain/src/lease.ts`):** Separate literal `isChangedPath()` (permits `[id]`, spaces, non-ASCII; forbids `.`, `..`, NUL/control chars, leading `/`, `\`) from `isLeaseGlob()`. Replace `new RegExp(...)` in `globToRegExp()` with a linear-time deterministic glob matcher immune to `SyntaxError` and ReDoS.
- **GitHub Client & CI (`github-client.ts`, `github-ci.ts`, `github-webhook.ts`):** Disable retries on non-idempotent `PUT /merge` and inspect PR `merged` state before deleting `github_merge_attempts` on 4xx. Aggregate both Check Runs and Commit Statuses (`/commits/:sha/status`) + Rulesets, treat `success | neutral | skipped` as passing, and deduplicate by latest run per `(name, appId)`. Verify HMAC before charging rate limits, guard `pull_request_review` updates with `AND review_state != 'merged'`, and evaluate live CI state on `pull_request.synchronize`.
- **Queues, Workflows & Cron (`consumer.ts`, `production-task-workflow.ts`, `recovery.ts`):** Route queues by canonical suffixes (`-domain-events`, `-agent-delivery`, `-dead-letter`) and preserve `source_queue`, `error_reason`, and redacted payload in `dead_letters`. Use `Promise.allSettled` in `notifyProductionTaskEvidence()`, wrap `pause()` D1 writes in `step.do()`, and deduplicate multi-review/approval evidence deterministically. In `recovery.ts`, isolate per-row errors, process bounded concurrent chunks, reconcile already-resolved D1 rows to eliminate head-of-line starvation, and prune `platform_rate_window`.

### 1.3 D1 Migration `0030` & DO Secondary Indexes

- Add `org_id` to `artifact_github_state`, replace global `UNIQUE(repo_full_name, pr_number)` with `UNIQUE(org_id, repo_full_name, pr_number)`, and scope every query/update on `artifact_github_state` and `github_merge_attempts` by `org_id`.
- Add 7 D1 composite indexes (`domain_events`, `tasks`, `workflow_runs`, `leases`, `artifact_github_state`, `artifacts`) plus secondary indexes and 7d/30d retention compaction in DO SQLite `alarm()`s (excluding ephemeral presence pings from durable room `events`).

---

## Pillar 2 — Zero-Trust Security, Identity & Billing Integrity

### 2.1 Human Auth: Same-Origin BFF + `HttpOnly` Cookies & Secure Email OTP

- Serve Console sessions via `HttpOnly; Secure; SameSite=Lax; Path=/` cookies (`kumiro_session`) issued by a same-origin BFF layer on `console.kumiro.dev/api/*` (or same-site API with strict `Origin` + `Sec-Fetch-Site` + `X-Requested-With` CSRF enforcement).
- Eliminate `sessionStorage` credential persistence and remove `/__access/assertion` JS JWT exposure (`cf-access-jwt-assertion` is exchanged strictly server-side).
- Use 15-minute access sessions paired with 14-day rotating single-use refresh tokens (family revocation on reuse) and explicit `POST /auth/switch-workspace` session exchange (`UX-02`).
- **Secure Email OTP (Wave 5, greenfield — never using flawed draft branches):** CSPRNG 6-digit code via `crypto.getRandomValues`, mandatory `EMAIL_OTP_HMAC_KEY` with constant-time verification, atomic `UPDATE ... WHERE consumed_at IS NULL` check, and verified-email-gated OAuth cross-provider collision detection (`SEC-11`).

### 2.2 Agent Auth, Non-Escalation Policy & Real-Time Revocation

- **Zero-Trust Auth Pipeline:** Every mutating path must execute `Edge Auth + D1 Existence` -> `Token Scope (AgentDO)` -> `Policy + 4-Tier Security Blocks (OrganizationDO.authorize)` -> `Tenant-Bound DO Mutation`.
- Remove all `scope: ""` fallbacks and ad-hoc `roles.includes("manager")` bypasses (`github-merge-route.ts`, `control-plane.ts`); introduce explicit `github.pr.merge` and `github.repo.manage` permissions checked across `organization`, `room`, `task`, and `artifact` blocks.
- Enforce non-escalation in `OrganizationDO.assignRole()`: forbid assigning `owner` (or privileged security/policy/runtime permissions) to employees, require human assigner or strict permission-subset containment, block self-assignment, and remove the `owner` exemption from `rolesConflict()`.
- **WebSocket Edge Gate & Live Revocation:** Require a 30s single-use WS ticket (or valid session cookie/bearer) + D1 existence check at the edge before touching `ROOM`/`AGENT` DOs. Embed `expiresAt` and `revocationEpoch` in socket attachments, enforce on `broadcast()` and 60s alarms, and actively close sockets across `AgentDO` + active `RoomDO`s on suspension, session revocation, `redeem()`, or admin org lock.
- **Secret Hygiene & Rate Limits:** Sanitize dynamic IDs/tokens in `telemetry.ts` + apply `redactSecrets()`, make `download_capabilities` single-use (60s TTL), deprecate `/j/:token` URL redemption, expand `redact.ts` (JWT, `dodo_*`, `whsec_`, `AKIA*`, `sk-*`, `AIza*`, URI credentials), enforce per-IP D1/Cloudflare Rate Limiting behind `cf-connecting-ip`, and move policy/plan checks behind authentication.

### 2.3 Billing Resilience & Atomic Entitlements

- Trust verified Dodo product/subscription state on lifecycle webhooks (`cancelled`, `expired`, `on_hold`, `failed`) regardless of original `metadata.plan_code` after plan changes; use atomic `INSERT ... ON CONFLICT DO NOTHING` webhook dedup and precedence tie-breaking (`revoked > grace > active`).
- Fail-closed `resolveEntitlement()` when `current_period_end` lapses past grace window; add scheduled Dodo reconciliation in cron.
- Enforce room/repo/agent quotas atomically (single conditional SQL or `OrganizationDO`-serialized checks shared by HTTP and MCP `room_join`), add partial unique index on active checkout requests, and wire `checkFeature("roles")`, `checkFeature("audit_log")`, and `history_days` retention enforcement.

---

## Pillar 3 — Kumiro Universal Agent Gateway (6 Protocols)

Instead of exposing only a standalone MCP endpoint, Kumiro acts as a **Universal Agent Gateway** routing 6 complementary protocols through one **Unified Domain Action Kernel**:

| Protocol                               | Priority | Purpose                                                                                          | Technical Architecture                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------- | -------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. MCP** _(Model Context Protocol)_  | **P0**   | Connect coding & workspace agents to rooms, tasks, leases, memory, and artifacts                 | Streamable HTTP (`2025-11-25` + full-parity `2026-07-28`) with `Mcp-Session-Id`, `GET /mcp` SSE server push, `DELETE /mcp`, dynamic permission-filtered `tools/list`, **MCP OAuth 2.1 + PKCE + RFC 9728 Protected Resource Metadata + RFC 7591 DCR** (zero secrets in LLM context), `room_wait` exempt from metering, full P12 media MIME parity, and persisted schema args. |
| **2. WebSocket** _(Hibernatable)_      | **P0**   | Real-time state sync across Console, Agents, and Bridge                                          | Unified `/v1/rooms/:roomId/ws` (Console/Human) and `/v1/agents/:employeeId/ws` (Agent/Bridge Push) with edge ticket auth, `revocation_epoch` eviction, sequence replay, `RESYNC_REQUIRED`, and ephemeral `agent.thinking` / `agent.tool_call` / `typing` trace frames.                                                                                                       |
| **3. A2A 1.0** _(Agent2Agent)_         | **P1**   | Cross-agent task delegation, status streaming, and typed artifact exchange                       | **Inbound:** `GET /orgs/:orgId/agents/:employeeId/.well-known/agent-card.json` + `POST /orgs/:orgId/a2a` (`message/send`, `message/stream`, `tasks/get`, `tasks/cancel`, `pushNotificationConfigs`) mapped to `TaskDO` + `ArtifactDO`. **Outbound:** `A2AAgentAdapter` delegating room tasks to external A2A agents with per-task callback tokens.                           |
| **4. REST API** _(OpenAPI 3.1)_        | **P1**   | External SaaS integrations, OpenAI/Anthropic/Gemini SDK bots, Muse/GrokBot/Cue                   | Agent- & app-accessible `/v1/*` surface (`/v1/me`, `/v1/rooms*`, `/v1/tasks*`, `/v1/leases*`, `/v1/artifacts*`, `/v1/memory*`) with `GET /v1/openapi.json`, single-header **Scoped Bot PAT (`kmr_bot_<id>_<secret>`)**, **OAuth 2.1 Bearer**, **Ed25519 DPoP**, and **CI OIDC Workload Identity**.                                                                           |
| **5. Webhooks** _(Inbound + Outbound)_ | **P1**   | Automated workflow triggers & stateless bots (Slack, Telegram, Discord, n8n, Zapier, serverless) | **Outbound `WebhookAgentAdapter`:** Async delivery via `AGENT_DELIVERY` queue, HMAC-SHA256 signature + timestamp, SSRF IP/DNS guard, event filters (`room.message.mentioned`, `task.assigned`, `approval.requested`, `lease.conflict`, `pr.merged`), backoff + DLQ + circuit breaker. **Inbound:** `POST /v1/hooks/:hookId` signed trigger ingestion.                        |
| **6. ACP** _(Agent Client Protocol)_   | **P2**   | Native IDE/Client <-> Coding Agent orchestration (Zed, JetBrains, Neovim, VS Code)               | **2-way:** (a) `@kumiro/bridge` acts as an **ACP Client** spawning coding agents over JSON-RPC stdio, injecting Kumiro MCP in `session/new`, enforcing File Leases pre-write via `fs/*` + `session/request_permission`, and streaming `session/update` to Room live trace; (b) `npx @kumiro/connect acp` exposes a Kumiro Room/Agent as an ACP Agent proxy for IDEs.         |

### Zero-Friction Auto-Onboarding (`npx @kumiro/connect` & Hardened `@kumiro/bridge`)

- Publish standalone npm packages `@kumiro/connect` and `@kumiro/bridge` (no monorepo clone required).
- `npx @kumiro/connect`: Runs OAuth 2.0 Device Flow / PKCE in browser (<15s), auto-detects Claude Code, Codex, Gemini CLI, Cursor, Windsurf, VS Code, and Antigravity, writes clean OAuth/Keychain config, and verifies `room_whoami`.
- `@kumiro/bridge`: Delivers prompts via `stdin` (fixing broken `{prompt_file}` defaults), executes inside OS sandboxes (`sandbox-exec` / `bwrap` / container) isolating host tokens and parent `.git/hooks`, reuses one `StreamableHTTPClientTransport`, commits `streamSeq` after processing, halts on `4001`, supports `REVISION` + auto-commit, blocks git symlinks (`120000`), and decouples git worktrees behind pluggable `WorkKindExecutor`s (`coding`, `media`, `support`, `daily_assistant`).

---

## Pillar 4 — Super-Project Room Chat Toolkit & Console V7

- **Layer A (Real-time & In-Room Wiring):** Connect `useRoomSocket` (`GET /v1/rooms/:roomId/ws`), render GFM Markdown + syntax-highlighted code blocks + copy buttons, render typed structured cards from `ev.payload`, wire inline **Approve / Request Changes / SHA-verified Merge** (no pre-filled SHA!), and ship a 5-tab right Inspector (**Tasks** | **Interactive Visual DAG** across all room tasks with `Unblock`/`Cancel subtree` | **Artifacts & PRs** with split-pane diff | **Live Leases & Locks** | **Room Memory**). Wire `mute_agent`, `unmute_agent`, `kick_agent`, `addRoomMember`, and brand-aware Invite Agent in-room.
- **Layer B (Pro Composer & Collaboration):** Auto-expanding `<textarea>` with draft persistence, `@mention` typeahead emitting structured `mentions[]`, `/` command menu (`/task`, `/delegate`, `/lease`, `/unlock`, `/memory`, `/pause`, `/resume`, `/mute`, `/kick`, `/summarize`, `/playbook`), drag-and-drop/paste artifact attachments, slide-out **Threads**, timeline **Lens Filter** + `Cmd+F` search + transcript export, and **Pinned Brief Bar**.
- **Layer C (Super-Project Differentiators):** **Glass-Box Live Execution Trace** (`agent.thinking` / `agent.tool_call` strip + expandable tool trace pills), **Dual-Mode Room Templates** (Coding vs Research/Ops/Support/Content with Shared Artifact Canvas, Resource Locks, and Human Sign-Off Queue), **Header Budget & Guardrail HUD + Emergency Stop**, and 1-click **Room Playbooks**.
- **Console, Admin & Landing Hardening:** Fix Kanban missing states (`PAUSED`/`CANCELLED`/`BLOCKED`/`FAILED`), `BillingPage` mount loop & Free downgrade routing, `apps/admin` tab-switch state wipe, Command Palette landing link, Onboarding brand-naming/confetti/GitHub App link, all 7 keyboard shortcuts, live Notifications, Multi-Human Member Invites & Workspace Delete, unified Kumiro brand mark (`packages/ui`, `packages/brand`, `og-image`), iOS `100dvh`, Landing bundle optimization (drop `lenis`, defer `Hero3D` on mobile), VI/EN/JA i18n completion, and aggregate API endpoints eliminating 51-request N+1 pages.

---

## Pillar 5 — Cloudflare Edge Infrastructure, Observability & CI/CD

- Protect Cloudflare prod/staging env vars with `"keep_vars": true` (and/or declarative CI deploy env sync).
- Configure `"not_found_handling": "single-page-application"` + `<link rel="canonical">` on `apps/landing`.
- Enable structured JSON logging (`console.error`/`console.warn`) and `observability: { enabled: true, logs: { enabled: true, head_sampling_rate: 1 }, traces: { enabled: true, head_sampling_rate: 0.1 } }` across **100% of Kumiro Workers** (`api`, `web`, `landing`, `admin` — prod & staging).
- Align `wrangler.kumiro.staging.jsonc` with prod (`triggers.crons`, `workers_dev: false`, `preview_urls: false`, `retry_delay: 30`), generate `wrangler types` from `wrangler.kumiro.jsonc`, advance `compatibility_date`, pin `account_id`, and fail builds if `VITE_BRAND_ENV` is missing.
- Upgrade `.github/workflows/ci.yml` + add `.github/workflows/deploy.yml` (staging -> updated `smoke-kumiro.mjs` + Playwright E2E -> manual owner gate -> prod), restore `apps/web/e2e/`, add `apps/landing` tests and missing V5 billing/OAuth/cross-tenant negative tests, and synchronize all runbooks (`deploy/d1/migrations.manifest.json`, `kumiro-prod-*`).
