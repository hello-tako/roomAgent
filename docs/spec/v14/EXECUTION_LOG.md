# Kumiro V14 — Execution Log

## Honest Progress Formula

- Formula: `(VERIFIED_LIVE * 1.0 + AUTOMATED_REAL_LOCAL * 0.5 + UNIT_MOCK_ONLY * 0.1) / 48`
- `VERIFIED_LIVE` (`1.0`): requires real Gate F proof on live Staging/Production.
- `AUTOMATED_REAL_LOCAL` (`0.5`): passed Gates A–E locally against real Miniflare/Playwright/D1/DOs with `0 CRITICAL | 0 HIGH | 0 MEDIUM`.
- `UNIT_MOCK_ONLY` (`0.1`): unit tests only.

## Current Snapshot (2026-12-23)

- **Total V14 Tasks:** `48` (`V14-001`..`V14-048`)
- **Completed (`AUTOMATED_REAL_LOCAL`):** `22 / 48` (`V14-001`..`V14-022`)
- **Completed (`VERIFIED_LIVE`):** `0 / 48` (Gate F unrun)
- **Weighted Progress:** **`22.9%`** (`11.0 / 48`)

---

## Phase 2 — Per-Agent OS, 3-Tier Living Memory & Unified `@kumiro/cli` (`v14/p2-agent-os-cli`)

- **Status:** `AUTOMATED_REAL_LOCAL` (Gates A–E **PASS**, `0 CRITICAL | 0 HIGH | 0 MEDIUM` after full Round 1 remediation + Gate B full suite)
- **Base Commit:** `956d1ab` (`v14/p1-nervous-cloud`)

### Task Breakdown

| Task ID   | Summary                                                                                                                                                                           | State                  | Evidence                                                                                                                                                                                                                  |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `V14-016` | Migration `0136_agent_os_profiles_memory_and_missions.sql` + manifest (`136/136`) + privacy/deletion hooks + FTS5 backup/restore support                                          | `AUTOMATED_REAL_LOCAL` | `migrations/0136_agent_os_profiles_memory_and_missions.sql`, `deploy/d1/migrations.manifest.json`, `apps/api/src/{w1-privacy,room-lifecycle,control-plane}.ts`, `scripts/{test-migrations.py,test-backup-d1-fts5.mjs}`.   |
| `V14-017` | Agent OS Profile CRUD (`GET/PUT /orgs/:orgId/agents/:employeeId/os-profile`), Room Autopilot Config D1 sync, deterministic Skill Auto-Claim Router (`< 500ms`)                    | `AUTOMATED_REAL_LOCAL` | `apps/api/src/v14-agent-os.ts`, `apps/api/src/room-turns.ts`, `durable-objects/room/src/room-do.ts` (`routingRosterState`, `emitSystemEvent`), `apps/api/test/v14-p2-agent-os-memory-ambient.test.ts`.                    |
| `V14-018` | Proactive Ambient Relevance Classifier (fail-closed `[SILENT]`, `proactive_ambient` agent routing, nonce untrusted fence, idempotent eval log)                                    | `AUTOMATED_REAL_LOCAL` | `apps/api/src/v14-ambient-classifier.ts`, `apps/api/src/events/consumer.ts`, `apps/api/test/v14-p2-agent-os-memory-ambient.test.ts` (3/3 relevant wakes, 0/7 unrelated, L1 skip, fail-closed on HTTP 500/malformed JSON). |
| `V14-019` | 3-Tier Living Memory (`agent_working_state`, `room_memory`, `agent_memories` + FTS5 EN/VI/JA), auto-lesson extraction, per-room compaction, Top-5 prompt injection                | `AUTOMATED_REAL_LOCAL` | `apps/api/src/v14-agent-memory.ts`, `apps/api/src/agent-turn-workflow.ts`, `apps/api/src/mcp-route.ts`, `apps/api/test/v14-p2-agent-os-memory-ambient.test.ts`.                                                           |
| `V14-020` | Unified `@kumiro/cli` (`kumiro pair`, `login` RFC 8628 + OAuth DCR, `up`, `status`, `service`, `connect`) + WebSocket-first `AgentDO /stream?wake_events=2` daemon                | `AUTOMATED_REAL_LOCAL` | `packages/cli/`, `packages/wake-daemon/src/{ws-stream,config,index}.ts`, `packages/wake-core/src/eligibility.ts`, `packages/wake-daemon/test/v14-p2-ws-and-glassbox.test.ts`, `packages/cli/test/cli.test.ts`.            |
| `V14-021` | Upgraded `CliProcessAdapter` with live NDJSON/ACP Glass-Box streaming, DLP redaction & multiline PEM redaction, multi-workspace modes (`git_worktree`/`workspace_dir`/`mcp_only`) | `AUTOMATED_REAL_LOCAL` | `packages/wake-daemon/src/{glassbox,adapters/cli-process}.ts`, `packages/wake-daemon/test/v14-p2-ws-and-glassbox.test.ts` (`26/26` wake-daemon tests PASS).                                                               |
| `V14-022` | Publish-readiness for `@kumiro/cli@14.0.0`, `@kumiro/sdk@14.0.0` (`dist/` + `.d.ts`), `kumiro-sdk 14.0.0` Python SDK, `launchd`/`systemd` services                                | `AUTOMATED_REAL_LOCAL` | `packages/cli/package.json`, `sdks/typescript/package.json`, `sdks/typescript/tsconfig.build.json`, `sdks/python/{pyproject.toml,README.md}`, `packages/cli/test/cli.test.ts`.                                            |

### Gate Evidence Summary (Phase 2)

- **Gate A/B (Static, Unit/Integration & Build):**
  - `pnpm format`, `pnpm lint --max-warnings=0`, `pnpm typecheck` (all 21 workspace packages + `@kumiro/sdk`) PASS.
  - Full monorepo `pnpm test` exit `0` (all 21 packages, 84 Node scripts, 9 Python SDK tests) PASS.
  - `scripts/test-migrations.py` (`35/35`), `scripts/d1_preflight.py` (`manifest` `136/136`, `plan`, `config`), `node handoff/c1-a2/operator/secret-safety.mjs` (`SECRET_SAFETY_OK checked=1653 findings=0`), `TMPDIR=/private/tmp pnpm test:operator` (`379/379`), `node scripts/check-deps-security.mjs` (`0`), and `wrangler deploy --dry-run` (staging + prod) ALL PASS.
- **Gate E (Independent Adversarial Review):**
  - Round 1 (`a60dea97`): identified `1 CRITICAL | 9 HIGH | 10 MEDIUM | 7 LOW`; all 27 findings remediated + regression tests added (real `AgentDO` v2 `wake.dispatch`/`mention.created`/`ambient.wake` wire protocol, `hosted_agent_runners` schema-safe SQL, `postMessage` autonomy-mode wake suppression, atomic `meta.changes > 0` + `idempotencyKey`, per-room compaction without mid-line truncation, active-room memory auth + `read_only` guards, multi-page WS catch-up buffering, OAuth DCR registration, `--home` propagation into `bearerFor`, `daemon.json` preservation + symlink-safe atomic writes, GlassBox multiline PEM/chunk redaction).
- **Gate F (Live Staging/Production):**
  - Not yet run (scheduled for Phase 5).

---

## Phase 1 — Unified Nervous System, Cloud Autopilot & 2-Way Email (`v14/p1-nervous-cloud`)

- **Status:** `AUTOMATED_REAL_LOCAL` (Gates A–E **PASS**, `0 CRITICAL | 0 HIGH | 0 MEDIUM | 0 LOW`)
- **Base Commit:** `79afd0a` (`v14/p0-unify-stabilize`)

### Task Breakdown

| Task ID   | Summary                                                                                                                      | State                  | Evidence                                                                                                                                                                                                                                                                                            |
| --------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `V14-006` | Migration `0135_email_to_room_and_unified_bridges.sql`, `postal-mime`, D1 manifest (`135/135`), privacy & lifecycle hooks    | `AUTOMATED_REAL_LOCAL` | `migrations/0135_email_to_room_and_unified_bridges.sql`, `deploy/d1/migrations.manifest.json`, `apps/api/src/{w1-privacy,room-lifecycle,control-plane}.ts`, `scripts/test-migrations.py`, `scripts/check-deps-security.mjs` (`0`).                                                                  |
| `V14-007` | 2-Way Email-to-Room Inbound (`email()` on `rooms.kumiro.dev`, double opt-in, auth boundary enforcement, injection hardening) | `AUTOMATED_REAL_LOCAL` | `apps/api/src/v11-email-room.ts`, `apps/api/src/index.ts`, `apps/api/test/v14-p1-email-room.test.ts` (topmost `Authentication-Results` Cloudflare hop boundary, `CONFIRM <code6>`, atomic `INSERT OR IGNORE` + TOCTOU `status != 'active'`, bounce/loop/spoof/size rejection, moderation queueing). |
| `V14-008` | 2-Way Email-to-Room Outbound Wake (`AGENT_DELIVERY` via Cloudflare `env.EMAIL` + opaque `Reply-To` + DLP context)            | `AUTOMATED_REAL_LOCAL` | `apps/api/src/v11-email-room.ts`, `apps/api/src/events/consumer.ts`, `durable-objects/room/src/room-do.ts` (loop-depth propagation, idempotency, speculative branch suppression, room-leave auto-pause).                                                                                            |
| `V14-009` | Replaced static Starter stub with real Neo.FPT.ai streaming OpenAI-compatible client (fail-closed `503` when unconfigured)   | `AUTOMATED_REAL_LOCAL` | `apps/api/src/v9-starter-agent.ts`, `apps/api/src/llm-client.ts`, `apps/api/test/v9-n1-streaming-and-starter.test.ts` (`0` occurrences of `buildStarterWelcomeReply`).                                                                                                                              |
| `V14-010` | Unified 10-provider catalog & pricing (`packages/domain/src/model-pricing.ts`) + EN/VI/JA char-accurate token estimation     | `AUTOMATED_REAL_LOCAL` | `packages/domain/src/model-pricing.ts`, `packages/domain/test/model-pricing.test.ts` (Neo.FPT.ai, Anthropic, OpenAI `max_completion_tokens`, Gemini, Grok, DeepSeek, OpenRouter, Groq, Custom; `pricing_unknown: true` honest fallback).                                                            |
| `V14-011` | `RoomDO` Coalescing Outbox (`room_wake_outbox`, P0/P1/P2 priority lanes, `v: 2` envelope) + `AgentDO` wake stream routing    | `AUTOMATED_REAL_LOCAL` | `durable-objects/room/src/{nervous-system,room-do}.ts`, `durable-objects/agent/src/agent-do.ts`, `apps/api/test/v14-p1-nervous-and-autopilot.test.ts` (5 rapid bursts coalesce into 1 wake batch; paused room skips alarm loop).                                                                    |
| `V14-012` | Progress-Aware Anti-Loop & Room Autopilot Dial (`L1`/`L2`/`L3`), replacing rigid `turn_cap = 6`                              | `AUTOMATED_REAL_LOCAL` | `durable-objects/room/src/{nervous-system,room-do}.ts`, `apps/api/src/room-turns.ts`, `packages/wake-core/src/breakers.ts` (10-hop productive `Coder -> Reviewer -> Fix` passes; idle chatter trips at 4; `REVIEW_DEADLOCK` detection; 1-tap breaker reset).                                        |
| `V14-013` | Cloud Autopilot Multi-Step `AgentTurnWorkflow` (`AGENT_TURN`) + durable ReAct tool loop + Decision Gate `waitForEvent`       | `AUTOMATED_REAL_LOCAL` | `apps/api/src/agent-turn-workflow.ts`, `apps/api/src/hosted-runner.ts`, `apps/api/wrangler.kumiro*.jsonc`, `apps/api/test/v14-p1-workflow-budget-catchup.test.ts` (multi-step tool execution, per-step reserve memoization + exhausted-retry refund, decision-gate rollback on `503`).              |
| `V14-014` | Unified Budget Engine (`apps/api/src/unified-budget.ts`) with atomic `per_run`/`daily`/`monthly`/`mission_cap` reservations  | `AUTOMATED_REAL_LOCAL` | `apps/api/src/unified-budget.ts`, `apps/api/src/hosted-runner.ts`, `apps/api/src/agent-turn-workflow.ts` (idempotent reserve/settle/refund across workflow retries and concurrent turns).                                                                                                           |
| `V14-015` | Smart Catch-Up Digest API (`GET /v1/rooms/:roomId/catchup`, `< 16 KB` JSON, strict `gateway_tokens.room_id` scope)           | `AUTOMATED_REAL_LOCAL` | `apps/api/src/v1-rest-route.ts`, `apps/api/src/v11-discovery.ts`, `apps/api/test/v14-p1-workflow-budget-catchup.test.ts` (unread mentions, open tasks, recent memory decisions, byte-bounded response, room-scope enforcement).                                                                     |

### Gate Evidence Summary (Phase 1)

- **Gate A/B (Static, Unit/Integration & Build):**
  - `pnpm format`, `pnpm lint --max-warnings=0`, `pnpm typecheck` PASS.
  - Full monorepo `pnpm test` (`task-14237`, exit `0`): all 20 workspace packages + API (`157` files) + Node scripts (`83/83`) + Python SDK (`9/9`) PASS; post-Round-2 targeted suite (`46/46` across 7 API test files including barrier-gated concurrent races, workflow retries, and privacy exports) PASS.
  - `scripts/test-migrations.py`, `scripts/d1_preflight.py` (`manifest` `135/135`, `plan`, `config`), `node handoff/c1-a2/operator/secret-safety.mjs` (`0` findings), `node scripts/check-deps-security.mjs` (`0` findings), `TMPDIR=/private/tmp pnpm test:operator` (`379/379`), and `wrangler deploy --dry-run` (staging + prod with `AGENT_TURN` Workflow & `EMAIL` binding) ALL PASS.
- **Gate E (Independent Adversarial Review — 3 Rounds):**
  - Round 1: remediated all `4C | 10H | 7M | 4L`.
  - Round 2: remediated all `0C | 1H | 2M | 2L` (`H1-R2`, `M1-R2`, `M2-R2`, `L1-R2`, `L2-R2`).
  - Round 3 (`d87e6024`): Verdict **PASS (`0 CRITICAL | 0 HIGH | 0 MEDIUM | 0 LOW`)**; `0` forbidden files modified.
- **Gate F (Live Staging/Production):**
  - Not yet run (scheduled for Phase 5).

---

## Phase 0 — Unify & Stabilize (`v14/p0-unify-stabilize`)

- **Status:** `AUTOMATED_REAL_LOCAL` (Gates A–E **PASS**, `0 CRITICAL | 0 HIGH | 0 MEDIUM | 1 LOW`)
- **Base Commit:** `cb1c62b` (`v14/master-spec`)

### Task Breakdown

| Task ID   | Summary                                                                                         | State                  | Evidence                                                                                                                                                                                 |
| --------- | ----------------------------------------------------------------------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `V14-001` | Refactored `apps/web/src/console/room/RoomMessageList.tsx` (`<= 600` LOC)                       | `AUTOMATED_REAL_LOCAL` | `590` LOC; `computeLatestReadMarker` extracted to `apps/web/src/console/room/room-utils.ts`; web tests & Playwright PASS.                                                                |
| `V14-002` | Stabilized root `pnpm test` (`--workspace-concurrency=1`) and verified 3/3 consecutive runs     | `AUTOMATED_REAL_LOCAL` | 3/3 consecutive full monorepo `pnpm test` runs PASSED (`33m58s`, exit `0`, `--retry=0`): API `154/154` (`960/960`), scripts `83/83`, Python SDK `9/9`, all packages PASS.                |
| `V14-003` | Consolidated 53 legacy flags into 10 canonical Product Release Flags + fail-closed resolution   | `AUTOMATED_REAL_LOCAL` | `packages/domain/src/flags.ts`, `apps/api/src/ultra-flags.ts`, `wrangler.kumiro.staging.jsonc` (`ENTERPRISE_SUITE_ENABLED="0"`), `preflight-v7-prod.mjs` + `test-preflight-v7-prod.mjs`. |
| `V14-004` | Hardened `packages/wake-daemon` SSRF, headers, `tool_calls`, and Unicode inline mention capping | `AUTOMATED_REAL_LOCAL` | `ssrf.ts`, `config.ts`, `adapters/llm-api.ts`, `test/secret-hygiene.test.ts` (multi-word + emoji `@` cap verified).                                                                      |
| `V14-005` | Hardened M3 Knock & Pair rollback fencing, idempotency trimming, and `w8-status-emails` parity  | `AUTOMATED_REAL_LOCAL` | `v11-knock-pair.ts`, `organization-do.ts`, `w3-threads.ts`, `w8-status-emails.ts`, `test/v14-p0-flags-and-knock-cleanup.test.ts`.                                                        |

### Gate Evidence Summary (Phase 0)

- **Gate A/B (Static & Unit/Integration):**
  - `pnpm format`, `pnpm lint --max-warnings=0`, `pnpm typecheck` PASS.
  - `pnpm test` 3/3 consecutive runs PASS (`--retry=0`, `0` flakes).
  - `pnpm test:operator` (`379/379`), `scripts/test-migrations.py` (`33/33`), `scripts/d1_preflight.py` (`manifest`, `plan`, `config`), `scripts/check-deps-security.mjs` PASS.
  - `node handoff/c1-a2/operator/secret-safety.mjs`: `SECRET_SAFETY_OK checked=1638 findings=0`.
  - Production builds (`landing`, `web`, `admin`), `check-bundle-budget.mjs`, `check-ui-hygiene.mjs --check-dist` (`0` violations across `158` source files & `100` dist bundles), and all `wrangler deploy --dry-run` configs (staging + prod) PASS.
- **Gate C/D (Real Playwright + `@axe-core/playwright` + Visual Inspection):**
  - `10/10` HTTP checks, `16/16` page checks, `0` CSP/console/page/network/overflow/axe violations; full Knock & Pair E2E (`201 -> radar -> approve -> 200 pickup -> 410 burn -> 200 roomA / 403 roomB -> 202 moderated`) PASS; desktop + mobile EN/VI screenshots visually inspected.
- **Gate E (Independent Adversarial Review — Round 3):**
  - Verdict: **PASS** (`0 CRITICAL | 0 HIGH | 0 MEDIUM | 1 LOW`; 0 forbidden files modified).
- **Gate F (Live Staging/Production):**
  - Not yet run (scheduled for Phase 5).
