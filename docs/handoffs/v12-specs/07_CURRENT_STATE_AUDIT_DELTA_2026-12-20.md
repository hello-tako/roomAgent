# Kumiro V12 — Current-state audit delta

**Audit timestamp:** 2026-12-20, local repository time 08:xx +09:00
**Branch:** `v12/m3-protocols`
**HEAD:** `be81e2530e0fcb7022300abb65660a64b2d29805` (`fix(m3): harden MCP events and moderation boundaries`)
**Remote relation:** ahead of `origin/v12/m3-protocols` by 3 commits
**Scope:** repository audit and specification only. No production deploy, main merge, secret change, production flag change, migration change, or Cloudflare mutation.

## 1. Handoff integrity and repository state

The handoff was read from `/tmp/kumiro-check.vFKVMk6F/src/CODEX-HANDOFF-20261220.md` because it is absent from the current worktree. The repository copy was not restored to avoid overwriting changes made by the previous task process. This is recorded as an audit fact, not a source-of-truth replacement.

At the audit checkpoint:

| Check                                 | Result                       |
| ------------------------------------- | ---------------------------- |
| Current branch                        | `v12/m3-protocols`           |
| Current HEAD                          | `be81e25`                    |
| Commits ahead of origin               | `3`                          |
| Uncommitted files                     | `1`                          |
| Uncommitted file                      | `apps/api/src/w3-threads.ts` |
| Migration files changed               | `0`                          |
| `apps/api/wrangler.jsonc` changed     | `0`                          |
| `handoff/c1-a2/**` changed            | `0`                          |
| Production deploy or secret operation | `0`                          |

The uncommitted W3 change adds moderation preflight to thread creation and replies. It currently queues the body before a thread exists. A queued create therefore has no thread id, title, or root linkage. Keep this change uncommitted until the moderation contract defines pending-thread identity and approval reconciliation.

## 2. Changes already present on this branch

The three-commit delta from `origin/v12/m3-protocols` contains 31 files, 1,416 insertions, and 448 deletions.

- `c498056` added the prior current-state audit and completion specification.
- `e4f11b8` remediated room scope, pairing and console findings, including socket-frame extraction, pending approvals, join SEO/a11y, UI primitives and OAuth consent handling.
- `be81e25` hardened MCP events, push queue handling, moderation boundaries and room socket lifecycle.

These commits improve local behavior. They do not constitute an independent Gate E delta review.

## 3. Verified test and static-check evidence

Evidence captured from the repository and logs is below. Targeted results are regression evidence only.

| Area                                  | Result                                                 | Interpretation                                                                 |
| ------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------ |
| Web M2/M3 targeted suite              | `11/11` tests, 2 files pass                            | Targeted frontend regression set is green                                      |
| API M3 plus staging bootstrap         | `28/28` tests, 6 files pass                            | Targeted backend regression set is green                                       |
| Admin isolated suite                  | `37/37` tests, 5 files pass                            | Full admin package passes when isolated                                        |
| Bridge hardening suite                | `4/4` tests, 1 file pass                               | Isolated bridge regression set passes                                          |
| Web full suite with 30s timeout       | `304/305` tests, 42/43 files pass                      | One deterministic LOC guard remains                                            |
| Web serial suite with default timeout | `295/305` tests, 38/43 files pass                      | Ten failures include timeout/state-leakage behavior                            |
| Full API suite                        | no final result                                        | The 360-second command timed out before Vitest summary                         |
| API typecheck                         | pass                                                   | `tsc --noEmit -p tsconfig.json` and API test config completed with `TYPE_RC=0` |
| Web typecheck                         | pass                                                   | `apps/web` typecheck completed                                                 |
| Format, lint, diff check              | pass at checkpoint                                     | No format/lint/diff-whitespace finding                                         |
| D1 manifest and config preflight      | pass                                                   | Existing migration/config checks remain green                                  |
| Secret safety scan                    | `0` findings across `1,600` checked files              | No checker finding                                                             |
| UI hygiene scan                       | `0` violations                                         | Existing static hygiene checks pass                                            |
| Bundle budget                         | landing `110,681` gzip bytes, web `135,003` gzip bytes | Existing budget remains green                                                  |
| Dependency scan                       | `0` findings                                           | Existing dependency check remains green                                        |

The web full-suite failure is `apps/web/src/console/room/RoomMessageList.tsx` at 601 LOC against a 600 LOC test cap. This is a measurable maintainability blocker, not a product correctness claim.

The API runner emitted MCP SDK missing-sourcemap warnings. They did not fail targeted tests. The full API run timed out and must be rerun after test isolation work before Gate E can be evaluated.

An independent backend rerun also passed `5/5` files and `22/22` tests. It is a narrower M3 set than the logged `6/6`, `28/28` run and does not change the Gate E status.

## 4. Current code inventory

The current inventory contains 308 TypeScript/TSX files and approximately 280,426 lines across `apps/api/src`, `apps/web/src`, and `durable-objects`.

Largest hotspots are:

| File                                           |   LOC |
| ---------------------------------------------- | ----: |
| `apps/api/src/v10-protocol-mesh.ts`            | 7,389 |
| `durable-objects/room/src/room-do.ts`          | 6,567 |
| `apps/api/src/mcp-route.ts`                    | 5,738 |
| `apps/api/src/w7-team-enterprise-growth.ts`    | 5,467 |
| `apps/api/src/v10-compliance-siem-watchdog.ts` | 4,949 |
| `durable-objects/task/src/task-do.ts`          | 4,536 |

`apps/api/src/ultra-flags.ts` contains 78 feature flags. The flags audited here default to `"0"`. Default-off is rollout safety, not proof that the capability is complete or production-verified.

## 5. Backend delta findings

Independent source review found the following residual blockers.

| ID     | Finding                                                                                                                                                                                               | Location                                                                                                       | Required closure                                                                                                  |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| BE-C1  | Cross-room Knock & Pair rejection returns `401 SESSION_INVALID` for a room mismatch where the policy contract requires a scope-safe authorization response.                                           | `apps/api/src/v11-knock-pair.ts:363-382`                                                                       | Define and test the stable cross-room status without leaking session validity.                                    |
| BE-H1  | Approver token scopes are not intersected with the employee's effective permission. Empty scope can fall back to `DEFAULT_READ_ONLY_SCOPES`.                                                          | `apps/api/src/v11-knock-pair.ts:473,999-1017`                                                                  | Compute effective scopes from the current employee role and reject over-privileged approval tokens.               |
| BE-M2  | `max_active_agents` is checked separately from `createEmployee`, leaving a non-atomic provisioning boundary.                                                                                          | `apps/api/src/v11-knock-pair.ts:990,1082`                                                                      | Make quota check and employee creation one atomic operation with conditional rollback and audit ordering.         |
| BE-H2  | W3 thread-create moderation queues the body before a thread exists.                                                                                                                                   | `apps/api/src/w3-threads.ts:344-369`                                                                           | Define pending thread identity, root/title preservation and approval reconciliation before committing the change. |
| BE-M3  | Moderation approval writes into the room but does not create the queued thread.                                                                                                                       | `apps/api/src/v11-moderation.ts:505`                                                                           | Persist the approved thread/reply through the same repository/DO path as direct writes.                           |
| BE-H2c | Hosted runner and starter-agent paths call `postMessage` directly. RoomDO then rejects the write instead of applying the moderation queue.                                                            | `apps/api/src/*hosted-runner*`, `apps/api/src/v9-starter-agent.ts`, `durable-objects/room/src/room-do.ts:1884` | Route every alternate write path through the shared read-only, moderation and room-scope policy.                  |
| BE-H2b | MCP `room_emit_activity` and `room_request_input` verify employee scope but do not show the same read-only/moderation gate as the primary room write. `room_note` already checks read-only in RoomDO. | `apps/api/src/mcp-route.ts:3779+`, `durable-objects/room/src/room-do.ts:1641-1646`                             | Decide the product policy for these adjacent writes and add explicit gates or a documented non-message exception. |

Additional residual items from the 16-point M3 checklist remain open.

| ID     | Finding                                                                                                                                                                                         | Location                                                               | Required closure                                                                                                       |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| BE-H4  | Bounded MCP response timeout is reset on every `reader.read`, so a slow-loris stream can exceed the intended total deadline.                                                                    | `apps/api/src/v11-mcp-events.ts:127-143,361`                           | Use one absolute deadline for the complete response body.                                                              |
| BE-H5  | Bridge wake calls set `includeMcpEvents: true` at selected call sites. The current review did not reproduce a leak, but event visibility is not proven consistent with `allowAgentWakes=false`. | `durable-objects/room/src/room-do.ts:2124,2146`                        | Add an explicit policy test covering disabled inbound wakes, system wakes and MCP subscribers.                         |
| BE-M3b | Pause/mute is not checked before moderation enqueue. W3 replies can return `202` before linked-task validation and later resolve as a room message with a null linked task.                     | `apps/api/src/v11-moderation.ts`, `apps/api/src/w3-threads.ts:580-635` | Validate pause/mute, linked task and create-task atomically before queueing.                                           |
| BE-M6  | RoomDO has a missing-table path that is handled as enqueue/delivery rather than a clear fail-closed result.                                                                                     | `durable-objects/room/src/room-do.ts:5015`                             | Make missing storage state explicit, observable and safe to retry.                                                     |
| BE-L1  | Push queue path lacks the required `enc:v2:` prefix check.                                                                                                                                      | `apps/api/src/push-queue.ts:602`                                       | Reject unversioned or malformed encrypted values before decrypt.                                                       |
| BE-L4  | Signature, mention filtering and secret fallback branches still accept invalid formats or unsafe fallback behavior.                                                                             | `apps/api/src/push-queue.ts:388-396,424-429,437-441,1111-1143`         | Reject conflicting signature formats, avoid legacy fallback for modern targets and match only intended mention events. |

The branch has not earned `0C / 0H / 0M`. The findings above require code, regression tests and an independent delta review. No production-ready label is valid while they remain open.

## 6. Frontend delta findings

The prior M3 remediation covers the main RoomPage, pending approval, socket parser, join page and OAuth consent paths. Remaining proof gaps are visual and behavioral.

- `RoomMessageList.tsx` exceeds the 600 LOC guard by one line.
- The web serial suite still shows ten failures under the default timeout. The timeout-sensitive cases need isolation diagnosis, not blanket timeout increases.
- The new `Surface`, `IconButton`, and `SkeletonRows` primitives exist, but adoption across console surfaces is incomplete.
- Landing has reduced-motion and scroll-story implementations. No new live visual, Lighthouse, axe, 375px, or dark-mode artifact was captured in this audit.
- Starter agent still contains static `buildStarterWelcomeReply` behavior. M4/T044 remains open until the real runner contract is exercised with explicit fail-closed behavior.

Independent frontend source review adds these residual items.

| ID     | Finding                                                                                                                                                                 | Location                                                                                                                                                                                                    | Required closure                                                                                                     |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| FE-M11 | TOTP-required OAuth handling is implemented in the current route and consent page, but both device-info and device-approve bodies lack adversarial regression coverage. | `apps/api/src/mcp-oauth-route.ts:1581-1590,2556,2719`, `apps/web/src/console/McpOAuthConsentPage.tsx:633-642,840-848`                                                                                       | Add tests for both endpoint bodies, `TOTP_REQUIRED`, `SESSION_INVALID`, button disablement and session preservation. |
| FE-M8  | Pending approval hydration only appends/polls. Resolved events are not parsed or emitted, so two-moderator resolution and reconnect synchronization are incomplete.     | `apps/web/src/console/room/useRoomData.ts:130-154,376-410`, `apps/web/src/console/useRoomSocket.ts:103-116`, `apps/web/src/console/room-socket-frames.ts:204-206`, `apps/api/src/v11-moderation.ts:623-693` | Add resolved frame handling, reconnect refresh and the two-moderator regression flow.                                |
| FE-H3  | Universal Connect Agent modal resets its request sequence on remount. An A→B→A or close/reopen race can let an older response overwrite the current request.            | `apps/web/src/console/UniversalConnectAgentModal.tsx:74,95-102,183-208`                                                                                                                                     | Keep a monotonic request sequence and test two reversed promises.                                                    |
| FE-M12 | Room data/socket reset is vulnerable to A=100, B=7 sequence leakage because `lastSeq` is retained across room transitions.                                              | `apps/web/src/console/room/useRoomData.ts:206-232,395-410`, `apps/web/src/console/useRoomSocket.ts:55-75`                                                                                                   | Reset sequence state before subscribing to the new room and assert the new hello sequence.                           |
| FE-M2  | `ConsoleApp` main shell does not carry the locale/theme attributes already applied by `ConsoleRoutes`.                                                                  | `apps/web/src/ConsoleApp.tsx:44-51`, `apps/web/src/console/ConsoleRoutes.tsx:307-309`                                                                                                                       | Apply one shell-level source for locale and theme.                                                                   |
| FE-M2b | Legacy `/join` lacks the language and theme switchers present in `/app/join`.                                                                                           | `apps/web/src/ConsoleApp.tsx:44-51`                                                                                                                                                                         | Share the standalone shell controls or explicitly document the legacy route exception.                               |
| FE-M7  | Pending approval draft does not reset when editing the same item again.                                                                                                 | `apps/web/src/console/room/PendingApprovalCard.tsx:23,109`                                                                                                                                                  | Reset draft from the current approval id on every edit entry.                                                        |
| FE-L6  | Knock & Pair UI tests still use a 300-second TTL and a `{ok:true}` ping assertion, and verify only one WebSocket.                                                       | `apps/web/src/test/v12-m3-knock-pair-ui.test.tsx:289,345,456,496-497,595`                                                                                                                                   | Assert the actual TTL, ping/pong semantics and both socket participants.                                             |
| FE-L5  | MCP device approval retains pre-existing localization, title/main landmark and mobile sizing gaps.                                                                      | `apps/web/src/console/McpDeviceApprovePage.tsx`                                                                                                                                                             | Add EN/VI/JA copy parity, a page landmark and the 375px accessibility check.                                         |

## 7. M3 exit gate

M3 remains **WIP**.

Required before M4 starts:

1. Close BE-C1, BE-H1, BE-M2, BE-H2, BE-M3, BE-H2b, BE-H2c, BE-H4, BE-H5, BE-M3b, BE-M6, BE-L1 and BE-L4 with focused tests.
2. Fix or intentionally split `RoomMessageList.tsx`, then keep the 600 LOC guard green.
3. Diagnose web serial failures and API full-suite timeout with clean per-file state.
4. Run the full API, web, admin and bridge suites repeatedly without hidden retries.
5. Run independent Gate E delta verification and record `0C / 0H / 0M`.
6. Attach test logs, commit IDs and reviewer identity to the execution log.

Targeted passes cannot substitute for these exit conditions.

## 8. M4–M6 completion specification

### M4 — Email-to-Room and Hosted Runner V2

- Add migration `0135` only after M3 Gate E closes.
- Bound email body and delimiter parsing, enforce double opt-in and loop prevention.
- Fail closed when Neo.FPT.ai credentials are absent or invalid.
- Use one runner budget engine with a maximum of five tool rounds, bounded timeout, cost guard and stream schema tests.
- Acceptance requires unit, integration, fixture E2E and staging-email evidence.

### M5 — Integration consolidation

- Assign one owner to each chat bridge, webhook queue, schedule, pack, push and public-share capability.
- Remove or explicitly version legacy paths after compatibility tests.
- Prove Unicode VI/JA PDF output and privacy export/delete queue behavior.
- Acceptance requires no unowned split-brain capability and a rollback note per removed path.

### M6 — Staging proof

- Run landing-to-signup, onboarding, room creation, agent join, checkout, billing, revoke and deletion flows on staging.
- Use real Dodo `$1`, email delivery, Neo, email-created rooms and Meta Muse, Manus Cue and Hark pairing only with owner approval.
- Capture timestamped logs, screenshots, Lighthouse mobile, accessibility, reconnect, replay and load-test artifacts.
- Gate F remains unrun until those external dependencies are available.

### Production-readiness gate

Production requires legal, support, pricing, retention, incident and rollback review, secret rotation plan, Dodo reconciliation and an explicit user command to deploy. This audit performed none of those operations.

## 9. Immediate next actions at the original checkpoint

The following list records the required actions before the M3 remediation refresh. Section 11 supersedes implementation items already closed in the current worktree.

1. Keep `apps/api/src/w3-threads.ts` uncommitted until the pending-thread contract is resolved.
2. Fix the M3 blockers listed in Section 5 through a separate authorized code task.
3. Add the exact regression tests and rerun the full suites in clean isolation.
4. Update `05_EXECUTION_LOG.md` with the next commit, test artifacts, reviewer and Gate E decision.
5. Do not restore the missing handoff file automatically. If the owner wants it tracked, restore it as a deliberate documentation change after checking the source copy.

## 10. Audit decisions

- Code was not modified by this audit. The only pre-existing uncommitted code is recorded and left untouched.
- The missing repository handoff was not restored to avoid overwriting task-process changes.
- Targeted green tests were reported as targeted evidence, never as a full Gate E pass.
- No live dependency was marked verified without staging or production evidence.

---

## 11. Audit refresh after M3 remediation

**Refresh timestamp:** 2026-12-20 13:07 +09:00
**Branch:** `v12/m3-protocols`
**HEAD:** `be81e2530e0fcb7022300abb65660a64b2d29805`
**Worktree:** 31 tracked files modified plus this audit file untracked. The 31-file diff is `1,403` added and `294` deleted lines.
**Safety boundary:** no main merge, production deploy, production secret/flag change, migration edit, or Cloudflare mutation.

The findings in Sections 5–6 are the earlier checkpoint. Current source review and the new regression suites close the M3 implementation items that were changed in this worktree. They remain historical findings until an independent Gate E reviewer records a clean delta verdict.

### Current implementation evidence

| Area                         |                 Current result | Evidence                                                                            |
| ---------------------------- | -----------------------------: | ----------------------------------------------------------------------------------- |
| API M3 targeted              |     `5/5` files, `24/24` tests | discovery/moderation, Knock & Pair, MCP/webhooks, hosted runner/starter, push queue |
| Discovery moderation         |                    `4/4` tests | targeted Vitest run                                                                 |
| Hosted runner + Starter      |                  `15/15` tests | targeted Vitest run                                                                 |
| Web focused                  |                  `31/31` tests | room chat, room UX, Knock & Pair UI, W1 UX                                          |
| Web full                     | `43/43` files, `313/313` tests | full Vitest run                                                                     |
| Domain plans                 |                  `10/10` tests | plan entitlement regression suite                                                   |
| API typecheck                |                  `0` exit code | `tsc --noEmit`                                                                      |
| Web typecheck                |                  `0` exit code | web TypeScript check                                                                |
| Changed-file ESLint          |                   `0` findings | lint run                                                                            |
| `git diff --check`           |                           pass | whitespace check                                                                    |
| Secret scan                  |   `0` findings / `1,600` files | secret-safety checker                                                               |
| UI hygiene                   |                 `0` violations | UI hygiene checker                                                                  |
| D1 manifest/config preflight |                           pass | manifest, plan, config checks                                                       |
| `RoomMessageList.tsx`        |                      `599` LOC | under the 600 LOC guard                                                             |

The full API suite was started with one worker and a 10-minute timeout. The latest log reached `g4-approvals.test.ts` with `16` tests and `1` failure (`keeps employee-triggered agent wakes independent of outbound policy`) before a final suite summary. Until that test is isolated and the full suite returns a clean summary, API Gate B remains open.

### M3 code-path closure observed in source

- W3 pending thread creation preserves pending identity, title, root linkage and linked-task resolution through approval.
- Hosted Runner and Starter Agent route `approve_before_post` through moderation, reject `read_only` before provider/budget work, and emit `PENDING_APPROVAL` acknowledgements.
- Knock & Pair intersects requested scopes with effective employee permissions, fails closed for empty scope and rejects malformed or non-`enc:v2:` room tokens.
- MCP callback body reads use one absolute response deadline.
- Push delivery requires versioned `enc:v2:` payloads, strict signature kind, and filtered mention events.
- Standard and Business/Enterprise Dodo product mapping uses uniqueness resolution and fails closed on duplicate or cross-tier collisions.
- Frontend handles pending-approval resolved events, title-only thread rendering, stale hydration, room A→B cursor reset, TOTP routing and Universal Connect request sequencing.

### Gate status at refresh

| Gate                         | Status  | Reason                                                                                                     |
| ---------------------------- | ------- | ---------------------------------------------------------------------------------------------------------- |
| A Spec/fail-on-old           | PARTIAL | Targeted regressions exist. Full fail-on-old matrix not recorded.                                          |
| B Static/unit                | PARTIAL | Static checks and targeted suites pass. API full suite has one unresolved test and no final clean summary. |
| C Real Playwright + axe      | NOT RUN | No new real-backend artifact in this refresh.                                                              |
| D Visual inspection          | NOT RUN | No new Light/Dark × VI/EN screenshot artifact in this refresh.                                             |
| E Independent delta reviewer | OPEN    | No reviewer result with a clean `0C / 0H / 0M` verdict recorded.                                           |
| F Staging/live               | NOT RUN | External Dodo, email, Neo and agent credentials remain owner-gated.                                        |

**Commercial readiness decision:** implementation progress is measurable, but the branch is not `production-ready` and must not be labelled `VERIFIED_LIVE`. Close the API full-suite failure, obtain independent Gate E, then schedule Gate F staging evidence before any production decision.

## 12. Verification refresh after full-suite and Glass-Box fixes

This section supersedes the unresolved API result in Section 11. It records local evidence only.

| Check                                     | Result                                                                     |
| ----------------------------------------- | -------------------------------------------------------------------------- |
| API full suite, isolated runtime workers  | `153/153` files, `950/950` tests pass                                      |
| G4 approvals + MCP/webhooks recheck       | `20/20` tests pass                                                         |
| Glass-Box moderation/read-only recheck    | `2/2` files, `18/18` tests pass                                            |
| API typecheck                             | `API_TYPE_RC=0`                                                            |
| Migrations/config/secret/UI static checks | previously pass, unchanged migration set, secret `0/1,600`, UI hygiene `0` |
| Branch/worktree                           | `v12/m3-protocols`, HEAD `be81e25`, ahead `3`, no migration changes        |

The Glass-Box boundary now checks active room membership, room-role read-only, employee `moderation_mode`, room state and mute state before activity or elicitation writes. `read_only` returns `AGENT_READ_ONLY`. `approve_before_post` remains limited to reviewable chat messages and is rejected for unreviewable live frames.

The API full suite still emits known Miniflare workflow and MCP SDK sourcemap warnings. They did not fail the isolated run. Web/admin reruns and an independent Gate E delta review remain open. Gate F remains owner-gated and unrun.

## 13. Final local M3 delta refresh — `2026-12-20 13:49 JST`

This section records the latest local evidence after the reservation-recovery and MCP legacy-join fixes.

| Check                   | Result                                                                                                          |
| ----------------------- | --------------------------------------------------------------------------------------------------------------- |
| Worktree                | `45` paths (`44` tracked modified, `1` untracked audit delta), tracked diff `2,694` additions / `783` deletions |
| API focused             | `7/7` files, `54/54` tests pass                                                                                 |
| Web full                | `43/43` files, `314/314` tests pass                                                                             |
| Web focused             | `29/29` tests pass                                                                                              |
| API/web typecheck       | pass                                                                                                            |
| Changed-file ESLint     | pass                                                                                                            |
| Prettier                | pass                                                                                                            |
| `git diff --check`      | pass                                                                                                            |
| D1 manifest/plan/config | pass                                                                                                            |
| Secret scan             | `0/1,600` findings                                                                                              |
| UI hygiene              | `0` violations                                                                                                  |
| Dependency scan         | `0/352` findings                                                                                                |
| Gate E backend          | `0C / 0H / 0M / 1L`                                                                                             |
| Gate E frontend         | `0C / 0H / 0M`                                                                                                  |
| Gate E combined         | `0C / 0H / 0M`                                                                                                  |
| Gate F staging/live     | not run, owner-gated                                                                                            |

The backend LOW concerns retry metadata consistency when an already-reserved guest employee is reused. It does not change token scope, room scope or privilege checks. No production-ready or `VERIFIED_LIVE` label is assigned. External Dodo, email, OAuth, Neo.FPT.ai and real-agent evidence remain required for Gate F.

Safety confirmation. `git diff --name-only` contains `0` migration files and no production Wrangler, secret or flag changes. Branch remains `v12/m3-protocols` at `be81e25`, ahead of origin by `3` commits.

## 14. Post-review seat-retry fix — `2026-12-20 18:15 JST`

The M3 focus run exposed a real commercial boundary bug. With billing enforcement enabled and the Free active-agent limit reached, re-approving a crash-reserved guest returned `402 PLAN_LIMIT_REACHED` because the entitlement check counted the employee being reused. The route now excludes `claim.approved_employee_id` from that check, updates the reused guest metadata only after the winning token insert, and fails closed if that metadata update does not apply.

| Check                                 | Result                                                          |
| ------------------------------------- | --------------------------------------------------------------- |
| M3 API focus                          | `7/7` files, `54/54` tests pass                                 |
| Knock & Pair recovery regression      | full-seat retry pass, missing-reservation reseed pass           |
| API typecheck                         | pass                                                            |
| Changed-file ESLint                   | pass                                                            |
| Prettier + `git diff --check`         | pass                                                            |
| API full-suite clean baseline         | `153/153` files, `954/954` tests, `186.43s`, `0` failures       |
| Follow-up parallel full-suite attempt | not counted, Miniflare workflow collisions/network cancellation |
| Gate E after this code change         | re-review required                                              |
| Gate F staging/live                   | not run, owner-gated                                            |

The prior Gate E verdict predates this seat-retry patch. It remains evidence for the earlier delta only. A fresh independent review must cover `v11-knock-pair.ts` and its regression before M3 can claim a current Gate E pass.

### API full-suite refresh — `2026-12-20 18:16 JST`

The post-fix isolated API run completed cleanly with `153/153` files and `954/954` tests in `186.43s`, `0` failures, `--retry=0`. This supersedes the earlier `950/950` local baseline for the current worktree. Miniflare workflow/RPC disposal and MCP SDK missing-sourcemap messages remained warnings only.

### Final API full-suite refresh — `2026-12-20 18:25 JST`

After restricting seat exclusion to a verified active guest reservation, the clean API run completed with `153/153` files and `954/954` tests in `192.19s`, `0` failures, `--retry=0`. Web remains `43/43` files and `314/314` tests. Domain remains `12/12` files and `89/89` tests. Bridge remains `9/9` files and `106/106` tests.

The admin package's plain Vitest command was intentionally excluded because it loads the Playwright E2E directory. Its supported E2E command is `pnpm test:e2e`.
