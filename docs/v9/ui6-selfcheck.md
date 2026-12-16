# Kumiro V9-UI-6 — Commercial UI Upgrade Self-Check & Acceptance Report

**Branch:** `v9/neon-ui-wave2-studios` (isolated worktree `/private/tmp/roomAgent-v9-ui-w2`, base `8a7287c`)  
**Scope Guarantee:** `0%` backend/migration/deploy/flag/existing-test overlap (`0` bytes modified in `apps/api/**`, `durable-objects/**`, `packages/domain/**`, `packages/policy/**`, `packages/connect/**`, `migrations/**`, `deploy/**`, `docs/flags.md`, `handoff/c1-a2/**`, or any pre-existing test file).  
**Theme Contract:** `100%` semantic CSS custom properties (`var(--k-*)` and Admin theme variables), `0` hardcoded `#hex`/`rgb()`/`rgba()`/`hsl()`/`hsla()` literals outside `packages/brand/src/tokens.{css,ts}`, `0` `prefers-color-scheme: dark` overrides, dual-theme verified in both **Optical Alabaster Light** and **Optical Obsidian Dark** (`data-theme="dark"`).

---

## 1. Deliverables Summary (All 4 Pillars Complete)

### Pillar A — Smart Room Studio Composer & Progressive Disclosure (`Focus Mode` vs `Operator Mode`)

- **`apps/web/src/console/RoomComposerMenus.tsx`**:
  - Structured `/` Command Builder supporting `/assign`, `/handoff`, `/plan`, `/doc`, `/remember`, `/budget`, and `/worktree` with `ArrowUp`/`ArrowDown` keyboard traversal, `Enter`/`Tab` structured template insertion, `Esc` dismiss, and 1-click selection.
  - Presence-aware `@agent` Mention Picker rendering `<AgentBadgeAvatar />`, live status indicators (`online`, `busy`, `offline`), and agent roles.
- **`apps/web/src/console/room-mode.ts`, `RoomEventCard.tsx`, `RoomPage.tsx`, `ConsoleLayout.tsx`, `shared/ui.tsx`**:
  - `Focus Mode` vs `Operator Mode` toggle in Room Header, global `Alt+Shift+O` shortcut, and `Cmd+K` Command Palette action, persisted in `localStorage["kumiro:room-mode"]` with cross-tab `storage` sync.
  - `Focus Mode` keeps conversation, task actions, and HITL approvals front-and-center while hiding low-level `seq #` / `sha256:` telemetry; `Operator Mode` reveals `seq #`, server-emitted short `sha256:` digests, lease globs & TTL telemetry, and auto-expands Glass-Box trace drawers.

### Pillar B — Zero-Trust, Passkeys, 4-Tier ABAC Simulator, FinOps & OTel Trace Studio (`/app/v9-control`)

- **`apps/web/src/api/v9.ts` & `apps/web/src/console/V9ControlCenterPage.tsx`** (lazy-loaded via `React.lazy`, wired into Sidebar, Workspace Hub, and `Cmd+K`):
  - **Tab 1 — Passkeys & FIDO2 Transaction Step-Up:** Live REST wiring for `GET/DELETE /orgs/:orgId/security/webauthn/credentials`, `POST .../register/options` -> `navigator.credentials.create` -> `POST .../register/verify` (handling both camelCase WebAuthn JSON and live snake_case N3 shapes + COSE `-7`/`-8`/`-257` algorithms), and `GET/PUT .../policy` (`require_for_merge`, `require_for_risky_approval`, `require_for_critical_spend_cents`).
  - **Tab 2 — 4-Tier ABAC Policy & 10,000-Event Blast-Radius Simulator:** Visual rule composer (`FORBID > ESCALATE_HITL > PERMIT`, `SHADOW_ENFORCE` vs `ENFORCE`), `Agent Capability Sandbox` (`max_data_classification`, `allowed_mcp_tools`, `allowed_repo_path_globs`, `egress_domain_allowlist`, `max_spend_microcents_per_turn`) with explicit `Save Sandbox` (`PUT /orgs/:orgId/policies/sandbox`), and **"Run 10,000-Event Dry-Run Simulation"** (`POST /orgs/:orgId/policies/simulate`) rendering `allow_to_deny`, `deny_to_allow`, `escalate_hitl_count`, `unchanged_count`, and `top_affected_actions`.
  - **Tab 3 — FinOps Microcent Router, Circuit-Breaker & KMS Envelope v2:** Department microcent budget ledgers (`GET /orgs/:orgId/finops/summary`), `70%` / `90%` auto-downgrade threshold markers, EWMA & 6-Turn Loop Circuit-Breaker resets (`POST /orgs/:orgId/finops/circuit-breaker/:tripId/reset`), and Per-Org KMS DEK (`enc:v2:`) 90-day rotation (`POST /orgs/:orgId/security/kms/rotate`).
  - **Tab 4 — OTel GenAI Trace Flamegraph, Rubric Eval Gate & 2-Way Ecosystem:** Interactive `gen_ai.*` waterfall flamegraph (`GET /orgs/:orgId/rooms/:roomId/traces/:traceId/flamegraph`) with explicit `Load Trace` submit & race-condition sequence guards, Rubric Eval Gate (`GET .../evals`), Remote OAuth 2.1 MCP Tool Routers (`GET .../mcp/routers`), and 2-Way Figma Spatial Pin canvas preview (`GET .../figma/pins`).
  - Degrades cleanly to commercial preview cards on `404 FEATURE_DISABLED` while surfacing honest error/retry alerts on non-404 failures without leaking fixture data.

### Pillar C — Public Room Replay & Viral PLG `1-Click Fork Pack` (`/replay/:slug` & `/app/replays/:slug`)

- **`apps/web/src/replay/RoomReplayPage.tsx`** (lazy-loaded via `React.lazy` in both `LandingApp.tsx` and `ConsoleRoutes.tsx`):
  - Fetches `GET /v1/public/replays/:slug`; renders `"Replay not found or private"` for unknown slugs without fabricating customer data; displays explicit `"Interactive Architecture Preview"` banner strictly for `architecture-preview` or in-console feature-flag fallback.
  - Timeline scrubbing, step-by-step playback (`Play`/`Pause`, `1x`/`2x`), filters (`All`, `Agent`, `Diff`, `Approval`), conditional `DLP Scrubbed & SHA-256 Verified` vs `Unscrubbed Replay` badge, `<ThemeToggle compact />`, zero nested `<main>` landmarks when embedded inside Console, and **`1-Click Fork Pack to Workspace`** (`POST /orgs/:orgId/replays/:slug/fork`).

### Pillar D — Platform Admin Control Plane v2 (`apps/admin/src/ControlPlaneV2.tsx`)

- Connected to `/control-plane` via `adminApi` (`/admin/v2/*`) with graceful `404` degradation when `V9_DPOP_MERKLE_ADMIN2_ENABLED=0`, `403` revocation handling, and explicit per-panel error alerts on transient failures:
  1. **Status, Incidents & Email Outbox** (`GET /admin/v2/status-outbox`)
  2. **DLQ Inspector & Throttled Bulk Replay** (`GET /admin/v2/dlq`, `POST /admin/v2/dlq/replay-batch`)
  3. **Noisy-Neighbor Leaderboard & 1-Click Surgical Throttle** (`GET /admin/v2/noisy-neighbors`, `POST /admin/v2/tenants/:orgId/throttle`)
  4. **RFC 9162 Merkle Audit & Hash-Chain Verifier** (`GET /admin/v2/orgs/:orgId/merkle-verify`)
  5. **Dual-Control Break-Glass** (`GET /admin/v2/break-glass`, `POST .../request`, `POST .../:id/countersign`) enforcing 2 independent Platform Admins, live 15-minute TTL countdown, and automatic transparent customer audit receipts.

---

## 2. Independent Visual & Accessibility Review Remediation (22/22 Resolved)

An independent reviewer subagent audited the complete diff and Dual-Theme screenshots across all 4 pillars and identified **3 HIGH, 10 MEDIUM, and 9 LOW** findings. Every single finding was fixed and verified:

- **HIGH (3/3 fixed):**
  1. WebAuthn `/register/options` and `/register/verify` payload mapping updated to support both camelCase WebAuthn JSON and live snake_case N3 contracts (`challenge_b64url`, `rp_id`, `user_id`, `public_key_spki_b64`, `authenticator_data_b64url`) plus COSE algorithm mapping (`-8` -> `Ed25519`, `-7` -> `ES256`, `-257` -> `RS256`).
  2. Agent Capability Sandbox comma-separated inputs refactored to raw string drafts with explicit `Save Sandbox` (`PUT /orgs/:orgId/policies/sandbox`) so typing commas/spaces is never stripped mid-edit.
  3. Admin Control Plane v2 Panel 1 stacked cleanly vertically (`v2Panel1Stack`) with wide-table `min-width: 820px` and `nowrap` on technical IDs/numbers, eliminating cramped horizontal columns at `1440px` while maintaining `0px` page overflow at `375px–1440px`.
- **MEDIUM (10/10 fixed):**
  - Null-initialized V9 Control Center states + explicit `ErrorRetryCard` on non-404 errors (zero silent preview fixture leakage).
  - Explicit `Load Trace` form submit + request sequence guard preventing stale OTel trace races.
  - Eliminated nested `<main>` when `RoomReplayPage` mounts inside `ConsoleLayout`, verified by live `axe-core` across all 6 viewports × 2 themes (`console-replay`).
  - Conditional `dlp_scrubbed` badge and honest non-404 error/retry + 401 login redirect on `RoomReplayPage`.
  - Removed client-fabricated FNV hash fallback in `RoomEventCard.tsx` (displays `sha256:` strictly when server-emitted).
  - Wrapped Room timeline filter strip cleanly so `"Leases"` never clips at `375px`/`390px`.
  - Added full `unavailable` / `denied` error branches across all 5 Admin Control Plane v2 panels and semantic `{ tone: "ok" | "error" }` alert banners.
  - Fixed `aria-allowed-attr` on `<textarea>` (kept `aria-expanded` strictly on trigger buttons, `aria-controls` + `aria-activedescendant` on `<textarea>`).
  - Removed side-effect `setPlaying(false)` inside state updater in `RoomReplayPage.tsx`.
  - Added WAI-ARIA `ArrowLeft`/`ArrowRight`/`Home`/`End` keyboard navigation on V9 Control Center tablist and `role="group"` + `aria-pressed` on Admin panel switcher.
- **LOW (9/9 fixed):**
  - Non-duplicated command syntax in `SlashCommandPopover`, `translate="no"` coverage across all technical tokens/digests/SHAs, `"en-US"` numeric formatting, `top_affected_actions` rendering in ABAC dry-run delta, empty states on all 7 lists in `V9ControlCenterPage`, `enc:v2: · v2` KMS display, `formatRemainingTtl` returning `"--:--"` on invalid dates, silent background refresh with `mountedRef` in `ControlPlaneV2`, and `room-mode.ts` cross-tab sync + `Alt+Shift+O` documented in `KeyboardShortcutsModal`.

---

## 3. Automated Verification & Quality Gate Results

| Gate / Check                       | Command                                        |  Result  | Evidence                                                                                                                                                                                                                               |
| :--------------------------------- | :--------------------------------------------- | :------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Formatting                         | `pnpm format:write && pnpm format`             | **PASS** | `All matched files use Prettier code style!`                                                                                                                                                                                           |
| Linting                            | `pnpm lint`                                    | **PASS** | `0` errors, `0` warnings across all packages                                                                                                                                                                                           |
| Typechecking                       | `pnpm typecheck`                               | **PASS** | `18/18` workspace packages + TS SDK `0` errors                                                                                                                                                                                         |
| Web Unit & Invariant Tests         | `TMPDIR=/private/tmp pnpm test` (`apps/web`)   | **PASS** | `24/24` files, `154/154` tests (`r15-light-theme` 3/3, `v9-brand-overhaul` 5/5, `v9-dark-theme` 4/4, `v9-ui6-studios` 8/8)                                                                                                             |
| Admin Unit Tests                   | `TMPDIR=/private/tmp pnpm test` (`apps/admin`) | **PASS** | `2/2` files, `24/24` tests (`admin.test.tsx` 21/21 untouched, `admin-v2.test.tsx` 3/3)                                                                                                                                                 |
| Full Workspace & SDK Tests         | `TMPDIR=/private/tmp pnpm test`                | **PASS** | `apps/api` `112/112` (`637/637`), scripts `78/78`, Python SDK `4/4`, all packages `100%` green                                                                                                                                         |
| Operator Security Suite            | `TMPDIR=/private/tmp pnpm test:operator`       | **PASS** | `379/379` passed, `0` failed                                                                                                                                                                                                           |
| Production Builds                  | `landing`, `web`, `admin` `vite build`         | **PASS** | All 3 production bundles built cleanly (`V9ControlCenterPage` `13.09 kB` gzip lazy, `RoomReplayPage` `4.46 kB` gzip lazy)                                                                                                              |
| Bundle Budget Gate                 | `node scripts/check-bundle-budget.mjs`         | **PASS** | `landing`: `193,065 B` / `204,800 B` (`+11,735 B` headroom); `web`: `260,468 B` / `358,400 B` (`+97,932 B` headroom)                                                                                                                   |
| Playwright Dual-Theme & `axe-core` | `node scripts/capture-v9-ui6-screens.mjs`      | **PASS** | **`96/96` checks passed** (`8` screens × `6` viewports `375/390/430/768/1280/1440` × `2` themes Light/Dark), **`0` horizontal overflows**, **`0` axe-core serious/critical violations**, **`60` PNGs** saved in `docs/v9/ui6-screens/` |

---

## 4. Playwright Visual Evidence Matrix (`docs/v9/ui6-screens/`)

Full machine-readable audit ledger: [`docs/v9/ui6-screens/audit-summary.json`](./ui6-screens/audit-summary.json).

- `room-composer-palette-{light,dark}-{375,390,430,768,1280,1440}.png`
- `v9-control-webauthn-{light,dark}-{390,768,1440}.png`
- `v9-control-abac-{light,dark}-{390,1440}.png`
- `v9-control-finops-{light,dark}-{390,1440}.png`
- `v9-control-otel-{light,dark}-{390,768,1440}.png`
- `public-replay-{light,dark}-{375,390,430,768,1280,1440}.png`
- `console-replay-{light,dark}-{390,1440}.png`
- `admin-control-plane-v2-{light,dark}-{375,390,430,768,1280,1440}.png`
