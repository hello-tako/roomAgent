# Kumiro V9 — Wave N5 & Waves N4–N5 Adversarial Security Review Self-Check Report

- **Branch:** `v9/n5-ecosystem-otel-evals-plg` (stacked on `v9/n4-abac-finops-kms-dpop-admin2` @ `211d175`)
- **Migrations Added:**
  - `migrations/0124_v9_n5_ecosystem_2way_and_mcp_routers.sql`
  - `migrations/0125_v9_n5_otel_evals_and_public_replays.sql`
  - `migrations/0126_v9_n5_org_scoped_pricing_catalog.sql`
- **Feature Flags (Default `"0"`):**
  - `V9_ECOSYSTEM_2WAY_ENABLED`
  - `V9_OTEL_EVAL_GATE_ENABLED`
  - `V9_PUBLIC_REPLAY_PLG_ENABLED`

## Wave N5 Scope Delivered

1. **2-Way Ecosystem Integrations & Remote OAuth 2.1 MCP Tool Routers (`apps/api/src/v9-ecosystem-2way.ts`):**
   - Native Linear Agent SDK webhook (`POST /v1/linear/webhook/:connectorId`) & room session lifecycle (`GET/POST /orgs/:orgId/rooms/:roomId/linear/sessions`), 2-Way Figma Spatial Design Pins (`GET/POST/PATCH .../figma/pins*`, `POST /v1/figma/webhook/:connectorId`) preserving W5 `FIGMA_READ_ONLY` backwards compatibility, and GitHub inline PR review comments (`POST /orgs/:orgId/rooms/:roomId/github/pr-inline-review`).
   - Org-scoped and room-scoped Remote OAuth 2.1 MCP Tool Routers (`GET/POST /orgs/:orgId/mcp/routers`, `DELETE .../routers/:routerId`, `POST .../routers/:routerId/invoke`) with KMS v2 envelope secret encryption (`encryptOrgEnvelopeV2`), canonical ETDI JCS SHA-256 tool schema drift blocking (`409 TOOL_SCHEMA_DRIFT_DETECTED` + `status = 'drift_blocked'`), context taint exfiltration blocking, and fail-closed DoH IP-pinned egress (`requireDnsAnswer: true`).

2. **OpenTelemetry GenAI Trace Flamegraph & Automated Rubric Eval Gate (`apps/api/src/v9-otel-eval-gate.ts`):**
   - W3C OTel GenAI span batch ingestion (`POST /orgs/:orgId/rooms/:roomId/traces/spans`), trace summaries (`GET .../traces`), and cycle-safe hierarchical waterfall Flamegraph API (`GET .../traces/:traceId/flamegraph`) with critical-path latency, token, and `microcents` cost aggregation.
   - Automated Rubric Eval Suites (`GET/POST .../evals/suites`, `GET .../evals`, `POST .../evals/run`) with server-verified candidate cross-checks (DLP secret scan, `v9_cloud_worktrees` exit receipt, `TaskDO` live file leases, `v9_finops_microcent_ledger` spend) and live artifact finalization gating (`409 EVAL_GATE_FAILED` in `governance-route.ts`).

3. **DLP-Sanitized Public Room Replay & `1-Click Fork Pack` Viral PLG (`apps/api/src/v9-public-replay-plg.ts`):**
   - Multi-pass zero-leak DLP scrubber stripping zero-width/bidi characters, secrets, emails, URL query tokens, private/loopback/CGNAT/IPv6 addresses, internal hosts, and entity IDs on full raw strings prior to truncation, anchored by an RFC 9162 SHA-256 Merkle root (`POST/GET/DELETE /orgs/:orgId/rooms/:roomId/replays*`, `GET /v1/public/replays/:slug` with `Cache-Control: no-store`).
   - Viral PLG `1-Click Fork Pack` (`POST /orgs/:orgId/replays/:slug/fork`) provisioning a forked room in the caller's workspace with pack metadata, rubric suite, starter DAG tasks, and atomic `fork_count` increment.

## Independent Adversarial Security Review Remediations (`20/20` Resolved)

- **`HIGH-01`:** Rebuilt `v9_model_pricing_catalog` with `PRIMARY KEY (org_id, model_id)` in `0126_v9_n5_org_scoped_pricing_catalog.sql`, isolated per-org catalog reads/upserts, and rejected cyclic `downgrade_model_id` chains (`400 INVALID_INPUT`).
- **`HIGH-02`:** Wired `decryptOrgEnvelopeV2` (`enc:v2:`) and `"shredded:v2"` fail-closed handling across `webhooks-route.ts` and `w5-tool-connectors.ts`; hardened `revealSigningSecret` against unknown `enc:v*:` envelopes; enforced shredded-org checks before `enc:v1:` fallback; tombstoned and paused connectors, MCP routers, and webhooks on `/kms/shred`; and added batched optimistic-concurrency rewrapping including `v9_remote_mcp_routers` on `/kms/rotate`.
- **`HIGH-03`:** Hardened `/evals/run` and `verifyLatestRoomEvalGateIfEnabled` to block employee policy overrides (`403`), auto-bind active `enforce_gate = 1` suites when `suite_id` is omitted, verify **every** enforced room suite before finalization, and server-verify DLP cleanliness, `v9_cloud_worktrees` receipts, live `TaskDO` leases, and `v9_finops_microcent_ledger` spend.
- **`HIGH-04`:** Canonically sorted MCP tool definitions by `name` before JCS SHA-256 hashing, enforced active room taint checks across all `room_memberships` of an employee on org-scoped MCP `invoke`, and invoked `enforcePinnedToolSchemaIfEnabled` (`v9_mcp_tool_pins`).
- **`HIGH-05`:** Enforced `{ requireDnsAnswer: true }` and non-empty `pinnedIps` fail-closed (`400 SSRF_DNS_UNRESOLVED`) on Remote MCP Router creation and invocation.
- **`HIGH-06`:** Wired live enforcement hooks across `w1-rate-limit.ts` (`getActiveAdminTenantThrottle` -> `429`), `v9-ecosystem-2way.ts` & `w5-tool-connectors.ts` (`enforceV9AbacAndCapabilitySandboxIfEnabled` -> `403`), and `governance-route.ts` (`verifyLatestRoomEvalGateIfEnabled` on final artifact approval -> `409 EVAL_GATE_FAILED`), each executing zero overhead when its flag is `"0"`.
- **`MED-01`..`MED-09`:** Removed silent `department`/`room` -> `org` ABAC escalation (`MED-01`); added full `evaluateAbacDecision` mint-time attenuation and live verify-time principal/task/`TaskDO` lease checks on DPoP ephemeral tokens (`MED-02`); bound Linear/Figma webhook dedupe to signed payload digests with `±300s` freshness and `120/min` rate limits (`MED-03`); enforced staging/prod Merkle signing key fail-closed `503`, key pinning, R2 WORM verification, and pre-checkpoint chain integrity (`MED-04`); scrubbed zero-width chars and full raw strings before slicing on public replays (`MED-05`); bounded upstream MCP responses to `256 KiB` via `limitedBody` and capped recursion depth (`MED-06`); forced `self_reported_byok` for employee callers, excluded `0`-token turns from loop breaking, and added atomic SQL budget caps (`MED-07`); required `room.create`/`agent.invite` privileges on `/replays/:slug/fork` (`MED-08`); and added `6/min` rate limiting + `<= 10,000` scan caps on `/policies/simulate` (`MED-09`).
- **`LOW-01`..`LOW-05`:** Opportunistically pruned expired `v9_dpop_jti_replays` (`LOW-01`); normalized unreserved RFC 3986 percent-encoding in `normalizeDpopHtu` (`LOW-02`); persisted `expired` status on elapsed Break-Glass sessions (`LOW-03`); added `10/min` fork rate limits and flag-conditional `enforce_gate` on forked rooms (`LOW-04`); and documented `KMS_MASTER_KEK` & `MERKLE_SIGNING_KEY_PKCS8_B64` in `docs/flags.md` with distinct `kek_master_v2` vs `kek_webhook_v1` IDs and typed `Env` (`LOW-05`).

## Verification Gate Evidence

- `pnpm format`: PASS
- `pnpm lint`: PASS (`0` errors, `0` warnings)
- `pnpm typecheck`: PASS across all 18 workspace projects + TypeScript SDK + `apps/api/test/tsconfig.json`
- `python3 scripts/test-d1-preflight.py`: PASS (`20/20`)
- `python3 scripts/test-migrations.py`: PASS (`25/25`, including `0121..0126` populated-data upgrade & constraint test)
- `pnpm test`: PASS (`apps/api`: `118/118` test files, `682/682` tests passing; all workspace packages, Node scripts, and Python SDK tests passing)
- `pnpm test:operator`: PASS (`379/379` passing, `0` failures)
- Guardrails verified: `0` changes to `apps/api/wrangler.jsonc`, `handoff/c1-a2/**`, `migrations/0001..0120`, or pre-existing test files.
