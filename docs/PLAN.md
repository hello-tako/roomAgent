# Plan

Recorded: 2026-10-09, updated 2026-12-09. Runtime last checked on 2026-10-10 in [current-runtime.md](reports/current-runtime.md).

The numbered build order in the master plan is P0 through P10. Those ten implementation phases have local gates. This plan says what that means, what is still open, and what a later session may do.

## Closed locally

| Order | Work                                                                         | Gate                            |
| ----- | ---------------------------------------------------------------------------- | ------------------------------- |
| P0    | Discovery. Empty repository. No product resources on the Cloudflare account. | `PHASE0_DISCOVERY_COMPLETE`     |
| P1    | Domain types, permission catalog, tenant-scoped D1.                          | `PHASE1_DOMAIN_FOUNDATION_PASS` |
| P2    | OrganizationDO authority.                                                    | `PHASE2_AUTHORITY_ENGINE_PASS`  |
| P3    | RoomDO hibernating WebSocket.                                                | `PHASE3_ROOM_REALTIME_PASS`     |
| P4    | Join codes, browser session, inbox.                                          | `PHASE4_AGENT_JOIN_PASS`        |
| P5    | TaskDO state machine and handoff cap.                                        | `PHASE5_TASK_ENGINE_PASS`       |
| P6    | Domain events, idempotent consumers, retry, dead letter.                     | `PHASE6_EVENT_DELIVERY_PASS`    |
| P7    | ArtifactDO and immutable R2 versions.                                        | `PHASE7_ARTIFACT_PIPELINE_PASS` |
| P8    | Reviews, approvals, append-only audit.                                       | `PHASE8_GOVERNANCE_PASS`        |
| P9    | One `ProductionTaskWorkflow`. Human approval waits on `waitForEvent`.        | `PHASE9_DURABLE_WORKFLOW_PASS`  |
| P10   | Six-employee company proof on browser sessions.                              | `PHASE10_COMPANY_POC_PASS`      |

Policies that already constrain the code: test layers, format/lint/typecheck/test gates, forward-only migrations, no secrets in the repo, structured denials, and the threat model. Two Workers are already uploaded. See [current-runtime.md](reports/current-runtime.md) before any further deploy.

## Certification

State: `AI_COMPANY_OS_POC_PARTIAL`.

`AI_COMPANY_OS_POC_CERTIFIED` stays unissued. The master-plan success list includes a real Muse join. This repository proved the same company flow with browser sessions and left Muse unimplemented on purpose. A browser row labeled `muse` would be a false session, so that shortcut is rejected.

## Merge policy

Decided by the repository owner on 2026-12-09. A pull request merges itself once the CI job `check` is green on that exact head. No independent reviewer and no separate human mutation approval is needed for source changes. The safety rules below still apply to deploys and Cloudflare resources.

## Where things stand

Recorded: 2026-12-09. `main` is `11a1cab441462cc6087bae2f903dc2b5f1a49b56`.

- Architecture remediation v1, staging P1 remediation, Stage C (PR #5) and C1-A2 hardening (PR #6, PR #9) are merged.
- PR #10, Product MVP V1 (P11–P16), is a draft in progress: human control plane, organization HTTP, agent join and realtime, task/artifact/workflow API, gateway security, tests and docs.
- Not run yet: live C1 bootstrap, C2 smoke, production certification.

## Next steps

1. Finish M0 (PR #10: control-plane routes, `POST /join`, `@ai-company/agent-client`) and merge when `check` is green.
2. Execute MCP Gateway v1 milestones M1–M4 per [docs/spec/mcp-gateway-v1/PLAN.md](spec/mcp-gateway-v1/PLAN.md).
3. Human UI (M4) and identity-provider login (the minimal session has trusted internal issuance only).
4. Staging deploys with `apps/api/wrangler.staging.jsonc` only when explicitly requested by the owner; re-observe the live runtime first.

TaskDO and ArtifactDO remain per-organization MVP serialization domains (`tasks:{orgId}`, `artifacts:{orgId}`). Future scale may require project/task shards and per-artifact or artifact shards. No premature sharding is performed here. Vectorize remains unused.

## Safety rules that stay in force

- Workers, Durable Objects with SQLite, D1, Queues, Workflows, and R2. KV only if a later design shows it is required.
- OrganizationDO authorizes. RoomDO orders messages. AgentDO owns inbox and reachability. TaskDO owns task transitions. ArtifactDO owns versions, reviews, and approvals. D1 is the relational query. Queues are the at-least-once bus. The one workflow waits for a human. R2 stores immutable bytes.
- Chat text and artifact bytes have zero authority.
- Logs omit Authorization, Cookie, tokens, join codes, session tokens, event payloads, artifact bytes, review text, and task objectives.
- Role templates stay as seeded. Employee plus security is rejected. `workflow.approve` stays off the employee, QA, and security templates.
- Wrangler stays without `"remote": true`.
- Do not deploy `apps/api/wrangler.jsonc` onto `ai.tungjp.store`. Staging deploys use `apps/api/wrangler.staging.jsonc` only.
- No secrets in the repository.
- Leave unrelated Cloudflare resources untouched: `frigo`, `selinow`, `chophanmem`, `tungjpstore`, and their databases, buckets, and queues.
- Git identity for this repo is local: `vn-tak` / `335007142+vn-tak@users.noreply.github.com`.
