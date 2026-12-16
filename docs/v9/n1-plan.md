# Kumiro V9 — Wave N1 Plan (`v9/n1-realtime-streaming-r2`)

## 1. Scope & Deliverables

- **N1-1 (Hosted Runner SSE Token Streaming — `TTFT < 500 ms`):** Native SSE streaming (`stream: true` for OpenAI, OpenAI-Compatible, Anthropic; `:streamGenerateContent?alt=sse` for Gemini) behind `V9_STREAMING_ENABLED`, with separate TTFT (`12s`) and inter-chunk idle (`15s`, total cap `120s`) timeouts, `80ms` coalesced ephemeral `RoomDO.streamMessageDelta` broadcasts (`message.delta`, `0` D1/SQLite writes per chunk), and seamless JSON fallback for non-streaming mock endpoints.
- **N1-2 (Instant Cloud Starter Agent `< 30s` TTFV & Cloud Worktree Tier Gating):** Built-in `kumiro-cloud-starter` room participant provisioning behind `V9_STARTER_AGENT_ENABLED` backed by the `Free` plan `50 runs/month` quota (`v9_starter_agent_bindings` in migration `0117`), plus deterministic `Pro ($8)` / `Team ($20/seat)`+ entitlement gating (`402 PLAN_UPGRADE_REQUIRED`) for Cloud Worktree Sandboxes.
- **N1-3 (`O(M)` Large-Room Fan-Out & Queue Batching):** `RoomDO` immediate local-SQLite-first WebSocket broadcast, `transactionSync` batch insertion + single `deliveries.batch_created` frame (`O(M)` instead of `O(N * M)`), and parallel `Promise.all` + `AGENT_DELIVERY.sendBatch()` wake dispatches.
- **N1-4 (D1 Read Replication `withSession` & Metering Aggregate Cache):** `apps/api/src/d1-session.ts` wrapping Cloudflare D1 `withSession(bookmark ?? "first-unconstrained")` + `x-d1-bookmark` propagation, plus 30-second isolate aggregate caching in `w7-metering-billing.ts` to eliminate 8-table `COUNT(*)` query storms on per-message metering.
- **N1-5 (Yjs CRDT `.yjs.gz` R2 Cold Snapshot Offload):** Gzip-compressed Yjs state & snapshot offload to `env.ARTIFACTS` R2 (`w3-collab/${orgId}/${roomId}/${docId}/v${version}.yjs.gz`) with SHA-256 verification and transparent R2 hydration on read/sync/restore.

## 2. File Ownership Partition (Zero Overlap)

- **Builder N1-A:** `packages/domain/src/agent-protocol.ts`, `apps/api/src/hosted-runner.ts`, `apps/api/src/v9-starter-agent.ts`, `apps/api/src/control-plane.ts`, `apps/api/src/w2-sandbox-adapter.ts`, `apps/api/test/v9-n1-streaming-and-starter.test.ts`.
- **Builder N1-B:** `durable-objects/room/src/room-do.ts`, `apps/api/src/d1-session.ts`, `apps/api/src/w7-metering-billing.ts`, `apps/api/src/w3-crdt-collab.ts`, `apps/api/test/v9-n1-fanout-d1session-r2yjs.test.ts`.
