# Kumiro V10 ("Hyperion") — Waves H1–H3 Implementation Plan

- **Base Commit:** `1dae820` (`v9/n5-ui6-complete`)
- **Stacked Backend Branches:**
  - `v10/h1-protocol-mesh-sdks-bridge` (Universal DPoP Edge Auth, V10 MCP/REST/OpenAPI 3.1/A2A SSE/ACP, TypeScript & Python V10 SDKs, `@kumiro/connect` `.kumiro.json` & Bridge Glass-Box Streamer)
  - `v10/h2-swarm-timetravel-kg` (Autonomous 5-Stage Swarm Orchestrator, Room Time-Travel Checkpoints & CoW Speculative Branch Rooms, Bi-Temporal Scoped Knowledge Graph Memory v2)
  - `v10/h3-commerce-compliance-siem-watchdog` (Live Multi-Channel Commerce Webhooks, Fountain/ms-SRT Studio, Spatial Pin -> `TaskDO` Bridge, Localization ICU Ops, Ed25519 Compliance Evidence Exporter, Real-Time OCSF v1.1 SIEM Stream & Self-Healing Autonomous Watchdog)
- **Parallel UI Branch (`gemini-4-neon-xhigh`):**
  - `v10/neon-hyperion-ui` (`-45%..55%` Initial JS Bundle Gzip Cut, Async Cross-Room `Cmd+K` Omni-Bar v2, 5-Hub Adaptive Rail, 6-Mode Wide Resizable Room Stage + Mobile Swipe Sheet, V10 Compliance/SIEM/Watchdog Control Studio Tab, 5-Tab Dual-Theme Live Product Playground on Landing)
- **Migrations:** `0127..0130` (`0001..0126` untouched byte-for-byte)
- **Flags (Default `"0"` in `ultra-flags.ts`):** `V10_PROTOCOL_MESH_ENABLED`, `V10_SWARM_ORCHESTRATOR_ENABLED`, `V10_TIME_TRAVEL_BRANCHING_ENABLED`, `V10_KNOWLEDGE_GRAPH_V2_ENABLED`, `V10_LIVE_DOMAIN_WORKFLOWS_ENABLED`, `V10_COMPLIANCE_SIEM_WATCHDOG_ENABLED`.
