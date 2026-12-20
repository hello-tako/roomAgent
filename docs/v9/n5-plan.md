# Kumiro V9 — Wave N5 Implementation Plan

- **Branch:** `v9/n5-ecosystem-otel-evals-plg` (stacked on `v9/n4-abac-finops-kms-dpop-admin2` @ `211d175`)
- **Migrations:**
  - `migrations/0124_v9_n5_ecosystem_2way_and_mcp_routers.sql`
  - `migrations/0125_v9_n5_otel_evals_and_public_replays.sql`
  - `migrations/0126_v9_n5_org_scoped_pricing_catalog.sql`
- **Feature Flags (all default `"0"` in `apps/api/src/ultra-flags.ts` and `docs/flags.md`):**
  - `V9_ECOSYSTEM_2WAY_ENABLED`
  - `V9_OTEL_EVAL_GATE_ENABLED`
  - `V9_PUBLIC_REPLAY_PLG_ENABLED`

## Parallel Disjoint Subagent Ownership

1. **`N5-A` (`V9_ECOSYSTEM_2WAY_ENABLED` — 2-Way Ecosystem & Remote OAuth 2.1 MCP Tool Routers):**
   - Owned files:
     - `apps/api/src/v9-ecosystem-2way.ts` (NEW)
     - `apps/api/src/w5-tool-connectors.ts` (1-line mount `registerV9Ecosystem2WayRoutes(app)` at end of `registerW5ToolConnectorRoutes`; legacy W5 `FIGMA_READ_ONLY` invariant untouched)
     - `apps/api/test/v9-n5-ecosystem-2way.test.ts` (NEW)
   - Endpoints:
     - `POST /v1/linear/webhook/:connectorId`, `GET/POST /orgs/:orgId/rooms/:roomId/linear/sessions`
     - `GET/POST /orgs/:orgId/rooms/:roomId/figma/pins`, `PATCH /orgs/:orgId/rooms/:roomId/figma/pins/:pinId`, `POST /v1/figma/webhook/:connectorId`
     - `POST /orgs/:orgId/rooms/:roomId/github/pr-inline-review`
     - `GET/POST /orgs/:orgId/mcp/routers`, `DELETE /orgs/:orgId/mcp/routers/:routerId`, `POST /orgs/:orgId/mcp/routers/:routerId/invoke` (plus room-scoped aliases `/orgs/:orgId/rooms/:roomId/mcp/routers*`) with KMS v2 secret encryption (`encryptOrgEnvelopeV2`), JCS SHA-256 schema drift blocking (`409 TOOL_SCHEMA_DRIFT_DETECTED` + `status = 'drift_blocked'`), context taint guard, and SSRF IP-pinned outbound egress.

2. **`N5-B` (`V9_OTEL_EVAL_GATE_ENABLED` — OpenTelemetry GenAI Trace Flamegraph & Automated Rubric Eval Gate):**
   - Owned files:
     - `apps/api/src/v9-otel-eval-gate.ts` (NEW)
     - `apps/api/src/w1-observability.ts` (1-line mount `registerV9OtelEvalGateRoutes(app)` at end of `registerW1ObservabilityRoutes`)
     - `apps/api/test/v9-n5-otel-eval-gate.test.ts` (NEW)
   - Endpoints:
     - `POST /orgs/:orgId/rooms/:roomId/traces/spans`, `GET /orgs/:orgId/rooms/:roomId/traces`, `GET /orgs/:orgId/rooms/:roomId/traces/:traceId/flamegraph`
     - `GET/POST /orgs/:orgId/rooms/:roomId/evals/suites`, `GET /orgs/:orgId/rooms/:roomId/evals`, `POST /orgs/:orgId/rooms/:roomId/evals/run` (deterministic weighted rubric criteria evaluation returning `409 EVAL_GATE_FAILED` when `enforce_gate = true` and `score < threshold`).

3. **`N5-C` (`V9_PUBLIC_REPLAY_PLG_ENABLED` — DLP-Sanitized Public Room Replay & `1-Click Fork Pack` Viral PLG):**
   - Owned files:
     - `apps/api/src/v9-public-replay-plg.ts` (NEW)
     - `apps/api/src/w3-share-export.ts` (1-line mount `registerV9PublicReplayPlgRoutes(app)` at end of `registerW3ShareExportRoutes`)
     - `apps/api/test/v9-n5-public-replay-plg.test.ts` (NEW)
   - Endpoints:
     - `POST /orgs/:orgId/rooms/:roomId/replays`, `GET /orgs/:orgId/rooms/:roomId/replays`, `DELETE /orgs/:orgId/rooms/:roomId/replays/:replayId`
     - `GET /v1/public/replays/:slug` (`Cache-Control: no-store`, `404` when revoked, expired, or flag `"0"`)
     - `POST /orgs/:orgId/replays/:slug/fork` (creates forked room in caller's workspace pre-populated with pack metadata, rubric suite, and starter DAG tasks; increments `fork_count` atomically).

## Risks & Mitigations

- **Zero overlap with Track B3 (`V9-UI-6`):** Wave N5 touches zero files in `apps/web/**`, `apps/landing/**`, `apps/admin/**`, or `packages/ui/**`.
- **DLP Zero-Leak Guarantee on Public Replays:** Every published replay step scrubs emails, Bearer/PAT/JWT/API tokens, private IPs, and internal user IDs via `redactSecrets` + email/IP scrubber before persistence, and computes an RFC 9162 Merkle root digest over the scrubbed steps.
- **SSRF & Schema Drift on Remote MCP Routers:** Outbound MCP tool calls enforce `https:`-only SSRF IP-pinned fetch (`resolveAndAssertSafeWebhookUrl` + `createIpPinnedFetch`), `encryptOrgEnvelopeV2` for bearer secrets, and fail-closed JCS SHA-256 schema drift detection.
