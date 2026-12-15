# Wave W3 Self-Check Report (Ultra Gate 1–9)

- **Branch:** `ultra/w3-integration` (stacked on `ultra/w2-integration`)
- **Commit (fixes):** `fff7c288cd2776e44b116decafccf790215d675e` (`W3-fix: xử lý toàn bộ phát hiện review W3`)
- **Migrations:** `0070_w3_collab_documents.sql` – `0079_w3_reserved_slot.sql` (`0001..0069` SHA-256 unchanged)
- **Default-OFF Flags:** `W3_CRDT_COLLAB_ENABLED`, `W3_RICH_ARTIFACTS_ENABLED`, `W3_ARTIFACT_REVIEW_ENABLED`, `W3_THREADS_ENABLED`, `W3_SHARE_EXPORT_ENABLED` (all `"0"` by default in `apps/api/src/ultra-flags.ts` and `docs/flags.md`)

## 1. Test Suite (`pnpm test`)

- Command: `pnpm test` (`pnpm -r --if-present test && node --test scripts/test-g7-staging.mjs scripts/test-g7-agents.mjs scripts/test-backup-d1-fts5.mjs scripts/test-load-rooms.mjs`)
- Result: **PASSED (exit 0)**
  - Workspace Vitest suites: **790 passed** (`apps/api` `491`, `durable-objects/*` `97`, `apps/web` `83`, `packages/domain` `74`, `packages/policy` `17`, `apps/admin` `14`, `packages/agent-client` `12`, `packages/bridge`/`packages/schemas` `2`; floor benchmark: `768`, W2 count: `783`)
  - Node script suites (`scripts/test-*.mjs`): **58 passed, 0 failed**
  - Combined total: **848 passed, 0 failed** (including `apps/api/test/w3-collab-artifacts.test.ts` `4/4` and `apps/web/src/test/w3-console.test.tsx` `3/3`)

## 2. Typecheck, Lint, Format (`pnpm typecheck && pnpm lint && pnpm format`)

- `pnpm typecheck`: **PASSED** across all 17 workspace projects with `typecheck` scripts.
- `pnpm lint` (`eslint .`): **PASSED** (0 errors, 0 warnings).
- `pnpm format` (`prettier --check .`): **PASSED**.

## 3. Migrations, D1 Preflight, Secret Safety, Operator & Offline Gates

- `python3 scripts/test-migrations.py`: **Ran 19 tests — OK** (includes `W3PopulatedDatabaseMigrationTests` preserving existing tasks, rooms, billing subscriptions).
- `python3 scripts/test-d1-preflight.py`: **Ran 20 tests — OK**.
- `python3 scripts/d1_preflight.py manifest`: `{"manifest": "deploy/d1/migrations.manifest.json", "result": "PASS"}`.
- `node handoff/c1-a2/operator/secret-safety.mjs`: `SECRET_SAFETY_OK checked=861 findings=0`.
- `node handoff/c1-a2/operator/c1-runner.mjs --verify-bundle`: `BUNDLE_CONSISTENT_NOT_APPROVED`.
- `TMPDIR=/private/tmp pnpm test:operator`: **379 passed, 0 failed**.
- `node scripts/check-deps-security.mjs`: `{"ok": true, "workspaces_checked": 18, "packages_checked": 410, "findings": []}`.
- `node scripts/smoke-kumiro.mjs --offline`: **7/7 public routing assertions passed**.

## 4. App Builds & Bundle Budget

- `pnpm --filter @ai-company/landing build`: **PASSED**. Initial JS gzip unchanged:
  - `index-FTMplm5n.js`: `56,726 B` gzip
  - `LandingApp-DfByMg1y.js`: `38,063 B` gzip
  - `vendor-react-DxE1QfRW.js`: `82,887 B` gzip
  - Total landing initial entry JS: **`177,676 B` gzip** (`< 200 KB` gzip budget; `apps/landing/**` untouched).
- `pnpm --filter @ai-company/web build`: **PASSED** (`W3CollabPage` lazy chunk `75.02 kB` raw / `16.02 kB` gzip).
- `pnpm --filter @ai-company/admin build`: **PASSED** (`264.04 kB` raw / `82.27 kB` gzip).

## 5. Multi-Viewport Playwright & Accessibility

- `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" pnpm --filter @ai-company/web exec playwright test --config playwright.v8.config.ts`: **36 passed (41.0s)** across `375`, `390`, `430`, `768`, `1280` viewports.
- `apps/web/e2e/w3-collab-artifacts.spec.ts`: **5/5 viewports passed**, horizontal overflow = `0`, axe `serious_or_critical = 0` (`artifacts/w3/manifest.json` written; `artifacts/w0..w2/manifest.json` unchanged).
- `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" pnpm --filter @ai-company/admin test:e2e`: **5 passed (3.8s)**.

## 6. Immutable Files Check (`git diff --stat`)

- `migrations/0001..0069` SHA-256 comparison against `ultra/w2-integration`: **0 files changed**.
- `apps/api/wrangler.jsonc`, `handoff/c1-a2/**`, and `apps/landing/**` diff vs `ultra/w2-integration`: **0 files changed**.
- Binary screenshots (`.png`, `.webm`, `.zip`): gitignored; only `artifacts/w3/manifest.json` committed.

## 7. Diff Secret / Email / Real ID Scan

- `git diff ultra/w2-integration` token/email/secret pattern scan: **`SECRET_GREP_0_HITS`**.

## 8. Independent Reviewer Verification

- Reviewer (`W3 Independent Code Reviewer`, conversation `0efc4b64-5d14-4b9b-b7db-4ed8eef50e36`) identified **4 HIGH, 4 MED, 5 LOW** issues. All **4 HIGH** and **4 MED** issues were resolved and verified by regression tests (`enforces W3 reviewer security invariants` in `apps/api/test/w3-collab-artifacts.test.ts` and `w3-console.test.tsx`):
  - **HIGH-1:** Added shared memoization + step budget (`MAX_FORMULA_EVAL_STEPS = 10_000`) + parse depth cap (`32`) in `apps/api/src/w3-rich-artifacts.ts`, plus memoization/step/range bounds & `computed_cells` usage in `apps/web/src/console/W3CollabPage.tsx`.
  - **HIGH-2:** Raised `MIN_PASSWORD_LEN` to `8` and enforced per-share 5-attempt/5-minute brute-force lockout (`429 RATE_LIMITED`, `Retry-After: 300`) via `rate_limit_events` inside `resolvePublicShare` in `apps/api/src/w3-share-export.ts` (active regardless of `W1_RATE_LIMIT_ENABLED`).
  - **HIGH-3:** Returned full `thread` / `share` records alongside existing response fields in `POST .../summarize` and `POST .../revoke`, and merged updates without clearing `messages`/title/share attributes in `W3CollabPage.tsx`.
  - **HIGH-4:** Replaced unauthenticated export anchor links with `downloadArtifactExport(...)` sending `Authorization: Bearer <token>` + `credentials: "include"` from `apps/web/src/api/w3.ts`.
  - **MED-1:** Added `AND version < ?` optimistic monotonic version guard + `loadDoc` fallback on D1 CRDT updates in `apps/api/src/w3-crdt-collab.ts`.
  - **MED-2:** Enforced `kind === 'media'` and `AND review_status != 'published'` on media uploads, `AND current_version = ?` on `PUT` / `POST /review`, and automatic `approved -> draft` reset on modification in `apps/api/src/w3-rich-artifacts.ts`.
  - **MED-3:** Bounded `text_delta.insert`, merged `plainText <= 600_000` inside `RoomDO.w3CollabSync`, and `data_b64` length prior to `atob`.
  - **MED-4:** Added SQL `LIMIT` bounds across cursor, review, comment, thread message, and share queries.

## 9. Masterplan Wave W3 Criteria Mapping

| Item                                                                                              | Status | Evidence                                                                                                    |
| ------------------------------------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------- |
| W3-1 Yjs CRDT on RoomDO + cursors + history + restore                                             | ĐẠT    | `RoomDO.w3CollabSync`, `apps/api/src/w3-crdt-collab.ts`, `W3CollabPage.tsx`, `w3-collab-artifacts.test.ts`  |
| W3-2 6 Rich Artifact types (`doc`, `board`, `code`, `canvas`, `media` R2, `sheet`)                | ĐẠT    | `apps/api/src/w3-rich-artifacts.ts`, R2 PNG upload/fetch + formula evaluator + MIME allowlist               |
| W3-3 Artifact Review workflow (`draft -> in_review -> approved -> published`) & anchored comments | ĐẠT    | `w3-rich-artifacts.ts`, human-only approve/publish + edit-after-approve reset + comment resolve             |
| W3-4 Message Threads, Task Linking & Deterministic Summary                                        | ĐẠT    | `apps/api/src/w3-threads.ts`, `TaskDO` creation/link + extractive summary                                   |
| W3-5 Expiring Password-Optional Share Links & PDF/Markdown/ZIP Export                             | ĐẠT    | `apps/api/src/w3-share-export.ts`, `%PDF-1.4` + `xref` + `%%EOF`, Markdown, CRC-32 `PK\x03\x04` ZIP         |
| W3 Criterion (2 humans + 2 agents concurrent edit 0 lost chars; valid PDF export)                 | ĐẠT    | `w3-collab-artifacts.test.ts` (`4/4`), `w3-console.test.tsx` (`3/3`), `w3-collab-artifacts.spec.ts` (`5/5`) |
