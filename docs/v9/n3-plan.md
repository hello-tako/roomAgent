# Kumiro V9 — Wave N3 Execution Plan

- **Branch:** `v9/n3-fido2-zerotrust-cloud-worktrees` (stacked on `v9/n2-ide-deeplinks-connect-glassbox` @ `3ba0e1d`)
- **Migrations:** `0119_v9_n3_webauthn_and_firewall.sql`, `0120_v9_n3_cloud_worktrees.sql` (`0001..0118` byte-for-byte immutable)
- **Feature Flags (all default `"0"`):**
  - `V9_WEBAUTHN_STEPUP_ENABLED`
  - `V9_AGENT_FIREWALL_V2_ENABLED`
  - `V9_CLOUD_WORKTREES_ENABLED`

## Disjoint Parallel Workstreams

### N3-A — FIDO2 / WebAuthn Passkeys & RFC 9470 Hardware-Backed Transaction Step-Up (`V9_WEBAUTHN_STEPUP_ENABLED`)

- **Owned Files:**
  - `apps/api/src/v9-webauthn-stepup.ts` (NEW)
  - `apps/api/src/github-merge-route.ts`
  - `apps/api/src/w2-risky-approvals.ts` (also calls `registerV9WebAuthnStepUpRoutes(app)`)
  - `apps/api/test/v9-n3-webauthn-stepup.test.ts` (NEW)
- **Scope:**
  - Pure Web Crypto (`ES256` ECDSA P-256 + `Ed25519` EdDSA) WebAuthn registration, credential lifecycle, org step-up policy (`v9_webauthn_stepup_policies`), single-use `300s` transaction-bound challenges (`SHA-256(JCS({ org_id, user_id, action_scope, target_id, payload_digest }))`), WebAuthn `authenticatorData` (`rpIdHash` SHA-256, `UP`/`UV` bit checks, monotonic `signCount` clone detection) + `clientDataJSON` (`type === "webauthn.get"`, `challenge`, `origin`) + cryptographic signature verification, and single-use `step_up_receipt` issuance & redemption (`v9_webauthn_stepup_receipts`).
  - Enforced when org step-up policy requires it on `POST /orgs/:orgId/artifacts/:artifactId/approve-merge` (bound to `head_sha`) and `POST /orgs/:orgId/rooms/:roomId/risky-approvals/:approvalId/decide` + Slack/Telegram callbacks (`403 STEP_UP_WEBAUTHN_REQUIRED` + signed Passkey Console deep-link URL when `CRITICAL` Slack/Telegram callback requires hardware step-up).

### N3-B — 4-Layer Zero-Trust Multi-Agent Firewall (`V9_AGENT_FIREWALL_V2_ENABLED`)

- **Owned Files:**
  - `apps/api/src/v9-agent-firewall.ts` (NEW)
  - `apps/api/src/w5-tool-connectors.ts` (also calls `registerV9AgentFirewallRoutes(app)`)
  - `apps/api/src/w2-mcp-a2a.ts`
  - `apps/api/src/webhooks-route.ts`
  - `apps/api/test/v9-n3-agent-firewall.test.ts` (NEW)
- **Scope:**
  - **ETDI Cryptographic MCP & Connector Tool-Schema Pinning (`v9_mcp_tool_pins`):** Deterministic `RFC 8785 JCS-SHA256` schema digest + optional `Ed25519` publisher signature verification; blocks silent tool description/inputSchema mutations (Rug-Pull / OWASP ASI02) with `409 MCP_TOOL_SCHEMA_DRIFT_BLOCKED`.
  - **Context Taint Guard (`v9_context_taint_marks`):** Marks untrusted external webhook / chat inputs and blocks agent outbound write sync on `w5-tool-connectors.ts` (`403 TAINTED_CONTEXT_HITL_REQUIRED`) unless cleared by an approved HITL `risky_action_approvals` receipt.
  - **Per-Agent `egressDomainAllowlist` & Anti-DNS-Rebinding IP-Pinned Egress (`v9_agent_egress_policies` + `resolveAndPinSafeEgressTarget`):** Enforces per-agent domain allowlists (`403 EGRESS_DOMAIN_NOT_ALLOWED`) and validates & pins resolved public IPs against TOCTOU rebinding across A/AAAA answers.

### N3-C — Kumiro Cloud Worktrees & Sandbox Output Drawer (`V9_CLOUD_WORKTREES_ENABLED`)

- **Owned Files:**
  - `apps/api/src/v9-cloud-worktrees.ts` (NEW)
  - `apps/api/src/w2-sandbox-adapter.ts` (also calls `registerV9CloudWorktreeRoutes(app)`)
  - `apps/web/src/api/w2.ts`
  - `apps/web/src/console/W2RuntimePage.tsx`
  - `apps/api/test/v9-n3-cloud-worktrees.test.ts` (NEW)
- **Scope:**
  - Managed network-isolated worktree execution (`network_policy = 'isolated_no_internet'`, `enableInternet: false`) gated to `Pro ($8/mo)` / `Team ($20/seat/mo)`+ via `evaluateCloudWorktreeEntitlement` (`402 PLAN_UPGRADE_REQUIRED` on `Free`), verifying `TaskDO.checkPathsCoveredByLease` (`409 WORKTREE_LEASE_CONFLICT` when paths violate active file leases), minting `SHA-256` `Sandbox Verified` receipts (`verified_receipt_sha256`), exposing `POST/GET /orgs/:orgId/rooms/:roomId/worktrees`, `POST .../worktrees/:worktreeId/rerun`, `GET .../worktrees/:worktreeId/logs`, and rendering the **Cloud Worktrees & Sandbox Output Drawer** in `W2RuntimePage.tsx` using strictly `var(--k-*)` tokens (`0` hardcoded hex/rgb literals).
