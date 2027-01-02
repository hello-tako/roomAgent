# Status

## V14 audit and upgrade plan (2027-01-01)

Current state after PR #232, ranked risks and the wave plan, written in Vietnamese: [v14/takeover-v2-upgrade-spec.md](v14/takeover-v2-upgrade-spec.md). The sections below record older states.

## Kumiro V3 release candidate

Reviewed in December 2026. The V3 branches are stacked **drafts for owner review**, not an applied release. Do not merge from an old auto-merge statement. [Phase evidence](handoffs/codex-v3-report.md), [known limits](handoffs/codex-v3-blockers.md), [owner deployment and rollback runbook](deploy/kumiro-dev-runbook.md).

| Environment            | Surface/endpoint                                                                                    | Verified by this stack                                                                                                                    |
| ---------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Local                  | Separate loopback API, landing, Console and internal app; see `packages/domain/src/brand.ts`        | Synthetic workerd/MCP, git worktrees, browser captures, mobile Lighthouse and dry-runs; no external service used for execution.           |
| Staging (tungjp.store) | Existing staging API/Console/landing and isolated staging resources                                 | Existing config bundled locally. No live health, Access policy, D1 version, credentials or remote smoke asserted here.                    |
| prod-kumiro            | Proposed `kumiro.dev`, `www.kumiro.dev`, `console.kumiro.dev`, `admin.kumiro.dev`, `api.kumiro.dev` | New names/configs only. D1 UUID is a placeholder; DNS, certificates, Access, secrets and data must be independently provisioned/verified. |
| Legacy production      | `ai.tungjp.store` and its existing resources                                                        | **Frozen.** No changes, probes, migrations, data transfers or cleanup in this effort.                                                     |

## Archived merge policy (earlier work; not authorization for this stack)

Decided by the repository owner on 2026-12-09. A pull request merges itself once the CI job `check` is green on that exact head. No independent reviewer (Muse or anyone else) is required, and source changes need no separate human mutation approval. Technical safety rules at the end of this file still apply.

## Previously recorded repository state (not a current verification)

Recorded: 2026-12-09.

- `main` is `11a1cab441462cc6087bae2f903dc2b5f1a49b56`.
- PR [#5](https://github.com/hello-tako/roomAgent/pull/5) (Stage C bootstrap and smoke) is merged.
- PR [#6](https://github.com/hello-tako/roomAgent/pull/6) and PR [#9](https://github.com/hello-tako/roomAgent/pull/9) (C1-A2 hardening and review follow-up) are merged.
- PR [#10](https://github.com/hello-tako/roomAgent/pull/10) (Product MVP V1, P11–P16) is a draft work in progress.
- Live C1 bootstrap, C2 smoke and production certification have not been run. Certification stays `AI_COMPANY_OS_POC_PARTIAL`. Muse and CUE adapters are not implemented.

## Previously recorded runtime (not a new live check)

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
