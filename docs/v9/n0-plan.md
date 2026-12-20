# Kumiro V9 — Wave N0 Plan (`v9/n0-security-edge-perf`)

## 1. Scope & Objectives

- **N0-1 (`isOrgAbuseLocked` import hotfix across 8 API modules):** Fix broken dynamic import `./w7-metering-billing` -> `./w7-team-enterprise-growth` in `control-plane.ts`, `index.ts`, `w3-share-export.ts`, `w4-packs-engine.ts`, `w5-chat-connectors.ts`, `w5-marketplace.ts`, `w5-public-api-sdk.ts`, `w5-tool-connectors.ts` so abuse-locked orgs are deterministically blocked (`403`) instead of resolving `undefined`.
- **N0-2 (`protectSigningSecret` fail-closed):** Eliminate plaintext fallback in `apps/api/src/webhooks-route.ts` whenever secret encryption is required (`V7_GATEWAY_ENABLED=1`, staging/production `ENV`, or explicit encryption paths) without breaking legacy V6 unit tests.
- **N0-3 (Inline DLP `48-hex` & Nonce-Tagged Context Isolation):** Expand `packages/domain/src/redact.ts` to scrub Kumiro internal 48-hex tokens (`cses_`, `csrf_`, `inhsec_`, `kmr_code_`, `kmr_dev_`, `pat_`, `rk_`, `ag_`, raw 48-hex), Slack/Telegram bot tokens, and Luhn payment cards; wrap untrusted room history in `apps/api/src/hosted-runner.ts` with 8-byte cryptographic nonces via `formatUntrustedRoomContent` + `redactSecrets`.
- **N0-4 (HttpOnly Cookie Session `__Host-kumiro_session` Parity):** Replace hardcoded `Bearer hum_` checks in `room-approvals.ts`, `room-budget.ts`, `webhooks-route.ts`, and `gateway-auth.ts` with `resolveHttpPrincipal` (enforcing CSRF on cookie mutations).
- **N0-5 (True WebSocket Hibernation — `0 GB-s` Idle Rooms & Agents):** Switch `useRoomSocket.ts` ping to literal `"ping"` / `"pong"` matching C++ `WebSocketRequestResponsePair("ping", "pong")`, remove the 60s `refreshAuthAlarm()` polling clamp in `RoomDO` and 30s `STREAM_HEARTBEAT_INTERVAL_MS` alarm loop in `AgentDO`, and clean up global `activeWaitersByRoom` in `mcp-route.ts`.
- **N0-6 (Hot-Path Zero-D1-Write & Wrangler Edge Bindings):** Add `V9_EDGE_PERF_ENABLED` (default `"0"`, documented in `docs/flags.md`), `METRICS` Workers Analytics Engine dataset + native `ratelimits` bindings + Queue batch tuning + log head sampling (`0.1`) in `apps/api/wrangler.kumiro.{staging.,}jsonc`, static asset `run_worker_first` exclusions in `apps/{web,landing}/wrangler.kumiro.{staging.,}jsonc` (leaving `apps/api/wrangler.jsonc` untouched), per-request `WeakMap` principal memoization in `http-principal.ts`, and migration `0116_v9_n0_edge_perf_indexes.sql`.

## 2. File Ownership Partition (Zero Overlap)

- **Builder N0-A (Security Hotfixes):** `control-plane.ts`, `w3-share-export.ts`, `w4-packs-engine.ts`, `w5-chat-connectors.ts`, `w5-marketplace.ts`, `w5-public-api-sdk.ts`, `w5-tool-connectors.ts`, `webhooks-route.ts`, `gateway-auth.ts`, `room-approvals.ts`, `room-budget.ts`, `packages/domain/src/redact.ts`, `hosted-runner.ts`, `apps/api/test/v9-n0-security-hotfixes.test.ts`.
- **Builder N0-B (Edge Perf & Hibernation):** `apps/api/src/index.ts`, `ultra-flags.ts`, `docs/flags.md`, `http-principal.ts`, `telemetry.ts`, `w1-observability.ts`, `w1-rate-limit.ts`, `platform-control.ts`, `durable-objects/room/src/room-do.ts`, `durable-objects/agent/src/agent-do.ts`, `mcp-route.ts`, `apps/web/src/console/useRoomSocket.ts`, `apps/*/wrangler.kumiro*.jsonc`, `migrations/0116_v9_n0_edge_perf_indexes.sql`, `apps/api/test/v9-n0-edge-perf.test.ts`.

## 3. Risks & Mitigations

- Preserve 100% of existing tests (`>= 1,030`) without modifying old test assertions.
- Verify all modified `wrangler.kumiro*.jsonc` configs via `npx wrangler deploy --dry-run`.
- Verify `migrations/0001..0115` and `apps/api/wrangler.jsonc` remain byte-for-byte untouched.
