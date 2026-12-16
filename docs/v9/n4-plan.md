# Kumiro V9 — Wave N4 Execution Plan

- **Branch:** `v9/n4-abac-finops-kms-dpop-admin2` (stacked on `v9/n3-dual-theme-integrated` @ `8a7287c`)
- **Migrations:** `0121_v9_n4_abac_and_capability_sandboxes.sql`, `0122_v9_n4_finops_microcents_and_kms_v2.sql`, `0123_v9_n4_dpop_merkle_and_admin2.sql` (`0001..0120` byte-for-byte immutable)
- **Feature Flags (all default `"0"`):**
  - `V9_ABAC_SIMULATOR_ENABLED`
  - `V9_FINOPS_ROUTER_KMS_V2_ENABLED`
  - `V9_DPOP_MERKLE_ADMIN2_ENABLED`

## Disjoint Parallel Workstreams

### N4-A — 4-Tier ABAC Policy Engine, Agent Capability Sandboxes & 10,000-Event Dry-Run Simulator (`V9_ABAC_SIMULATOR_ENABLED`)

- **Owned Files:**
  - `apps/api/src/v9-abac-simulator.ts` (NEW)
  - `apps/api/src/governance-route.ts` (mounts `registerV9AbacSimulatorRoutes(app)`)
  - `apps/api/test/v9-n4-abac-simulator.test.ts` (NEW)

### N4-B — FinOps Microcent Ledger, Real-Time Model Router, EWMA/6-Turn Circuit-Breaker & 2-Tier KMS Envelope Encryption v2 (`V9_FINOPS_ROUTER_KMS_V2_ENABLED`)

- **Owned Files:**
  - `apps/api/src/v9-finops-kms-v2.ts` (NEW)
  - `apps/api/src/w2-cost-guard.ts` (mounts `registerV9FinopsKmsV2Routes(app)`)
  - `apps/api/test/v9-n4-finops-kms-v2.test.ts` (NEW)

### N4-C — RFC 9449 DPoP + Ephemeral Task-Attenuated Tokens, RFC 9162 Merkle WORM Audit & Platform Admin Control Plane v2 (`V9_DPOP_MERKLE_ADMIN2_ENABLED`)

- **Owned Files:**
  - `apps/api/src/v9-dpop-merkle-admin2.ts` (NEW)
  - `apps/api/src/w8-status-emails.ts` (mounts `registerV9DpopMerkleAdmin2Routes(app)` prior to `registerPlatformAdmin(app)`)
  - `apps/api/test/v9-n4-dpop-merkle-admin2.test.ts` (NEW)
