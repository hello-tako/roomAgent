# Kumiro V9 — Wave N1 Self-Check (`v9/n1-realtime-streaming-r2`)

## 1. Independent Security & Performance Audit Resolution (`13/13` Fixed)

- **`HIGH-1` (Cross-chunk SSE DLP holdback & error redaction):** Fixed via `computeSafeStreamCutIndex` stateful prefix redaction + redacted `providerStreamError` / `error_code` (`v9-n1-streaming-and-starter.test.ts`).
- **`HIGH-2` (`O(N^2)` ReDoS in `PEM_BLOCK_RE`):** Replaced with linear `O(N)` `redactPemBlocks` handling 17,000 unclosed PEM headers (`476 KB`) in `< 150 ms` (`packages/domain/src/redact.ts`).
- **`HIGH-3` (Starter Agent RBAC & room safety-limit integrity):** Removed `owner_user_id` impersonation & `configureLimits` tampering, required `agent.invite` + room role membership parity, and removed `display_name` fallback (`v9-starter-agent.ts`).
- **`MED-1` (Bounded SSE stream memory & clean cancellation):** Capped stream buffers (`256 KB` / `64 KB`), cancelled `!res.ok` error bodies, and aborted controller before `reader.cancel()`.
- **`MED-2` (`WeakMap<Request>` credential discriminator & `/controls` CSRF `403`):** Bound principal cache key to auth/cookie/CSRF/method context and hydrated headers from `cookieCtx.request` (`http-principal.ts`, `index.ts`).
- **`MED-3` (Separate Starter vs BYOK runner quotas):** Enforced tier caps (`50` / `1,000` / `5,000 * seats`) on starter runs and excluded `provider = 'kumiro_starter'` from BYOK Hosted Runner rate/monthly caps.
- **`MED-4` (`WEBHOOK_ENCRYPTION_KEY` `.trim()` symmetry):** Trimmed `WEBHOOK_ENCRYPTION_KEY` identically in `protectSigningSecret` and `revealSigningSecret`.
- **`MED-5` (Fail-closed R2 Yjs hydration, bounded `2 MB` gunzip, & `RoomDO` rollback on `ARTIFACTS.put` failure):** Implemented `w3CollabRollbackDoc`, bounded stream gunzip, mandatory SHA-256 verification, and bounded list hydration (`w3-crdt-collab.ts`, `room-do.ts`).
- **`MED-6` (`useRoomSocket.ts` `message.delta` + `deliveries.batch_created` & `RoomDO.streamMessageDelta` validation):** Handled `seq: 0` ephemeral delta frames in `useRoomSocket.ts` and enforced bound-room + `isValidMessageDeltaData` validation in `RoomDO`.
- **`MED-7` (Rate-limit singleflight coalescing & W7 `tasks_completed` / V1 webhook cache invalidation):** Fixed `state.inflight` singleflight check and added `tasks_completed` + V1 billing cache invalidation.
- **`LOW-1..3` (`d1-session.ts` fallback, DO socket expiry/error cleanup, `503` catches, & `docs/flags.md`):** Resolved across `d1-session.ts`, `room-do.ts`, `agent-do.ts`, `push-queue.ts`, `room-notifications.ts`, and `docs/flags.md`.

## 2. Gate Verification Matrix

- **Format (`pnpm format`):** ĐẠT
- **Lint (`pnpm lint`):** ĐẠT (`0` errors, `0` warnings)
- **Typecheck (`pnpm typecheck`):** ĐẠT (`0` errors across all workspace packages + TypeScript SDK)
- **Full Tests (`pnpm test`):** ĐẠT (`>1,045` tests green across Vitest, Node G7/scripts, Python SDK)
- **Operator & D1 Preflight (`TMPDIR=/private/tmp pnpm test:operator`):** ĐẠT (`379/379` pass)
- **Wrangler v4 Dry-Run (`6/6` staging & prod configs):** ĐẠT
- **Protected Files (`apps/api/wrangler.jsonc`, `handoff/c1-a2/**`, `migrations/0001..0115`):** ĐẠT (`0` diffs)
