# Kumiro V9 — Wave N3 Self-Check & Independent Security Audit Evidence

- **Branch:** `v9/n3-fido2-zerotrust-cloud-worktrees`
- **Base Commit:** `3ba0e1d` (`v9/n2-ide-deeplinks-connect-glassbox`)
- **Migrations Added:** `0119_v9_n3_webauthn_and_firewall.sql`, `0120_v9_n3_cloud_worktrees.sql` (`0001..0118` untouched byte-for-byte)
- **Feature Flags Added (Default `"0"`):**
  - `V9_WEBAUTHN_STEPUP_ENABLED`
  - `V9_AGENT_FIREWALL_V2_ENABLED`
  - `V9_CLOUD_WORKTREES_ENABLED`

## 1. Wave N3 Deliverables

1. **N3-A — FIDO2 / WebAuthn Passkeys & RFC 9470 Hardware-Backed Transaction Step-Up (`V9_WEBAUTHN_STEPUP_ENABLED`):**
   - Pure Web Crypto `ES256` (ECDSA P-256 DER & P1363) + `Ed25519` passkey registration with mandatory cryptographic proof-of-possession, per-org `(org_id, credential_id_b64url)` scoping, `rpIdHash` / `UP+UV` / monotonic `signCount` clone detection, single-use `300s` RFC 9470 challenges & `step_up_receipt` tokens bound to `SHA-256(JCS({ action_scope, org_id, payload_digest, target_id, user_id }))`, non-mutating precheck + post-CI/lease atomic redemption on `approve-merge` & V7 `room_approvals` merge decisions, and `risky-approvals` Console + HMAC-signed Slack/Telegram Passkey deep-links (`test/v9-n3-webauthn-stepup.test.ts`).
2. **N3-B — 4-Layer Zero-Trust Multi-Agent Firewall (`V9_AGENT_FIREWALL_V2_ENABLED`):**
   - **Layer 3 (ETDI Tool-Schema Pinning):** Deterministic `RFC 8785 JCS-SHA256` + optional `Ed25519` publisher signature verification (`v9_mcp_tool_pins`); blocks silent tool description/inputSchema mutations, omitted schemas on pinned connectors, and `/mcp` `source_id` spoofing with `409 MCP_TOOL_SCHEMA_DRIFT_BLOCKED`.
   - **Layer 2 (Context Taint Guard):** Automatic room tainting on inbound W5 tool webhooks, universal `/v1/hooks/:hookId` webhooks, and external chat connectors (`v9_context_taint_marks`); blocks agent outbound write sync (`403 TAINTED_CONTEXT_HITL_REQUIRED`) unless backed by a post-taint, target-bound, single-use approved HITL `risky_action_approvals` receipt (`v9_taint_approval_redemptions`).
   - **Layer 4 (Per-Agent Egress Domain Allowlist & Anti-DNS-Rebinding):** Per-agent `v9_agent_egress_policies` (`403 EGRESS_DOMAIN_NOT_ALLOWED`) + fail-closed dual-DoH pre-send TOCTOU DNS rebinding guard (`SSRF_DNS_UNRESOLVED` / `SSRF_DNS_REBIND_DETECTED`) and expanded IPv6 (`6to4`, `NAT64`, site-local, discard) / IPv4 (`198.18.0.0/15`, `192.0.0.0/24`) private CIDR blocks (`test/v9-n3-agent-firewall.test.ts`).
3. **N3-C — Kumiro Cloud Worktrees & Console Sandbox Output Drawer (`V9_CLOUD_WORKTREES_ENABLED`):**
   - Managed network-isolated worktree execution (`enableInternet: false`, `network_policy = 'isolated_no_internet'`) gated to `Pro ($8/mo)` / `Team ($20/seat/mo)`+ (`402 PLAN_UPGRADE_REQUIRED` on `Free`), `org_repos` ownership check on `CF_WORKTREE_CONTAINER` (`403 REPO_NOT_LINKED`), org-wide strictly active `TaskDO.checkActiveWorktreeLease` guard (`409 WORKTREE_LEASE_CONFLICT`), deterministic `SHA-256` `Sandbox Verified` receipts, and slide-over Console **Sandbox Output & 1-Click Re-run Drawer** in `W2RuntimePage.tsx` (`test/v9-n3-cloud-worktrees.test.ts`).

## 2. Independent Security & Code Review Remediation (`16 / 16` Resolved)

An independent read-only Security Reviewer audited the entire `Wave N2 + Wave N3` diff against `2c6e2cd` and reported **`6 HIGH`, `7 MED`, `3 LOW`**. Every single finding was fixed and backed by automated regression tests:

- `HIGH-1`: Eliminated premature `step_up_receipt` burn on transient `CI_PENDING` / `APPROVAL_REQUIRED` and closed employee / V7 `room_approvals` merge bypass (`v9-webauthn-stepup.ts`, `github-merge-route.ts`, `room-approvals.ts`).
- `HIGH-2`: Enforced mandatory proof-of-possession signatures on `register/verify`, scoped `UNIQUE (org_id, credential_id_b64url)`, and allowed same-user revoked credential reactivation (`0119`, `v9-webauthn-stepup.ts`).
- `HIGH-3`: Bound HITL taint-bypass `approval_id` to `action_kind = 'external_send'`, `expires_at > now`, `decided_at >= latest_taint_at`, matching connector target, and single-use `v9_taint_approval_redemptions` (`v9-agent-firewall.ts`, `w5-tool-connectors.ts`).
- `HIGH-4`: Closed `tool_schema` omission bypass on `active` connector pins, required live schema on `/mcp/remote-verify`, decoupled `/mcp` `tools/call` pin checks from `W2_MCP_MODERN_ENABLED`, and enforced `"kumiro-mcp"` pin before custom `source_id` (`v9-agent-firewall.ts`, `w2-mcp-a2a.ts`, `mcp-route.ts`).
- `HIGH-5`: Enforced `{ requireDnsAnswer: true }` fail-closed IP pinning, removed outbound `x-kumiro-pinned-ip` header leak, and blocked IPv6 `2002::/16`, `64:ff9b:1::/48`, `fec0::/10`, `100::/64` & IPv4 `198.18.0.0/15`, `192.0.0.0/24` (`webhooks-route.ts`, `v9-agent-firewall.ts`).
- `HIGH-6`: Added org-wide strictly active `TaskDO.checkActiveWorktreeLease` preventing omitted-`target_paths`, cross-room omitted-`task_id`, and 30-minute expired-lease grace-window bypasses (`task-do.ts`, `v9-cloud-worktrees.ts`).
- `MED-1..7` & `LOW-1..3`: Enforced `require_for_merge` on `merge` risky approvals + strict `rp_id` allowlist (`MED-1`), blocked `agent_readonly` pin DoS & cross-room pin hijack + added inbound webhook/chat taint hooks (`MED-2`), added human lease collision check + pre-store command secret validation + `CF_WORKTREE_CONTAINER` `org_repos` check (`MED-3`), closed intra-org private room name disclosure on `/oauth/mcp/client-info` + bound `target_room_id` across `/authorize -> /consent` (`MED-4`), hardened `@kumiro/connect` ancestor symlink walk + `.vscode/mcp.json` git secret guard (`MED-5`), enforced `ROOM_PAUSED` / `AGENT_MUTED` / rate & pending caps / `employees.status = 'active'` / `task_id` room check on Glass-Box (`MED-6`), switched body parsers to streaming `limitedBody` (`MED-7`), fixed `RoomPage` per-actor `activity_id` keying & `W2RuntimePage` drawer race/`Escape` dismissal (`LOW-1`, `LOW-2`), and added `-- Rollback:` headers + `V9PopulatedDatabaseMigrationTests` (`LOW-3`).
