# Kumiro / Roomagent V7 — Master Upgrade Plan (Wave 0 -> Wave 6)

> **Execution Discipline:** Every wave runs on a dedicated branch from `origin/main`, uses parallel non-overlapping workstreams where safe, passes all local + CI verification gates (`format`, `lint`, `typecheck`, `test`, `test:operator`, `secret-safety.mjs`, `c1-runner --verify-bundle`, migration/preflight tests, Wrangler dry-runs), and pauses for explicit review before any merge or deployment.

---

## Wave 0 — Repo Sync, Spec/Plan Baseline & Immediate Prod Safety

- **Scope:**
  - Safely archive local uncommitted drift, fast-forward local `main` to `origin/main` (`dc63961`), prune stale worktrees, and freeze-install dependencies.
  - Commit V7 Audit Report, Universal Agent Gateway Spec, and Master Upgrade Plan in `docs/plan-v7/`.
  - Fix `[INFRA-01]` (`"keep_vars": true` on `apps/api/wrangler.kumiro*.jsonc`), `[INFRA-02]` (`"single-page-application"` routing + canonical tag on `apps/landing`), and `[INFRA-06]` (align `scripts/smoke-kumiro.mjs` + tests with public OAuth console and landing `/pricing` subroute checks).
- **Branch / PR:** `v7/wave-0-sync-and-infra-safety` (PR #59)
- **Exit Gate:** Clean git state vs `origin/main`, `secret-safety.mjs` 0 findings, all local/script/preflight tests & Kumiro Wrangler dry-runs pass.

---

## Wave 1 — P0 Emergency Stabilization & Zero-Trust Security Hardening

- **Scope:**
  - **Billing & Entitlements (`SEC-01`, `SEC-06`, `SEC-09`):** Fix `PLAN_PRODUCT_MISMATCH` after plan changes, add `current_period_end` fail-closed check, enforce atomic room/agent/repo quotas (shared across HTTP and MCP `room_join`), add partial unique checkout index, enforce `roles`, `audit_log`, and `history_days`.
  - **Authority & Access Control (`SEC-02`, `SEC-03`, `SEC-04`, `SEC-05`, `SEC-08`, `SEC-10..15`):** Block employee `owner` escalation & remove `owner` SoD exemption in `OrganizationDO`/`authority.ts`; delete `scope: ""` fallbacks and enforce 4-tier `security_blocks`; sanitize `telemetry.ts` logged paths + expand `redact.ts`; convert `download_capabilities` to single-use 60s tokens; require edge auth + D1 existence before `/socket` DO calls; add `revocationEpoch` + `expiresAt` WS checks & active socket close fan-out; fix join IP rate limiting, cross-provider OAuth email collision, and pre-auth oracles.
  - **MCP P0/P1 Protocol Fixes (`PROTO-01`, `PROTO-03`, `PROTO-06`, `PROTO-07`, `PROTO-08`):** Exempt idle `room_wait` & lifecycle tools from `meterToolCall`; sync `MCP_ALLOWED_MEDIA_TYPES` (`webp`, `mp3`, `mp4`); fix `task_update(cancel)`/`room_leave`/`artifact_submit` scope checks; persist dropped tool arguments.
  - **D1 Migration `0030_core_integrity_and_indexes.sql` (`SEC-13`, `CORE-21`):** Scope `artifact_github_state` uniqueness by `org_id`, add `AND org_id = ?` across GitHub state queries, add 7 D1 composite indexes + partial unique checkout index.
- **Exit Gate:** Dedicated negative security tests pass for every `SEC-*` and `PROTO-*` invariant; zero regressions across existing 275+ API tests.

---

## Wave 2 — Core Runtime Reliability, DO↔D1 Consistency, GitHub Gate & Observability

- **Scope:**
  - **DO-Authoritative Outbox & Concurrency (`CORE-01`, `CORE-03`, `CORE-10..13`, `CORE-15`, `CORE-17..26`):** Eliminate async `undo()` in `RoomDO`, `TaskDO`, and `OrganizationDO`; fix `RoomDO.hello()` handshake/replay ordering & wrap `socket.send`/`close` in `try/catch`; fix `TaskDO.plan()` `blockConcurrencyWhile` deadlock & lease split-brain; release leases on cancel/fail/stall + add `PAUSED` `resume`; fix `OrganizationDO` N+1 hydration via cached snapshot + `DB.batch()`; fix `ArtifactDO` R2 streaming/`head()`/orphan cleanup/governance digest race; add DO SQLite secondary indexes + alarm retention compaction.
  - **GitHub Gate, Queues, Workflows & Cron (`CORE-02`, `CORE-04`, `CORE-05`, `CORE-07..09`, `CORE-14`, `CORE-16`):** Fix `TaskDO.completeAfterGitHubMerge()` (`expectedHandoff`, `pendingParents`, `propagateDag`); separate `isChangedPath` (`[id]`, spaces) + linear glob matcher; disable `PUT /merge` retry; support Commit Statuses + `skipped`/`neutral` + latest run dedup in `github-ci.ts`; HMAC-first webhook rate limit & `review_state != 'merged'` guard; suffix-based queue routing + DLQ diagnostics; fix `recovery.ts` head-of-line starvation & `ProductionTaskWorkflow` `Promise.all`/`step.do`/`AMBIGUOUS_EVIDENCE`.
  - **Cloudflare Observability & Staging Parity (`INFRA-03..07`):** Enable `logs` + `traces` on 100% Kumiro Workers, `OBSERVABILITY_LOGS` on prod API, structured `console.error`/`warn`, staging cron/queue/domain parity, `wrangler types` from `wrangler.kumiro.jsonc`, updated `compatibility_date`, strict `VITE_BRAND_ENV`.
- **Exit Gate:** Concurrent D1 failure simulations never corrupt `meta.seq` or `task.version`; Next.js `[id]` PR + typed coding task squash-merge unblocks downstream DAG cleanly; all 8 Kumiro Wrangler configs pass `--dry-run`.

---

## Wave 3 — Universal Agent Gateway (3A: P0 Protocols + Onboarding | 3B: P1 Protocols)

- **Wave 3A — P0 Protocols (`MCP` + `WebSocket`) & Zero-Friction Auto-Onboarding:**
  - Ship **MCP OAuth 2.1 + PKCE + RFC 9728 / RFC 7591 DCR** + **OAuth 2.0 Device Flow** + **Scoped Bot PAT (`kmr_bot_*`)** + **Ed25519 DPoP** support (no secrets in LLM prompts).
  - Ship `GET /mcp` SSE server push + `Mcp-Session-Id` + `DELETE /mcp` + full-parity `2026-07-28` + permission-filtered `tools/list`.
  - Unify Hibernatable WebSocket gateways (`/v1/rooms/:roomId/ws`, `/v1/agents/:employeeId/ws`) with live `agent.thinking` / `agent.tool_call` frames; remove dead `/socket`/`BrowserAgentAdapter`/`AgentEnvelope` code.
  - Publish standalone **`npx @kumiro/connect`** & hardened **`@kumiro/bridge`** (`stdin` prompts, `sandbox-exec`/`bwrap` OS sandboxing, `streamSeq` ack-after-handle, `4001` stop, `REVISION` + auto-commit, symlink `120000` check, single persistent transport, pluggable `WorkKindExecutor`s).
- **Wave 3B — P1 Protocols (`REST API` + `Webhooks` + `A2A 1.0`):**
  - Ship Agent/App **REST API `/v1/*` + `GET /v1/openapi.json`** (OpenAPI 3.1) for Muse/GrokBot/Cue/SDK bots.
  - Ship **Outbound Signed `WebhookAgentAdapter`** (via `AGENT_DELIVERY` queue, HMAC-SHA256, SSRF guard, circuit breaker) & **Inbound Trigger Webhooks** (`/v1/hooks/:hookId`).
  - Ship **A2A 1.0 Gateway** (`GET /orgs/:orgId/agents/:employeeId/.well-known/agent-card.json`, `POST /orgs/:orgId/a2a`, `A2AAgentAdapter`, `PushNotificationConfig` callbacks).
  - **D1 Migration `0031_universal_gateway_tokens_webhooks_a2a.sql`**.
- **Exit Gate:** <15s automated E2E onboarding of Claude Code, Codex/Gemini, a webhook bot, and an A2A peer with zero plaintext secrets in LLM context; bridge passes symlink & sandbox containment tests.

---

## Wave 4 — Super-Project Room Chat Toolkit & Console V7

- **Scope (`UX-01` – `UX-27`):**
  - **Auth & Routing:** Switch Console to **Same-Origin BFF `HttpOnly` Cookie Auth** (remove `sessionStorage` & `/__access/assertion`), implement working Workspace Switcher, fix `apps/admin` tab-switch wipe and Command Palette landing link.
  - **Real-time Room Chat & 5-Tab Inspector:** Wire `useRoomSocket` into `RoomPage.tsx`, add GFM Markdown + syntax highlighting + typed event cards + inline **Approve / Request Changes / SHA-verified Merge** (empty SHA confirmation), build 5-tab Inspector (**Tasks** | **Interactive Visual DAG** across all room tasks + `Unblock`/`Cancel subtree` | **Artifacts & PRs** + Split-Pane Diff | **Live Leases** | **Room Memory**), wire `mute_agent`/`unmute_agent`/`kick_agent`/`addRoomMember`, fix Invite Agent modal.
  - **Pro Composer & Glass-Box UX:** Auto-growing composer with drafts, `@mention` typeahead + structured routing, `/` slash commands, drag-and-drop file attachments, slide-out Threads, Lens filter + search + export, Pinned Brief bar, Glass-Box live tool-call trace, Budget/Quota HUD + Emergency Stop.
  - **Console, Brand & Perf Cleanup:** Fix Kanban lanes, Billing double-fetch/Free downgrade, Onboarding 2-step flow + GitHub App install CTA + confetti, 7/7 keyboard shortcuts, unified Kumiro logo (`packages/ui`, `packages/brand`, `og-image`), iOS `100dvh`, Landing bundle reduction (drop `lenis`, defer `Hero3D`), VI/EN/JA i18n completion, and aggregate backend endpoints removing N+1 51-request pages.
- **Exit Gate:** Full Playwright E2E suite passing on desktop + 390px mobile across onboarding, real-time WS chat, `@mention`, `/task`, inline PR gate, workspace switching, and billing.

---

## Wave 5 — ACP (P2), Daily-Work Ecosystem, Multi-Human Workspaces & Secure Email OTP

- **Scope:**
  - **ACP (Agent Client Protocol) Two-Way Integration:** Add ACP Client mode to `@kumiro/bridge` (JSON-RPC stdio spawning coding agents with pre-write File Lease checks via `fs/*` + `session/request_permission` and live `session/update` streaming to Room trace) + add `npx @kumiro/connect acp` IDE proxy for Zed/JetBrains/Neovim/VS Code.
  - **Daily-Work Room Mode:** Dual-Mode Room Templates (`coding`, `research`, `operations`, `content/media`, `support`), Shared Artifact Canvas (docs/CSV/email drafts/media version diff), generalized Resource Locks, Human Sign-Off Queue, and 1-click Room Playbooks.
  - **Multi-Human, Email OTP & Commercial Readiness:** D1 Migration `0032_multi_human_email_otp_acp.sql` lifting single-owner `0011` restriction; real Member Invites, Workspace Delete, Live Notifications feed; greenfield CSPRNG/HMAC/constant-time Email OTP; CI OIDC Workload Identity; scheduled Dodo reconciliation cron.
- **Exit Gate:** Coding + Daily-Work + A2A + ACP agents collaborate in one room with multi-human cross-review verified on staging.

---

## Wave 6 — CI/CD Promotion Pipeline, DR Drills & Launch Certification

- **Scope:**
  - Harden `.github/workflows/ci.yml` (all staging dry-runs, `test-backend-scope.mjs`, package `typecheck`s, brand asset `--check`, static SQL `org_id` guard).
  - Add `.github/workflows/deploy.yml` (staging deploy -> updated `smoke-kumiro.mjs --live` + Playwright E2E -> manual owner approval -> prod deploy).
  - Execute full 6-protocol live staging certification, D1 Time Travel / R2 restore & rollback drills, retire legacy `tungjp.store` configs (with owner sign-off), and synchronize all runbooks.
- **Exit Gate:** Green CI + Staging E2E + Live 6-protocol proof + signed DR drill report ready for owner approval to promote to `kumiro.dev`.
