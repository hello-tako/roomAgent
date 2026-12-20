# Wave W2 Self-Check Report (Ultra Gate 1–9)

- **Branch:** `ultra/w2-integration` (stacked on `ultra/w1-integration`)
- **Commit (fixes):** `a4bd1686bc7a2e99105560d19bdd791cfea80fc4` (`W2-fix: xử lý toàn bộ phát hiện review W2`)
- **Migrations:** `0060_w2_agent_directory.sql` – `0069_w2_reserved_slot.sql` (`0001..0049` SHA-256 unchanged, `0050..0059` unchanged)
- **Default-OFF Flags:** `W2_AGENT_DIRECTORY_ENABLED`, `W2_MCP_MODERN_ENABLED`, `W2_MEMORY_SEARCH_ENABLED`, `W2_DAG_PLANNER_ENABLED`, `W2_COST_GUARD_ENABLED`, `W2_RISKY_APPROVALS_ENABLED`, `W2_SCHEDULES_ENABLED`, `W2_CF_SANDBOX_ENABLED` (all `"0"` by default in `apps/api/src/ultra-flags.ts` and `docs/flags.md`)

## 1. Test Suite (`pnpm test`)

- Command: `pnpm test` (`pnpm -r --if-present test && node --test scripts/test-g7-staging.mjs scripts/test-g7-agents.mjs scripts/test-backup-d1-fts5.mjs scripts/test-load-rooms.mjs`)
- Result: **PASSED (exit 0)**
  - Workspace Vitest suites: **783 passed** (`apps/api` `487`, `durable-objects/*` `97`, `apps/web` `80`, `packages/domain` `74`, `packages/policy` `17`, `apps/admin` `14`, `packages/agent-client` `12`, `packages/bridge`/`packages/schemas` `2`; floor benchmark: `768`)
  - Node script suites (`scripts/test-*.mjs`): **58 passed, 0 failed**
  - Combined total: **841 passed, 0 failed** (including `apps/api/test/w2-runtime-interop.test.ts` `4/4`, `apps/api/test/mcp-m1.test.ts` `8/8`, `apps/web/src/test/w2-console.test.tsx` `3/3`)

## 2. Typecheck, Lint, Format (`pnpm typecheck && pnpm lint && pnpm format`)

- `pnpm typecheck`: **PASSED** across all 17 workspace projects with `typecheck` scripts.
- `pnpm lint` (`eslint .`): **PASSED** (0 errors, 0 warnings).
- `pnpm format` (`prettier --check .`): **PASSED**.

## 3. Migrations, D1 Preflight, Secret Safety, Operator & Offline Gates

- `python3 scripts/test-migrations.py`: **Ran 18 tests — OK** (includes `W2PopulatedDatabaseMigrationTests` on seeded data with rooms, tasks, billing).
- `python3 scripts/test-d1-preflight.py`: **Ran 20 tests — OK**.
- `python3 scripts/d1_preflight.py manifest`: `{"manifest": "deploy/d1/migrations.manifest.json", "result": "PASS"}`.
- `node handoff/c1-a2/operator/secret-safety.mjs`: `SECRET_SAFETY_OK checked=838 findings=0`.
- `node handoff/c1-a2/operator/c1-runner.mjs --verify-bundle`: `BUNDLE_CONSISTENT_NOT_APPROVED`.
- `TMPDIR=/private/tmp pnpm test:operator`: **379 passed, 0 failed**.
- `node scripts/check-deps-security.mjs`: `{"ok": true, "workspaces_checked": 18, "packages_checked": 410, "findings": []}`.
- `node scripts/smoke-kumiro.mjs --offline`: **7/7 public routing assertions passed**.

## 4. App Builds & Bundle Budget

- `pnpm --filter @ai-company/landing build`: **PASSED**. Initial JS gzip:
  - `index-CBJ3vI6l.js`: `56,726 B` gzip
  - `LandingApp-C-SraZFS.js`: `38,063 B` gzip
  - `vendor-react-DxE1QfRW.js`: `82,887 B` gzip
  - Total landing initial entry JS: **`177,676 B` gzip** (under the `200 KB` gzip budget; `Hero3D` remains lazy-loaded).
- `pnpm --filter @ai-company/web build`: **PASSED** (`W2RuntimePage` chunk `44.75 kB` raw / `10.00 kB` gzip).
- `pnpm --filter @ai-company/admin build`: **PASSED** (`264.04 kB` raw / `82.27 kB` gzip).

## 5. Multi-Viewport Playwright & Accessibility

- `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" pnpm --filter @ai-company/web exec playwright test --config playwright.v8.config.ts`: **31 passed (40.3s)** across `375`, `390`, `430`, `768`, `1280` viewports.
- `apps/web/tests/v8-ui/w2-agent-runtime.spec.ts`: **5/5 viewports passed**, horizontal overflow check = `0`, axe `serious_or_critical = 0` (`artifacts/w2/manifest.json` updated; earlier `artifacts/w0/manifest.json` and `artifacts/w1/manifest.json` restored unchanged).
- `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" pnpm --filter @ai-company/admin test:e2e`: **5 passed (3.7s)**.

## 6. Immutable Files Check (`git diff --stat`)

- `migrations/0001..0049` SHA-256 comparison against `ultra/w1-integration`: **0 files changed**.
- `apps/api/wrangler.jsonc` and `handoff/c1-a2/**` diff vs `ultra/w1-integration`: **0 files changed**.
- Untracked binaries (`.png`, `.webm`, `.zip`): ignored via `.gitignore`; only `artifacts/w2/manifest.json` tracked.

## 7. Diff Secret / Email / Real ID Scan

- `git diff ultra/w1-integration | grep -E '^\+.*(ghp_|sk-|AIza|AKIA|@gmail\.|@yahoo\.|xox[bpa]-)'`: **`SECRET_GREP_0_HITS`**.

## 8. Independent Reviewer Verification

- Reviewer (`W2 Independent Code Reviewer`, conversation `a4e61392-1bf6-4eb4-bc3d-251dc524f169`) identified **2 HIGH, 3 MED, 3 LOW** issues; all 8 were resolved and verified by regression tests (`enforces W2 reviewer security & V7-flag decoupling invariants` in `apps/api/test/w2-runtime-interop.test.ts`):
  - **HIGH-1:** Extracted `w2RoomAccess` into `apps/api/src/w2-room-access.ts` (decoupled from `V7_GATEWAY_ENABLED`, with cookie + CSRF context and org owner parity) and exempted W2 `/v1/*` paths (`/v1/rooms/:roomId/a2a`, `/v1/approvals/callbacks/*`) in `apps/api/src/index.ts`. Verified W2 endpoints succeed when `V7_GATEWAY_ENABLED="0"` while V7 `/v1/me` stays `404`.
  - **HIGH-2:** Tightened `apps/api/src/w2-sandbox-adapter.ts` to block `$` expansion and flag/path injection (`-e`, `--eval`, `--import-mode`, `=`, `..`, leading `/`) across allowlisted binaries. Verified `403` for dangerous inputs.
  - **MED-3:** Enforced estimated cost floor (`enforceFloorEstimated: true`) and org-owned `employee_id` verification on `POST /cost/charge` + conditional `INSERT ... WHERE NOT EXISTS` atomic guard when no budget row exists at read time. Verified `402 BUDGET_CAP_REACHED` and `404` on foreign employee ID.
  - **MED-4:** Upgraded custom directory `endpoint_url` and A2A `pushNotification/set` SSRF validation to `resolveAndAssertSafeWebhookUrl` (DoH resolution check). Verified `400 SSRF_BLOCKED_RESOLVED_PRIVATE_IP` when resolving to `127.0.0.1`.
  - **MED-5:** Tightened `apps/api/src/w2-dag-planner.ts` (`AND status IN ('draft', 'approved')` on materialize, `404` when `failed_task_id` is not in plan, `409` on completed task fallback, `resumed.decision === "ALLOW"` guard, `plan.approved_by` fallback).
  - **LOW-6/7/8:** Auto-disabled invalid cron schedules (`enabled = 0`), denied A2A `tasks/send` on `TaskDO.create` denial, and made `W2RuntimePage` DAG node editor read-only when `status !== 'draft'`.

## 9. Masterplan Wave W2 Criteria Mapping

| Item                                                                               | Status | Evidence                                                                                                                                                     |
| ---------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| W2-1 Agent Directory (`13` built-in + custom + 1-click install)                    | ĐẠT    | `apps/api/src/w2-agent-directory.ts`, `w2-runtime-interop.test.ts` (`4/4` pass), `W2RuntimePage.tsx`                                                         |
| W2-2 MCP modern (Resources, Subscriptions, Elicitation) + A2A v1                   | ĐẠT    | `apps/api/src/w2-mcp-a2a.ts`, `@modelcontextprotocol/sdk` Client interop test + `tasks/send                                                                  | get | cancel | pushNotification/set` |
| W2-3 Searchable Room Memory (`tags`, `milestones`, FTS5)                           | ĐẠT    | `migrations/0062_w2_room_memory_tags_milestones.sql`, `apps/api/src/w2-memory-search.ts`, `mcp-m1.test.ts` (`8/8` pass)                                      |
| W2-4 Dynamic DAG Planner (decompose -> edit -> approve -> materialize -> advance)  | ĐẠT    | `apps/api/src/w2-dag-planner.ts`, 3-provider 5-task DAG completion in `w2-runtime-interop.test.ts`                                                           |
| W2-5 Model Cost & Budget Guard                                                     | ĐẠT    | `apps/api/src/w2-cost-guard.ts`, `402 BUDGET_CAP_REACHED` & report verification                                                                              |
| W2-6 Approval Queue for Risky Actions                                              | ĐẠT    | `apps/api/src/w2-risky-approvals.ts`, self-approval guard on `merge`, HMAC Slack/Telegram callback                                                           |
| W2-7 Room Schedules & Periodic Tasks                                               | ĐẠT    | `apps/api/src/w2-schedules.ts`, cron parser + budget-aware execution in `w2-runtime-interop.test.ts`                                                         |
| W2-8 Safe Sandbox Adapter (`CF_SANDBOX` / mock + strict allowlist)                 | ĐẠT    | `apps/api/src/w2-sandbox-adapter.ts`, allowlist pass (`201`) + shell/flag injection denied (`403`)                                                           |
| W2 Acceptance Criterion (3 providers complete 5-task DAG; cost & approval visible) | ĐẠT    | `apps/api/test/w2-runtime-interop.test.ts` (`4/4`), `apps/web/tests/v8-ui/w2-agent-runtime.spec.ts` (`5/5`), CI checks local pass (remote CI pending PR #80) |
