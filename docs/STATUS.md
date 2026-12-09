# Status

## Merge policy

Decided by the repository owner on 2026-12-09. A pull request merges itself once the CI job `check` is green on that exact head. No independent reviewer (Muse or anyone else) is required, and source changes need no separate human mutation approval. Technical safety rules at the end of this file still apply.

## Current state

Recorded: 2026-12-09.

- `main` is `11a1cab441462cc6087bae2f903dc2b5f1a49b56`.
- PR [#5](https://github.com/hello-tako/roomAgent/pull/5) (Stage C bootstrap and smoke) is merged.
- PR [#6](https://github.com/hello-tako/roomAgent/pull/6) and PR [#9](https://github.com/hello-tako/roomAgent/pull/9) (C1-A2 hardening and review follow-up) are merged.
- PR [#10](https://github.com/hello-tako/roomAgent/pull/10) (Product MVP V1, P11–P16) is a draft work in progress.
- Live C1 bootstrap, C2 smoke and production certification have not been run. Certification stays `AI_COMPANY_OS_POC_PARTIAL`. Muse and CUE adapters are not implemented.

## Current runtime

Last observed: 2026-10-10. Re-observe before any deploy. Detail: [current-runtime.md](reports/current-runtime.md).

| Surface                            | What is live                                                                                                                                                                                                                                                                       |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `https://ai.tungjp.store`          | Worker `ai-company-os-api` version `a7acb953-ebae-46f8-9757-841100e121be`, uploaded 2026-10-08. `GET /health` returned HTTP 200. D1 `ai-company-os` has migrations `0001`–`0010`. This build is older than `main`.                                                                 |
| `https://api-staging.tungjp.store` | Worker `ai-company-os-api-staging` version `cd03f994-9bc8-4aca-84c0-0f11ce9e0b8d`, uploaded 2026-10-10. Cloudflare Access returns HTTP 302 before the Worker. D1 `ai-company-os-staging` has migrations `0001`–`0017` applied (0016 and 0017 applied 2026-12-10, 0 FK violations). |

`apps/api/wrangler.jsonc` on `main` is still the local placeholder. Do not deploy it onto `ai.tungjp.store`.

**Staging deploy status (2026-12-10)**: D1 `ai-company-os-staging` migrations `0016_leases.sql` and `0017_role_permissions_m4.sql` are applied (`17/17`). Next owner steps from an authenticated Mac (`wrangler login`): deploy API with `pnpm --filter @ai-company/api exec wrangler deploy --config wrangler.staging.jsonc`, and deploy Console M4 with `pnpm --filter @ai-company/web build && pnpm --filter @ai-company/api exec wrangler deploy --config ../web/wrangler.staging.jsonc`.

## Historical baseline (superseded where noted)

Recorded: 2026-10-09

Repository: https://github.com/hello-tako/roomAgent
Branch: `main`
Publication: the first commit on `main`. Phase reports still say ending SHA `none` because each phase closed while the tree was untracked.

Certification: `AI_COMPANY_OS_POC_PARTIAL`

The local company test gate is `PHASE10_COMPANY_POC_PASS`. That gate is the browser-session proof for organization `AI STUDIO LAB`. It is not `AI_COMPANY_OS_POC_CERTIFIED`. The blockers are in `docs/PLAN.md` and `docs/reports/publication.md`.

## Phase gates

| Phase | Gate                            | Record                            |
| ----- | ------------------------------- | --------------------------------- |
| 0     | `PHASE0_DISCOVERY_COMPLETE`     | `docs/PHASE0_DISCOVERY_REPORT.md` |
| 1     | `PHASE1_DOMAIN_FOUNDATION_PASS` | `docs/reports/phase1.md`          |
| 2     | `PHASE2_AUTHORITY_ENGINE_PASS`  | `docs/reports/phase2.md`          |
| 3     | `PHASE3_ROOM_REALTIME_PASS`     | `docs/reports/phase3.md`          |
| 4     | `PHASE4_AGENT_JOIN_PASS`        | `docs/reports/phase4.md`          |
| 5     | `PHASE5_TASK_ENGINE_PASS`       | `docs/reports/phase5.md`          |
| 6     | `PHASE6_EVENT_DELIVERY_PASS`    | `docs/reports/phase6.md`          |
| 7     | `PHASE7_ARTIFACT_PIPELINE_PASS` | `docs/reports/phase7.md`          |
| 8     | `PHASE8_GOVERNANCE_PASS`        | `docs/reports/phase8.md`          |
| 9     | `PHASE9_DURABLE_WORKFLOW_PASS`  | `docs/reports/phase9.md`          |
| 10    | `PHASE10_COMPANY_POC_PASS`      | `docs/reports/phase10.md`         |

## What runs locally

The API Worker is a stateless gateway, the queue consumers, and `ProductionTaskWorkflow`.

| Piece          | Local state                                                                                                                                                    |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OrganizationDO | Authority, roles, suspension, blocks, join codes. Tested. Not deployed.                                                                                        |
| RoomDO         | Hibernating WebSocket and monotonic sequence. Tested. Not deployed.                                                                                            |
| AgentDO        | Browser redeem, inbox, reachability, sweep. Tested. Not deployed.                                                                                              |
| TaskDO         | Task transitions and the handoff cap of 8. Tested. Not deployed.                                                                                               |
| ArtifactDO     | Immutable versions, reviews, final approval, security approval. Tested. Not deployed.                                                                          |
| D1             | Migrations `0001` through `0010` applied on the local placeholder database `ai-company-os` (`00000000-0000-4000-8000-000000000001`). Remote apply was not run. |
| Queues         | Local names `ai-company-os-domain-events`, `ai-company-os-agent-delivery`, `ai-company-os-dead-letter`. No remote queue was created.                           |
| Workflows      | One class, `ProductionTaskWorkflow`, binding `PRODUCTION_TASK`, local name `ai-company-os-production-task`. Not deployed.                                      |
| R2             | Local binding `ARTIFACTS` / `ai-company-os-artifacts`. No remote bucket was created.                                                                           |
| Adapters       | `BrowserAgentAdapter` is implemented. Muse and CUE remain labels in the schema and are not clients.                                                            |

`@ai-company/domain` is an API devDependency that the Worker imports.

## Company proof

Organization display name: `AI STUDIO LAB`.

| Employee                | Role      |
| ----------------------- | --------- |
| EMP01 CEO / Coordinator | executive |
| EMP02 Manager           | manager   |
| EMP03 Worker A          | employee  |
| EMP04 Worker B          | employee  |
| EMP05 QA                | qa        |
| EMP06 Security          | security  |

Six browser sessions. Each active binding is `runtime_type = BROWSER`, `adapter_type = browser`, `external_ref` null. Session rows store `token_hash` only. There is no seventh CUE employee. Muse and CUE were not contacted.

The project is room `PROJECT POC-001`. The task objective is `Create and review one small creative artifact.` The recorded path is in `docs/testing/e2e-company-poc.md`.

Delivery proof on that task: inbox `QUEUED`, then `DELIVERED` after the worker socket opens. The task stays `DELIVERED` until `ack`, then `ACKNOWLEDGED`, then `start` moves it to `WORKING`. Task ack does not set `current_task_id`. After sweep, availability is `DEGRADED`. Reachability while the socket is open is `BROWSER_CONNECTED`.

## Last recorded checks

These commands passed at the close of Phase 10, before this publication document:

- `pnpm test` — 92 passed (domain 14, policy 15, schemas 2, api 61)
- `pnpm typecheck` passed
- `pnpm lint` passed
- `pnpm format` passed

The push of this commit is the first GitHub Actions run. CI uses pnpm 10.33.2, Node 22, a frozen lockfile, `pnpm --filter @ai-company/api types`, format, lint, typecheck, and test. CI does not deploy.

## Safety rules

- Do not deploy `apps/api/wrangler.jsonc` onto `ai.tungjp.store`. It would replace the Worker that is already there.
- Staging deploys use `apps/api/wrangler.staging.jsonc` only.
- Never commit secrets.
- Leave unrelated Cloudflare resources on the same login untouched: `frigo`, `selinow`, `chophanmem`, `tungjpstore`, and their databases, buckets, and queues.

## Known engine limits

The local workflow engine can report instance status `running` while `waitForEvent` is pending. The `workflow_runs` row is `waiting_for_approval`. A 24 hour event timeout can print a hang warning. Denial paths throw `NonRetryableError`, and the local engine prints that while recording the instance as `errored`. Those logs are non-failures when the suite exit code is 0.
