# Kumiro V10 ("Hyperion") — Waves H1–H3 & 35/35 Adversarial Security Review Self-Check

- **Base Commit:** `1dae820` (`v9/n5-ui6-complete`)
- **Stacked Branches:**
  - `v10/h1-protocol-mesh-sdks-bridge`
  - `v10/h2-swarm-timetravel-kg`
  - `v10/h3-commerce-compliance-siem-watchdog`
  - `v10/neon-hyperion-ui` (`eccf095`)
  - `v10/hyperion-complete` (integrated Staging release)
- **Migrations Added (`0127..0130`; `0001..0126` untouched byte-for-byte):**
  - `migrations/0127_v10_h2_swarm_orchestrator_and_time_travel.sql`
  - `migrations/0128_v10_h2_bitemporal_knowledge_graph.sql`
  - `migrations/0129_v10_h3_commerce_fountain_localization_pins.sql`
  - `migrations/0130_v10_h3_compliance_ocsf_siem_watchdog.sql`
- **Feature Flags (all default `"0"` in `apps/api/src/ultra-flags.ts` & Production):**
  - `V10_PROTOCOL_MESH_ENABLED`
  - `V10_SWARM_ORCHESTRATOR_ENABLED`
  - `V10_TIME_TRAVEL_BRANCHING_ENABLED`
  - `V10_KNOWLEDGE_GRAPH_V2_ENABLED`
  - `V10_LIVE_DOMAIN_WORKFLOWS_ENABLED`
  - `V10_COMPLIANCE_SIEM_WATCHDOG_ENABLED`

## Scope Delivered

1. **Wave H1 — Universal DPoP Auth, V10 Protocol Mesh, SDKs & Local CLI/Bridge:**
   - Native RFC 9449 `DPoP kmr_ett_*` ephemeral task-token authentication across `/mcp`, `/v1/*`, `/orgs/:orgId/rooms/:roomId/*`, A2A, and ACP with live `TaskDO`/sandbox lease glob verification (`apps/api/src/v10-protocol-mesh.ts`, `gateway-auth.ts`, `http-principal.ts`, `mcp-route.ts`, `v1-rest-route.ts`).
   - 12 first-class V10 MCP tools + unified `v9_agent_elicitations` + full `MODERN_MCP_REVISION` (`2026-07-28`) tool catalog bridge; 27 `/v1/*` V9/V10 REST endpoints + OpenAPI 3.1 `DPoPAuth` schema merger; A2A v1.0 SSE `message/stream` & cryptographic `tasks/handoff`; persistent `v10_acp_sessions`.
   - Zero-dep TypeScript `@kumiro/sdk` (`sdks/typescript/package.json`, `DpopSigner` with non-extractable EC P-256 private key, `streamRoomEvents` SSE, 28 V7/V9/V10 methods), typed sync + `AsyncKumiroClient` Python `kumiro-sdk`, `.kumiro.json` upward auto-discovery & `.gitignore` guard in `@kumiro/connect`, and secret-redacted NDJSON `GlassBoxNdjsonStreamer` in `@ai-company/bridge`.

2. **Wave H2 — Autonomous Swarm Orchestrator, Time-Travel Branching & Bi-Temporal KG v2:**
   - 5-stage deterministic Swarm Orchestrator (`fan_out -> parallel_execute -> critique_debate -> synthesize -> rubric_eval_gate`) with compile-time disjoint `globListsOverlap` lease partitioning, per-branch `microcents` circuit breakers, bounded auto-backtrack, and stale-lease standby agent takeover synchronized with `TaskDO` (`apps/api/src/v10-swarm-orchestrator.ts`).
   - Atomic Room Time-Travel Checkpoints (`v10_room_checkpoints` + immutable `v10_rich_artifact_versions`), CoW Speculative Branch Rooms (`v10_room_branches` with outbound side-effect shadow capture & nested speculative sandbox enforcement), 4-Plane Diff, and atomic selective 3-way merge (`apps/api/src/v10-time-travel-branching.ts`).
   - Bi-Temporal Scoped Knowledge Graph Memory v2 (`v10_kg_nodes`, `v10_kg_edges`, `v10_kg_conflicts`, `v10_kg_provenance_pins`) supporting 7 node kinds, `room -> department -> org` inheritance, recursive Agency Vault client isolation, write-time contradiction detection, and cryptographic provenance staleness checks (`apps/api/src/v10-knowledge-graph.ts`).

3. **Wave H3 — Live Domain Workflows, Compliance Exporter, OCSF v1.1 SIEM & Watchdog:**
   - HMAC-verified Commerce webhooks (`shopify`, `tiktok_shop`, `stripe_commerce`) with KMS v2 secrets, signed-payload dedupe, auto-triage `TaskDO` spawning, and human-gated `sync-live`; lossless `.fountain` Screenplay AST import/export + millisecond multi-track `.srt`/`.vtt` timeline; idempotent bidirectional Spatial Pin -> `TaskDO` bridge; and recursive-descent Localization ICU MessageFormat + KG Glossary validator (`apps/api/src/v10-live-domain-workflows.ts`).
   - Ed25519 + RFC 8785 JCS + RFC 9162 Merkle Compliance Evidence Bundle exporter & verifier (`EU AI Act`, `SOC 2 Type II`, `ISO-42001`) anchored to R2 WORM; real-time OCSF v1.1 SIEM stream (`datadog`, `splunk_hec`, `panther`, `generic_ocsf`, `r2_worm`) with tenant-bound R2 prefixes, KMS v2 encryption, IP-pinned egress, and 5-failure circuit breaker; and Self-Healing Autonomous Watchdog with iterative Tarjan SCC cycle breaking, expired-lease `v9_ephemeral_task_tokens` revocation fencing, deterministic fallback reassignment, and zero-mutation chaos drills (`apps/api/src/v10-compliance-siem-watchdog.ts`).

## Independent Adversarial Security Review Remediations (`35/35` Resolved)

- **Reviewer 1 (`18/18`: `6 HIGH`, `7 MED`, `5 LOW`):**
  - Closed room/task DPoP escapes across `/orgs/*`, `/v1/finops/summary`, `/v1/policies/simulate`, Remote MCP routers, W2 modern MCP RPC, `target_paths: []` shadowing, `mcp:`/`tool:` scope filters, and live `TaskDO`/sandbox lease verification (`R1-HIGH-1`, `R1-HIGH-2`, `R1-LOW-1`).
  - Blocked employee rubric suite shadowing, raw `test_output`/client lease self-attestation, unbound A2A handoff receipts, ACP `create_task` scope escalation, and DPoP self-refresh (`R1-HIGH-3`, `R1-HIGH-4`, `R1-MED-3`).
  - Closed cross-department KG writes, cross-room conflict/artifact SHA leaks, nested branch Agency Vault & speculative sandbox escapes, double-merge/double-resolve races, D1 100-bind chunking (`<= 40`/`<= 80`), `LIMIT 200` starvation, and JSON redactor depth/key redaction (`R1-HIGH-5`, `R1-HIGH-6`, `R1-MED-6`, `R1-MED-7`, `R1-LOW-3`, `R1-LOW-5`).
  - Hardened Swarm branch secret redaction, strict CAS stage/round/epoch fencing, room-wide circuit breakers, TaskDO takeover sync, non-executor overlap checks, strict `isUltraOwnedV1Path`/gateway flag gating, and ACP session close ownership (`R1-MED-1`, `R1-MED-2`, `R1-MED-4`, `R1-MED-5`, `R1-LOW-2`, `R1-LOW-4`).
- **Reviewer 2 (`17/17`: `5 HIGH`, `7 MED`, `5 LOW`):**
  - Bound Commerce webhook dedupe/topic strictly to signed payload fields, replaced cubic ReDoS `TRACK_DIRECTIVE_RE` with $O(N)$ linear parser, enforced KMS v2 crypto-shredding fail-closed `410` in `sync-live` + tombstoned `v10_commerce_connectors`/`v10_siem_stream_sinks` in `/kms/shred`, capped ICU recursion/issue amplification, hardened subtitle blank-line splitting, and fixed Spatial Pin TOCTOU races (`R2-HIGH-1`, `R2-HIGH-2`, `R2-HIGH-4`, `R2-MED-1`, `R2-LOW-2`, `R2-LOW-4`).
  - Locked SIEM `r2_prefix` to `siem-ocsf/${orgId}`, blocked reserved/Kumiro `auth_header_name` overrides, enforced non-empty Merkle proofs + key pinning in `/compliance/evidence-bundles/verify`, excluded `agent_readonly` & fenced expired leases/tokens in Watchdog, and fixed segment-boundary glob overlap (`R2-HIGH-3`, `R2-MED-2`, `R2-MED-3`, `R2-MED-4`, `R2-LOW-3`).
  - Hardened pre-truncation secret redaction & `close()` race in `GlassBoxNdjsonStreamer`, HTTPS/repo-relative `.kumiro.json` bounds & enclosing `.git`/`.gitignore` checks in `bridge`/`connect`, Python `normalize_dpop_htu`, non-extractable TS `DpopSigner` private key, and dynamic synthetic PAT fixture construction for push-protection safety (`R2-HIGH-5`, `R2-MED-5`, `R2-MED-6`, `R2-MED-7`, `R2-LOW-1`, `R2-LOW-5`).
