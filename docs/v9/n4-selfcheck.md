# Kumiro V9 — Wave N4 Self-Check Report

- **Branch:** `v9/n4-abac-finops-kms-dpop-admin2` (stacked on `v9/n3-dual-theme-integrated` @ `8a7287c`)
- **Migrations Added:**
  - `migrations/0121_v9_n4_abac_and_capability_sandboxes.sql`
  - `migrations/0122_v9_n4_finops_microcents_and_kms_v2.sql`
  - `migrations/0123_v9_n4_dpop_merkle_and_admin2.sql`
- **Feature Flags (Default `"0"`):**
  - `V9_ABAC_SIMULATOR_ENABLED`
  - `V9_FINOPS_ROUTER_KMS_V2_ENABLED`
  - `V9_DPOP_MERKLE_ADMIN2_ENABLED`

## Scope Delivered

1. **4-Tier ABAC Policy Engine, Agent Capability Sandboxes & 10,000-Event Dry-Run Simulator (`apps/api/src/v9-abac-simulator.ts`):**
   - Hierarchical `org -> department -> room -> agent` ABAC policy evaluation plus per-agent capability sandboxes (`max_data_classification`, `allowed_mcp_tools`, `allowed_repo_path_globs`, `egress_domain_allowlist`, `can_delegate_to_agents`, `max_spend_microcents_per_turn`).
   - Enforces immutable precedence `FORBID > ESCALATE_HITL > PERMIT > DEFAULT_DENY`, `SHADOW_ENFORCE` non-blocking telemetry (`v9_abac_shadow_logs`), and 10,000-event historical replay simulator (`POST /orgs/:orgId/policies/simulate`) via `openReadDbSession`.

2. **Unified FinOps `Microcents` Catalog, Real-Time Model Router, EWMA/6-Turn Circuit-Breaker & 2-Tier KMS Envelope Encryption v2 (`apps/api/src/v9-finops-kms-v2.ts`):**
   - Exact `BigInt` ceiling-division `microcents` ledger (`1 cent = 1,000,000 microcents`), department monthly/daily budgets, soft-threshold automatic model downgrade chain (`70%`) and hard-stop cap (`100%`), A2A 6-turn rapid ping-pong loop breaker, and EWMA spend-velocity spike breaker with human operator reset.
   - 2-Tier KMS Envelope Encryption v2 (`HKDF-SHA256 Master KEK -> Per-Org AES-256-GCM DEK`, `enc:v2:<orgId>:<dekVersion>:<ivHex>:<cipherHex>`) with 90-day key rotation, `enc:v1:` backward decryption, and instant per-tenant crypto-shredding (`POST /orgs/:orgId/security/kms/shred`).

3. **RFC 9449 DPoP + 10-Min Ephemeral Task-Attenuated Tokens, RFC 9162 Merkle WORM Audit & Platform Admin Control Plane v2 (`apps/api/src/v9-dpop-merkle-admin2.ts`):**
   - RFC 9449 `dpop+jwt` (`ES256`, RFC 7638 `jkt` thumbprint, `ath` SHA-256 token hash, `v9_dpop_jti_replays` anti-replay) bound to `<= 10-minute` task-attenuated tokens constrained to caller scopes, capability sandboxes, and active `TaskDO` file leases.
   - RFC 9162 Merkle Audit Transparency Tree with `Ed25519` Signed Tree Head (`STH`), verifiable inclusion proofs, and immutable R2 `audit-worm/` WORM anchor.
   - 5-module Platform Admin Control Plane v2 (`/admin/v2/status-outbox`, `/admin/v2/dlq` + `replay-batch`, `/admin/v2/noisy-neighbors` + surgical tenant RPM `throttle`, `/admin/v2/orgs/:orgId/merkle-verify`, and Dual-Control 15-minute `break-glass` writing transparent customer audit receipts).

## Verification Gate Evidence

- `pnpm format`: PASS
- `pnpm lint`: PASS (`0` errors, `0` warnings)
- `pnpm typecheck`: PASS across all 18 workspace projects + TypeScript SDK + `apps/api/test/tsconfig.json`
- `python3 scripts/test-d1-preflight.py`: PASS (`20/20`)
- `python3 scripts/test-migrations.py`: PASS (`24/24`)
- `pnpm test`: PASS (`apps/api`: `115/115` test files, `654/654` tests passing; all workspace packages, Node scripts, and Python SDK tests passing)
- `pnpm test:operator`: PASS (`379/379` passing, `0` failures)
- Guardrails verified: `0` changes to `apps/api/wrangler.jsonc`, `handoff/c1-a2/**`, `migrations/0001..0120`, or pre-existing test files.
