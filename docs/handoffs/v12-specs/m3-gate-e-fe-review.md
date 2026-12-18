# Adversarial Frontend, UX, A11y & i18n Review — Milestone M3 (`b55c030..7042116`, branch `v12/m3-protocols`)

Scope audited: all frontend/landing/domain changes in `b55c030..7042116` (`apps/web/**`, `apps/landing/vite.config.ts`, `packages/domain/src/asset-surface.ts`, `packages/domain/test/asset-surface.test.ts`), related UI callers (`RoomPage.tsx`, `TasksAndAgentsPages.tsx`, `OnboardingPage.tsx`, `McpOAuthConsentPage.tsx`, `PendingApprovalCard.tsx`, `RoomMessageList.tsx`, `agent-catalog.ts`, `seo.ts`), and backend contracts (`v11-knock-pair.ts`, `v11-moderation.ts`, `v11-discovery.ts`, `push-queue.ts`, `mcp-oauth-route.ts`, `http-guard.ts`, `http-principal.ts`, `control-plane.ts`, `room-do.ts`, `migrations/0134_mcp_events_and_standard_webhooks.sql`). No files were modified.

---

## Verified Passing (for completeness)

- **Zero hardcoded colors** (`#hex`, `rgb(`, `rgba(`, `hsl(`) across all new/modified M3 frontend files; all `--k-*` tokens used (`--k-info*`, `--k-success*`, `--k-warning*`, `--k-danger*`, `--k-accent*`, `--k-shadow-xs`, etc.) exist in `packages/brand/src/tokens.css` with AA-compliant contrast in light and dark modes.
- **`JoinPage.tsx` `?code=` & safety:** `INVITE_CODE_RE = /^KMR-[A-Z2-7-]{12,48}$/` matches `v11-knock-pair.ts:20`; invalid `?code=` values are never reflected (static `copy.queryInvalid` only); zero `room_join` references; zero secrets in URL or prompt; input has `text-[16px] ... md:text-[14px]` (no iOS Safari zoom); `BRAND_URLS.API_URL` correctly resolves to an absolute external API origin (required for external agents pasting `skill.md` / `/v1/pair/*`, unlike the console's relative `/api` BFF); clipboard promise is awaited before showing `"Copied"`; `<h1>` present.
- **Routing parity for `/join`:** Added to `KNOWN_LANDING_ROUTES` (`asset-surface.ts:48`), `BASE_LANDING_ROUTES` (`apps/landing/vite.config.ts:12`), `asset-surface.test.ts:115`, `LandingApp.tsx:249`, `ConsoleApp.tsx:44`, and `ConsoleRoutes.tsx:202,305` (outside `ConsoleLayout` auth guard and in `AUTH_BYPASS_PATHS`).
- **Core `v11.ts` endpoint parity:** Paths, HTTP methods, `credentials: "include"`, `x-csrf-token`, `x-idempotency-key` (both allowed in `http-guard.ts:300`), `invite_id ?? id`, `id ?? claim_id`, `capabilities` array -> `capabilities_json` normalization, `approve`/`reject` response shapes (`employee_id`), `pending-messages` fields (`employee_name`), and `PATCH /employees/:id` `moderation_mode` all match the backend.
- **`isFeatureDisabledError` (`apps/web/src/api/errors.ts:208-212`):** Strictly checks `status === 404 && code === "FEATURE_DISABLED"`; does not swallow `401`, `402`, `403`, `404 NOT_FOUND`, `429`, or `500`.
- **WS `pair.knock` & `lastSeqRef`:** `pair.knock` is parsed as `ephemeral` (`useRoomSocket.ts:211-212,226`) and returns before line 535, so `pair.knock` frames never advance `lastSeqRef`.
- **No fetch storm on `AgentManagementDrawer` open:** Only `getEmployee` runs on open; `rooms`/`push`/`runner`/`tokens` fetch lazily on tab switch.
- **`McpDeviceApprovePage` core request/response parity:** `GET /oauth/mcp/device/info?user_code=...&org_id=...` (`credentials: "include"`) matches `mcp-oauth-route.ts:2556-2716` (returns `target_room_id`/`target_room_name`, not `room_id`; page displays `target_room_name || target_room_id` and `Auto-join`); `POST /oauth/mcp/device/approve` sends `credentials: "include"`, `x-csrf-token`, and `{ user_code, org_id, employee_id, decision, room_id }`, matching `mcp-oauth-route.ts:2719-3026`.
- **File sizes (`<= 600` LOC):** All new/modified frontend files are `<= 600` LOC _except_ `useRoomSocket.ts` (618 LOC, see M12). (`UniversalConnectAgentModal.tsx` is 592, `useRoomData.ts` 571, `AgentManagementDrawer.tsx` 558, `ConnectAgentDetail.tsx` 520, `drawer-copy.ts` 397, `room-api.ts` 396, `JoinPage.tsx` 384, `KnockPairRadar.tsx` 313, `AgentDrawerPanels.tsx` 284.)

---

## CRITICAL

None.

---

## HIGH

### H1. `KnockPairRadar` swallows all polling errors, overlaps in-flight polls (livelocks when RTT > 3s), and polls in background tabs

- **Location:** `apps/web/src/console/agents/KnockPairRadar.tsx:120-157`
- **Issue & Reproduction:**
  1. **Silent error swallowing (lines 136-138):** `catch {}` ignores every failure (`403 FORBIDDEN`, `404 FEATURE_DISABLED`, `429 RATE_LIMITED`, `500`, offline). If a user loses permission or the server returns `403`/`500`, the radar spins on `"Waiting for agent to knock..."` indefinitely with no alert and keeps polling every 3s.
  2. **Overlapping polls + livelock (lines 125-129, 148):** `setInterval(() => void refresh(), 3000)` starts a new `listPairClaims` request even while the previous one is still in-flight, and increments `genRef.current` each time. If network RTT exceeds 3s, every prior response fails `genRef.current !== gen` and is discarded — the radar never renders an incoming knock while piling up concurrent requests. (Same overlap occurs when `kumiro:pair-knock` triggers `refresh()` mid-poll.)
  3. **No `visibilitychange` handling:** Unlike `useRoomSocket.ts:413`, polling runs continuously while `document.hidden` is true.
- **Concrete Fix:** Replace `setInterval` with a serialized loop (`inFlight` + `pendingRefresh` flag for `onKnock` bursts, plus `setTimeout` scheduled in `finally` after completion, backing off on errors). Skip polling when `document.hidden` and resume/refresh immediately on `visibilitychange` when visible. On error, stop polling on terminal `401`/`403`/`404` and call `setError(errorText(err, copy.failed))` (clearing `error` on the next successful poll).

### H2. `KnockPairRadar` lacks a `key` and async invite/room guards, allowing an in-flight approval to corrupt the wrong agent

- **Location:** `apps/web/src/console/agents/ConnectAgentDetail.tsx:418-433`, `apps/web/src/console/agents/KnockPairRadar.tsx:103-115, 159-191`
- **Issue & Reproduction:**
  1. `ConnectAgentDetail` renders `<KnockPairRadar>` without `key` and passes `onApproved={(agent) => onPairApproved?.(entry, agent)}`. `KnockPairRadar` stores `onApprovedRef.current = onApproved` on every render.
  2. Issue a Knock & Pair invite for `Meta Muse` and another for `Hark`. Open `Meta Muse`, click **Approve: Auto**. While `POST .../pair-claims/:id/approve` is in flight, switch to `Hark` (which also has a `pairInvite`). React reuses the same `KnockPairRadar` instance, updating `onApprovedRef.current` to `Hark`'s callback.
  3. When `Meta Muse`'s approval resolves, `handleApprove` has no `mounted`/`inviteId`/`roomId`/`genRef` check, so it calls `setLocalApproved(next)` and `onApprovedRef.current?.(next)` — marking **Hark** as `connected` with **Meta Muse**'s `employee_id` and `display_name`. (Same applies to `handleReject` errors and `prevInviteId` check at line 109, which only compares `invite.invite_id`, not `orgId`/`roomId`, and does not reset `pinging`.)
- **Concrete Fix:** Pass `key={`${orgId}:${effRoomId}:${pairInvite.invite_id}`}` to `<KnockPairRadar>` in `ConnectAgentDetail.tsx:419`. Inside `KnockPairRadar`, capture `const ctx = `${orgId}:${roomId}:${invite.invite_id}`` and `const targetOnApproved = onApproved` before `await` (or track `ctxRef` + `mountedRef`), aborting state updates and callbacks if `ctxRef.current !== ctx || !mountedRef.current`. Also reset `pinging` and bump `genRef` when `ctx` changes.

### H3. Stale `pairInvite` / `conns` across room, org, `harkMode`, and modal reopen; unraced `issueInvite`

- **Location:** `apps/web/src/console/agents/ConnectAgentDetail.tsx:148-149`, `apps/web/src/console/agents/UniversalConnectAgentModal.tsx:161-162, 192-194, 207, 245, 254-279, 510-531`, `apps/web/src/console/RoomPage.tsx:73-78, 437-448`
- **Issue & Reproduction:**
  1. **Target room picker desync:** Open `UniversalConnectAgentModal` on `/app/agents?connect=1` with `rooms = [room_1 (#general), room_2 (#dev)]`. Issue a Knock & Pair invite for `Meta Muse` (targets `room_1`). Switch `#connect-agent-room` to `#dev` (`room_2`). Because `ConnectAgentDetail.tsx:149` computes `const effRoomId = connection?.roomId ?? roomId ?? null`, `effRoomId` remains `room_1` and `pairInvite` remains `room_1`'s invite; the prompt and `KnockPairRadar` still target `#general` while the dropdown shows `#dev`.
  2. **Cross-room / cross-org / reopen staleness:** `UniversalConnectAgentModal` returns `null` when closed (line 245) without clearing `conns`, and `RoomPage.tsx:437` passes neither `key={activeRoomId}` nor resets `connectOpen` on `activeRoomId` change (lines 73-78). Navigating from `room_1` to `room_2` (or switching orgs, or reopening the modal after an invite expires) retains old `conns` and `pairInvite`s. Likewise, `pickedRoom` (lines 192-194) is never updated when `rooms` changes to exclude the previously picked ID (only updates when `!pickedRoom`).
  3. **`Hark` mode toggle mismatch:** Issue a Knock & Pair invite in `Hark Pro App` (`pairInvite` set, `employeeId` undefined, `joinCode = "KMR-..."`). Switch to `Hark Custom HTTP/A2A` (`primary.kind === "webhook_a2a"`). `pairInvite` becomes `undefined`, `joinCode` stays `"KMR-..."` (incompatible with legacy join/webhook), and `status === "waiting"` renders a dead `connect-status-radar` that never polls because `waitingKey` (line 207) requires `s.employeeId`.
  4. **Unraced `issueInvite` (lines 254-279):** Switching `roomId`/`orgId`/`harkMode` while `issueAgentConnection` is in flight writes the old room/mode result into `conns[entry.id]`.
- **Concrete Fix:** Clear `conns` (and `notified`) when `orgId` or `effRoomId` changes and on modal close (or key `conns` by `${orgId}:${effRoomId}:${entry.id}:${harkMode}` and ignore `connection` when `connection.roomId !== roomId`). Reset `pickedRoom` to `rooms[0]?.id ?? ""` whenever `!rooms.some((r) => r.id === pickedRoom)`. Guard `issueInvite` with a per-entry/global request token + `orgId`/`effRoomId` match before calling `setConns`. Key `<UniversalConnectAgentModal key={activeRoomId} ...>` in `RoomPage.tsx:437` (or reset `connectOpen` in lines 73-78).

### H4. `AgentManagementDrawer` `Test Ping` posts to the wrong room (`RoomPage` omits `currentRoomId`, and fallback uses `rooms[0]`)

- **Location:** `apps/web/src/console/RoomPage.tsx:450-465`, `apps/web/src/console/agents/AgentManagementDrawer.tsx:42, 358-371`
- **Issue & Reproduction:**
  1. `currentRoomId` was added to `AgentManagementDrawerProps` in `7042116`, but **no production caller passes it** (only `v12-m3-knock-pair-ui.test.tsx:490`). `RoomPage.tsx:450` omits `currentRoomId={activeRoomId}`.
  2. `AgentManagementDrawer.tsx:358-359` computes `currentRoomId || (data.roomIds !== null ? (data.roomIds[0] ?? null) : (rooms[0]?.id ?? null))`. On initial open (`profile` tab), `data.roomIds` is `null` because memberships load lazily on the `rooms` tab.
  3. Open an agent drawer from `#engineering` (`room_2`, second in `rooms`), or from `/app/agents` for an agent assigned only to `#engineering` (or to **no** rooms). Click **Test Ping** -> it posts `@Muse Hello! Please confirm you can read this room.` into `rooms[0]` (`#general`) — a room the user isn't viewing and the agent may not even belong to, without indicating which room was pinged. Visiting the `Rooms` tab (discovering `roomIds = []`) then returning to `Profile` unexpectedly disables the button.
- **Concrete Fix:** Pass `currentRoomId={activeRoomId}` in `RoomPage.tsx:450` (and reset `selectedAgentId` on `activeRoomId` change). In `AgentManagementDrawer.tsx:358-359`, do **not** blindly fall back to `rooms[0]?.id` when `currentRoomId` is absent; either fetch memberships or use `data.roomIds?.[0] ?? null` (or show a room selector populated from the agent's actual rooms when `currentRoomId` is absent) and display the target `#room` name on the button/tooltip/toast.

### H5. `DrawerPushPanel` lets users save & display `signature_format: "kumiro_v1"` for `standard_webhooks` / `mcp_event` while backend forces `standard_webhooks`

- **Location:** `apps/web/src/console/agents/AgentDrawerPanels.tsx:111-140, 163-168`, `apps/api/src/push-queue.ts:864-868, 1015-1018, 1037-1040, 1130`
- **Issue & Reproduction:**
  1. In the Push Target tab, choose `Standard Webhooks` or `MCP Event`. Line 116 auto-selects `signatureFormat: "standard_webhooks"`, **but `#dr-push-sig-format` remains editable**.
  2. Switch `Signature format` back to `Kumiro v1 (HMAC-SHA256)` and submit.
  3. `push-queue.ts:1015` accepts `"kumiro_v1"`, persists `"kumiro_v1"` in D1, and returns `signature_format: "kumiro_v1"` — so the UI badge shows `kumiro_v1`. However, `push-queue.ts:1037-1040` and `864-868` force `standard_webhooks` secret generation and outbound signing (`webhook-signature`, not `x-kumiro-signature-256`) whenever `kind === "standard_webhooks" || kind === "mcp_event"`. Every downstream receiver verifying `x-kumiro-signature-256` per the saved/displayed badge fails signature validation.
- **Concrete Fix:** In `DrawerPushPanel`, lock/disable `#dr-push-sig-format` to `"standard_webhooks"` (and omit/clamp in `addPush`) whenever `pf.kind === "standard_webhooks" || pf.kind === "mcp_event"` — and enforce the same invariant in `push-queue.ts` (force `signatureFormat = "standard_webhooks"` on write or reject `"kumiro_v1"` with 400). When rendering the badge for existing targets, compute effective format identically to `push-queue.ts:864-868`.

### H6. `RoomPage` `canModerate` hides pending guest messages from room `owner` / `approver` org members

- **Location:** `apps/web/src/console/RoomPage.tsx:43-44`, `apps/web/src/console/room/RoomMessageList.tsx:118, 263`, `apps/web/src/api/session.ts:22`, `apps/web/src/api/kumiro.ts:1182`, `apps/api/src/v11-knock-pair.ts:417-420`, `apps/api/src/v11-moderation.ts:320, 356, 571`
- **Issue & Reproduction:**
  - Backend `requireRoomManager` authorizes org `member`s who hold `room_roles.role IN ('owner', 'approver')` to list/approve/reject `pending-messages` and receive `message.pending_approval` WS frames (`room-do.ts:5198`).
  - Frontend `RoomPage.tsx:43-44` checks only `activeWorkspace?.role` (`owner | admin | manager`; note `session.ts:22` and `kumiro.ts:1182` only ever emit `owner | admin | member`, never `manager`).
  - Log in as an org `member` assigned `room_roles.role = 'approver'`. `loadRoomSnapshot` fetches `GET /pending-messages` (200 OK), yet `canModerate` is `false`, so `RoomMessageList` suppresses the `Needs approval` count and hides every `PendingApprovalCard` (no Approve/Reject/Edit controls).
- **Concrete Fix:** Expose the caller's effective room moderation capability/role (e.g., `can_moderate` or `my_room_role`) from `GET /orgs/:orgId/rooms/:roomId` (or derive from the existing room roles endpoint / successful manager check) and include `roomRole === "owner" || roomRole === "approver"` in `canModerate`.

---

## MEDIUM

### M1. Incompatible invite code types mixed across `Other methods` and legacy fallback

- **Location:** `apps/web/src/console/agents/ConnectAgentDetail.tsx:49-65, 481-487`, `apps/web/src/console/agents/agent-catalog.ts:421-422`, `apps/api/src/v11-discovery.ts:34-70`
- **Issue & Reproduction:**
  1. `KMR-...` codes exist solely in `v11_room_invites` and are accepted only by `POST /v1/pair/claim` and `GET /skill.md?invite=`. Yet on any `pairing`-primary agent (`Meta Muse`, `Hark`, `Grok Bot`, `OpenAI Dots`, `OpenClaw`, `Hermes`, `Perplexity`), expanding **Other methods** passes the `KMR-...` `joinCode` into `mcp_remote` / `webhook_a2a` payloads as a one-time join code where it will not work.
  2. Conversely, when `V11_KNOCK_PAIR_ENABLED=0` (`404 FEATURE_DISABLED` fallback) or `roomId === null` (`/app/agents` with no rooms), `issueAgentConnection` falls back to legacy `/join-codes`, and `agent-catalog.ts:422` renders `Read ${API_BASE}/skill.md and connect ... using one-time join code <LEGACY_CODE>`. `SKILL.md` only documents `POST /v1/pair/claim` (which returns `404` when the flag is off and `400 INVALID_INPUT` for non-`KMR-` codes when on).
- **Concrete Fix:** Only pass `joinCode` to `Other methods` when `!pairInvite` (or let non-pairing `Other methods` issue a legacy join code), and when `pairing` falls back to a legacy code, emit instructions referencing the legacy join flow/endpoint instead of `SKILL.md`'s PKCE `KMR-` endpoint.

### M2. Missing `<main>` landmark on console `/join` and `/app/join`; missing switchers on `/join` and fixed-toggle overlap on `/app/join`

- **Location:** `apps/web/src/ConsoleApp.tsx:43-52`, `apps/web/src/console/ConsoleRoutes.tsx:235-245, 304-309`, `apps/web/src/landing/JoinPage.tsx:195-198`
- **Issue & Reproduction:** `JoinPage` renders a `<section>` root. On Landing, `LandingLayout.tsx:313` wraps it in `<main>`, but on Console both `/join` (`<div className="min-h-screen bg-[var(--k-bg)]">`) and `/app/join` (`StandaloneThemeShell`, `<div className="relative min-h-screen">`) render **no `<main>` landmark** (fails WCAG 1.3.1 / 2.4.1 / axe `landmark-one-main`). In addition, `ConsoleApp.tsx:46` omits `LanguageSwitcher`/`ThemeToggle`, and `/app/join`'s `fixed top-4 right-4 z-30` buttons sit at `y=16..48px`, overlapping `JoinPage`'s `py-10` (40px) card on narrow mobile viewports.
- **Concrete Fix:** Wrap `<JoinRoute />` in `<main>` (or pass `standalone` prop to `JoinPage` to render `<main>` when outside `LandingLayout`), reuse `StandaloneThemeShell` (with `bg-[var(--k-bg)]`) on `ConsoleApp.tsx:44` if locale/theme switching is desired, and add `pt-16` clearance (or render a non-overlapping flex header) on standalone routes.

### M3. `KnockPairRadar` lacks persistent `aria-live` for knocks, leaves sibling claim buttons enabled while busy, and allows synchronous double-clicks

- **Location:** `apps/web/src/console/agents/KnockPairRadar.tsx:100, 159-162, 179-182, 236-302`
- **Issue & Reproduction:**
  1. When `claims.length === 0`, the waiting box has `role="status"` (line 239). When a knock arrives, that element unmounts and is replaced by an unannounced `<div>` (line 252). Screen readers do not reliably announce incoming pairing requests.
  2. When multiple claims exist, `isBusy` is `busyId === claim.id` (line 257), so sibling claims' buttons stay visually enabled, yet clicking them silently does nothing (`if (busyId) return;`, lines 160/180).
  3. `busyId` is React state rather than a synchronous `ref`; two clicks within the same tick before commit can invoke `approvePairClaim` twice.
- **Concrete Fix:** Keep a single mounted `aria-live="polite"` container (e.g., on the outer `knock-pair-radar` wrapper or a dedicated live announcement region) across waiting/incoming/approved states. Guard `handleApprove`/`handleReject` with a synchronous `busyRef` in addition to state, and set `disabled={busyId !== null}` (or track per-claim busy IDs in a `Set`).

### M4. `KnockPairRadar` shows expired pending claims and polls forever after invite expiry or rejection of a single-use invite

- **Location:** `apps/web/src/console/agents/KnockPairRadar.tsx:118, 130-135, 179-191`, `apps/api/src/v11-knock-pair.ts:52, 606-614, 761, 1202`
- **Issue & Reproduction:**
  1. `GET /pair-claims` returns `status = 'pending'` rows even after `expires_at <= nowIso` (no lazy expiry on read). `KnockPairRadar` does not filter out `Date.parse(c.expires_at) <= Date.now()` and never stops polling once `invite.expires_at` passes.
  2. `createRoomInvite` defaults `max_uses = 1` (`v11-knock-pair.ts:52`). `POST /v1/pair/claim` increments `use_count` to `1` on submit (line 761), and `POST /reject` does **not** decrement `use_count` (line 1202). After rejecting the claim, `KnockPairRadar` returns to `"Waiting for agent to knock..."` and polls every 3s forever on an exhausted invite that can never accept another claim.
- **Concrete Fix:** Filter out claims with `Date.parse(c.expires_at) <= Date.now()`, stop polling and display an expired state once `invite.expires_at` passes, and after rejecting a single-use invite (when `(invite.max_uses ?? 1) <= 1`), stop polling and display a localized "Request rejected — issue a new invite code to pair another agent" state.

### M5. Edited display name in `ConnectAgentDetail` is silently ignored on Knock & Pair approval

- **Location:** `apps/web/src/console/agents/ConnectAgentDetail.tsx:51, 278-287, 419-433`, `apps/web/src/console/agents/KnockPairRadar.tsx:164`, `apps/api/src/v11-knock-pair.ts:873-885`
- **Issue & Reproduction:** The owner edits `"Agent display name"` from `"Meta Muse"` to `"Research Muse"` and creates a Knock & Pair invite. When the agent knocks (e.g., sending `"Your Agent Name"` from `SKILL.md`), `KnockPairRadar.tsx:164` calls `approvePairClaim(orgId, roomId, claim.id, { moderation_mode: mode })` without passing `display_name`, even though `ApprovePairClaimInput` and `v11-knock-pair.ts:874` support overriding it. The user's input is silently discarded.
- **Concrete Fix:** Either pass `suggestedDisplayName` (when edited / differing from default) into `KnockPairRadar` and allow approving with an optional editable `display_name` override (sending `display_name` to `approvePairClaim` and updating `next.display_name` from it), or clearly hide/disable the display-name field until approval for Knock & Pair.

### M6. `useRoomSocket` trusts `data.room_id` on ephemeral frames; `KnockPairRadar` accepts empty `roomId`

- **Location:** `apps/web/src/console/useRoomSocket.ts:119-121, 518-532`, `apps/web/src/console/room/useRoomData.ts:376-388`, `apps/web/src/console/agents/KnockPairRadar.tsx:141-145`, `durable-objects/room/src/room-do.ts:5205-5211`
- **Issue & Reproduction:** `room-do.ts:5205-5211` puts `room_id` on the outer envelope (`env.room_id`), not inside `env.data`. `parseEphemeralFrame` reads `data.room_id` instead of `env.room_id` and does not reject frames whose `room_id !== roomId`. `useRoomData.ts:376` also skips `ev.room_id === roomId`. If any frame carries a mismatched `data.room_id`, `useRoomSocket` dispatches a cross-room `kumiro:pair-knock` event or injects an ephemeral `message.pending_approval` into the active room. Separately, `KnockPairRadar.tsx:143` (`if (detail?.roomId && detail.roomId !== roomId) return;`) refreshes when `detail?.roomId` is `undefined` or `""`.
- **Concrete Fix:** Add optional `room_id?: string` to `RoomSocketEnvelope`, read `env.room_id ?? roomId`, and return `null` from `parseEphemeralFrame` if `env.room_id` is present and `!== roomId`. In `KnockPairRadar.tsx:143`, check `if (!detail?.roomId || detail.roomId !== roomId) return;`.

### M7. `PendingApprovalCard` edit textarea lacks an accessible label and length cap; buttons lack card context

- **Location:** `apps/web/src/console/room/PendingApprovalCard.tsx:23, 54-59, 88-118`, `apps/api/src/v11-moderation.ts:18, 394`
- **Issue & Reproduction:** _(Pre-existing file, now hydrated live for M3 moderated guest messages.)_ Clicking **Edit** on a hydrated pending message opens a `<textarea>` with no `<label>` or `aria-label` (WCAG 1.3.1 / 4.1.2 failure) and no `maxLength={16000}` (backend rejects `> 16000` chars with 400). `draft` is initialized once via `useState(item.body)` without resetting on clicking Edit. Icons lack `aria-hidden="true"`, and **Publish** / **Edit** / **Reject** lack per-item disambiguation when multiple cards are rendered.
- **Concrete Fix:** Add `aria-label` (localized via `room-i18n.ts`) and `maxLength={16000}` to the textarea, call `setDraft(item.body)` when opening edit mode, wrap each card in `<article aria-label={...}>` (or add `aria-label`s naming `item.actor_name`), and add `aria-hidden="true"` to decorative icons.

### M8. Pending-message hydration swallows errors, queues off-screen without `aria-live`, and lacks room-switch / fallback sync

- **Location:** `apps/web/src/console/room/room-api.ts:221, 258-267`, `apps/web/src/console/room/useRoomData.ts:130-154, 183-194, 376-388, 405`, `apps/web/src/console/room/RoomMessageList.tsx:167, 263, 369-380`, `apps/web/src/console/RoomPage.tsx:192-210`
- **Issue & Reproduction:**
  1. `room-api.ts:221` calls `listPendingMessages(orgId, roomId).catch(() => ({ items: [] }))` unconditionally for all roles (triggering 403s on every room load for plain members/viewers) and silently swallows `500`/network errors for managers.
  2. `RoomMessageList.tsx:369-380` mounts `pending-approvals-queue` at the **top** of the scroll container (no `aria-live`), while line 167 auto-scrolls to the bottom `endRef`. In a room with a full page of messages, hydrated and live WS pending messages appear off-screen with no screen-reader announcement.
  3. `RoomPage.tsx:192-210` does not verify `activeRoomIdRef.current === targetRoomId` before mutating `pendingApprovals`/toasting after `decidePendingMessage` resolves. `thread_id` is dropped on hydration and WS mapping (`room-api.ts:260-267`, `useRoomData.ts:379-386`), so thread replies aren't labeled. Also `useRoomData.ts:405` keeps WS disabled until `loadRoom` finishes and `v11-moderation.ts` does not emit a `resolved` WS event, so messages queued between snapshot and WS ready or resolved by another moderator (or while in 15s event-poll fallback) stay stale until reload.
- **Concrete Fix:** Only catch `404 FEATURE_DISABLED` / `403 FORBIDDEN` in `loadRoomSnapshot` (or skip fetching when `!canModerate`) and surface other failures (or return a `pendingLoadFailed` flag). Render the pending queue in a sticky/bottom banner or `aria-live="polite"` region (e.g., near the composer / above the fold) so moderators see new/hydrated drafts immediately. Guard `handleDecidePending` with `activeRoomIdRef.current`, preserve `thread_id` for display, and refresh `listPendingMessages` on WS reconnect/fallback tick (or emit a `message.pending_approval.resolved` manager event).

### M9. `LandingSeoSync` lacks a `/join` entry, leaving `/join` with homepage metadata

- **Location:** `apps/web/src/landing/seo.ts:40-198, 224-273`, `apps/web/src/LandingApp.tsx:102`, `apps/landing/vite.config.ts:12`
- **Issue & Reproduction:** `/join` is included in `BASE_LANDING_ROUTES` (emitted to `dist/join/index.html` and `sitemap.xml`), but `ROUTES_SEO` has no `"/join"` entry and falls back to `HOME_SEO`. While the lazy `JoinPage` chunk loads, `document.title` flashes the homepage title, and `<meta name="description">`, `og:title`, `og:description`, `twitter:title`, and `twitter:description` permanently remain homepage marketing copy.
- **Concrete Fix:** Add a localized `"/join"` entry to `ROUTES_SEO` in `apps/web/src/landing/seo.ts` (matching `JoinPage`'s title and subtitle, or consider whether `/join` should also carry `noindex` if not meant for search indexing).

### M10. Raw enum strings rendered in badges + stale `AgentPushTarget` TypeScript types

- **Location:** `apps/web/src/console/agents/AgentDrawerPanels.tsx:111-120, 163-168`, `apps/web/src/api/agents.ts:221-240`, `apps/web/src/console/agents/KnockPairRadar.tsx:268`, `apps/web/src/console/agents/drawer-copy.ts:220-235`
- **Issue & Reproduction:**
  1. `AgentDrawerPanels.tsx:165-167` renders the raw backend snake_case string `t.signature_format` (`"kumiro_v1"` or `"standard_webhooks"`) instead of a localized label, and relies on `"signature_format" in t` casts because `AgentPushTarget` in `apps/web/src/api/agents.ts:221-231` still omits `"standard_webhooks"`, `"mcp_event"`, and `signature_format`.
  2. `KnockPairRadar.tsx:268` renders raw `claim.agent_kind` (`"personal"`, `"coding"`, etc.) instead of `agentKindLabel(locale, claim.agent_kind)` from `drawer-copy.ts:220`, breaking VI/JA localization on knock cards.
- **Concrete Fix:** Update `PushTargetKind` and `AgentPushTarget` in `apps/web/src/api/agents.ts` (reusing `PushTargetKindV11` / `PushSignatureFormat`), remove the runtime casts, render a localized badge helper (`sigFormatBadgeLabel`), guard against empty strings, and call `agentKindLabel(locale, claim.agent_kind)` in `KnockPairRadar.tsx:268`.

### M11. `McpDeviceApprovePage` misroutes `401 TOTP_REQUIRED`, skips `clearSession()`, and leaves `Allow` enabled after approval

- **Location:** `apps/web/src/console/McpOAuthConsentPage.tsx:619-625, 817-823, 843, 894-902, 1118-1125`, `apps/api/src/mcp-oauth-route.ts:1580-1591`
- **Issue & Reproduction:** _(Pre-existing file, untouched in diff.)_
  1. Both `fetchDeviceInfo` and `submitDevice` use raw `fetch()` and treat every HTTP `401` by navigating to `/app/login?reason=expired&next=...` without checking `json?.code === "TOTP_REQUIRED"` (which `mcp-oauth-route.ts:1580-1591` returns when 2FA is required and should call `notifyTotpRequired()` -> `/app/auth/totp`) and without calling `clearSession()`/`notifyUnauthorized()`.
  2. After `submitDevice("approve")` succeeds (`setStatus("Device authorized.")`), the **Allow** button remains enabled (`line 1120`); clicking it again triggers `400 invalid_grant` and replaces the success banner with an error. Editing `userCode` (lines 894-902) also fails to clear stale `status` and `error`.
  3. Raw `fetch()` also bypasses `inspectApiErrorResponse` on `403 ORG_ABUSE_LOCKED` (still shown inline).
- **Concrete Fix:** Parse the JSON body on `401` (call `notifyTotpRequired()` on `TOTP_REQUIRED`, else `notifyUnauthorized()` before redirecting), pass non-OK responses through `inspectApiErrorResponse`, disable **Allow**/**Deny** (or clear `deviceLookup`) once `status` is set for the current code, and clear `status`/`error` whenever `userCode` changes.

### M12. `useRoomSocket.ts` exceeds 600 LOC (618 LOC) and resets `lastSeqRef` to `0` on initial mount with `enabled && lastSeq > 0`

- **Location:** `apps/web/src/console/useRoomSocket.ts:1-618` (especially lines 367-382)
- **Issue & Reproduction:** Adding the 12-line `kumiro:pair-knock` dispatch brought `useRoomSocket.ts` from 606 to **618 LOC** (over the 600 LOC cap). Additionally (pre-existing), line 368 sets `lastSeqRef.current = Math.max(lastSeqRef.current, lastSeq)` during render, then the `[orgId, roomId]` effect at line 380 immediately overwrites `lastSeqRef.current = 0` before the connect effect (line 384) sends `session.hello` — so any mount with `enabled: true, lastSeq > 0` sends `last_seen_seq: 0` on the first socket. (It does not break `useRoomData`'s initial mount only because `enabled` starts `false` while loading; see also L6.)
- **Concrete Fix:** Extract pure frame parsing/builders (`parseEphemeralFrame`, `parseRoomSocketFrame`, `build*Frame`) into a sibling `room-socket-frames.ts` module to bring `useRoomSocket.ts` well under 400 LOC. Reset `lastSeqRef.current = lastSeq` (or track `prevRoomKeyRef` synchronously) instead of unconditionally zeroing it in the effect on mount.

---

## LOW

### L1. `JoinPage.tsx` & `ConsoleRoutes.tsx` minor a11y, clipboard, copy, and trailing-slash polish

- **Location:** `apps/web/src/landing/JoinPage.tsx:117-118, 127-144, 178-192, 225-236, 349-353`, `apps/web/src/console/ConsoleRoutes.tsx:202`
- **Details:** Both `CopyBtn` controls share the identical accessible name `"Copy"` (add distinct `aria-label`s); `#join-invite-code` lacks `aria-invalid` and `aria-describedby`; decorative icons (`Check`, `Copy`, `KeyRound`, `ShieldCheck`, `ArrowUpRight`) lack `aria-hidden="true"`; `copyError` renders only inside the Prompt card even when copying the `SKILL.md URL` fails; unmounting while `navigator.clipboard.writeText` is pending schedules a `setTimeout` after cleanup (add `mountedRef`); `buildPrompt` says `"PKCE verifier and challenge"` without specifying `S256` (strictly required by `v11-knock-pair.ts:742,1276`); copy says `"room owner"` though org admins and room approvers can also approve; `AUTH_BYPASS_PATHS` in `ConsoleRoutes.tsx:202` checks exact `${CONSOLE_URL}/join` without stripping trailing slashes (`/app/join/`).

### L2. `KnockPairRadar.tsx` minor copy, `capabilities`, a11y, and edge-case polish

- **Location:** `apps/web/src/console/agents/KnockPairRadar.tsx:39, 43, 88-90, 106, 130-135, 172, 193-201, 264-296`
- **Details:** EN line 39 reads `"Approve: Approve before post"` (repetitive; use `"Approve: Review before post"`) and line 43 uses `"Send test ping"` instead of `"Test Ping"`. `claim.capabilities_json` is normalized in `v11.ts` but never rendered on the knock card. `data-testid`s on approve/reject buttons collide when multiple claims exist; decorative icons lack `aria-hidden="true"`; action buttons lack per-agent labels. `handlePing` (line 193) has no `catch` block (relies on caller never rejecting). On `404`/`409`/`410` from approve/reject, the stale claim lingers until the next poll; if another tab resolves the claim, `KnockPairRadar` reverts to `"Waiting for agent to knock..."` instead of recognizing `status === "approved" | "claimed"` for `invite.invite_id`. Line 106 assigns `onApprovedRef.current` during render (move to `useEffect` for strict React 19 purity).

### L3. `AgentManagementDrawer.tsx` & `AgentDrawerPanels.tsx` minor guards, a11y, and form UX

- **Location:** `apps/web/src/console/agents/AgentManagementDrawer.tsx:95, 103-112, 257-259, 358-371`, `apps/web/src/console/agents/AgentDrawerPanels.tsx:111-140`, `apps/web/src/api/agents.ts:248-258`
- **Details:** `sendPing` lacks a synchronous ref guard, does not reset `pinging` or guard `empRef.current === employeeId` on agent switch, and is not disabled for `suspended`/`tripped` agents (or when `getEmployee` failed and `displayName` falls back to `employeeId`). `addPush` does not check `if (busy) return;` on duplicate submit. Switching `kind` back from `standard_webhooks` to `webhook`/`a2a_push`/`bot_api` leaves `signatureFormat` stuck on `"standard_webhooks"`. `AgentDrawerPanels.tsx:124` `<input type="url">` lacks `<label>`/`aria-label` (placeholder-only) and uses `text-[13px]` on mobile (pre-existing). `AgentSelect` at line 133 passes redundant `aria` alongside `label`+`id`. `createAgentPushTarget` in `agents.ts:248-258` is now redundant with `v11.ts:createPushTarget`.

### L4. `ConnectAgentDetail.tsx` prompt wrapping & `join_url` origin preference

- **Location:** `apps/web/src/console/agents/ConnectAgentDetail.tsx:95-96, 151-152, 384`, `apps/api/src/v11-knock-pair.ts:231-239, 556`
- **Details:** `PRE_CLS` lacks `whitespace-pre-wrap`, causing `pairInvite.prompt_text` prose to scroll horizontally instead of wrapping (unlike `JoinPage.tsx:345`). `pairInvite.join_url` is returned by the backend but never displayed, and `resolveWebOrigin` (`v11-knock-pair.ts:231-239`) prioritizes `WEB_ORIGIN` (`console.kumiro.dev`, which `asset-surface.ts:150` notes can sit behind Cloudflare Access) ahead of `LANDING_ORIGIN` (`kumiro.dev`).

### L5. `McpDeviceApprovePage` pre-existing UX/a11y/i18n gaps

- **Location:** `apps/web/src/console/McpOAuthConsentPage.tsx:105, 668, 729, 851, 910, 979, 1044-1068`
- **Details:** Auto-selects `employees[0]` when multiple agents exist (unlike `McpOAuthConsentPage:105` which requires explicit selection), does not filter suspended agents from the dropdown, omits `#` before `target_room_name` (line 979), does not render `expires_at`, lacks `<main>` / `document.title` / VI & JA localization / `16px` mobile input font size (`text-[15px]`/`text-[13px]`), and surfaces backend's `"V7 gateway feature is disabled."` verbatim when `V7_GATEWAY_ENABLED=0`.

### L6. Test mock drift & coverage gaps in `v12-m3-knock-pair-ui.test.tsx`

- **Location:** `apps/web/src/test/v12-m3-knock-pair-ui.test.tsx:289, 345, 456, 568-595`
- **Details:** Line 456 mocks `POST .../messages` with `okJson({ ok: true })` instead of `{ event, duplicate }` (`control-plane.ts:1977`), causing `normalizeRoomEvent(res.event, roomId)` to throw inside `sendPing` (swallowed into an error toast; test only checks `pingCalls.toHaveLength(1)` and never asserts the success toast). Lines 289 & 345 mock `expires_in_seconds: 300`, whereas `v11-knock-pair.ts:56,1181` returns `120`. Lines 568-595 only check `ws2`'s `last_seen_seq === 7` after `session.ready` triggers a re-render (missing that `ws1` sent `last_seen_seq: 0`). Add coverage for polling error surfacing, slow overlapping polls, room switching, `Hark` mode switching, `signature_format` locking on `standard_webhooks`/`mcp_event`, and `PendingApprovalCard` moderation.

---

COUNTS: 0C | 6H | 12M | 6L
VERDICT: FAIL
