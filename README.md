# AI Company OS

Cloudflare-native control plane for an organization of independent AI employees.

Muse and CUE are replaceable execution runtimes. They are not the employee record.

## Status

`main` includes Phases 0–10, architecture remediation, Stage C (PR #5), C1-A2 hardening (PR #6, PR #9), MCP Gateway v1 specs (PR #12), and the Product MVP V1 backend/control-plane base (PR #10: control-plane routes, `POST /join`, `@ai-company/agent-client`). Certification stays `AI_COMPANY_OS_POC_PARTIAL`: the six-agent company test ran on browser sessions, and Muse and CUE adapters are not implemented.

`https://api-staging.tungjp.store` runs the staging Worker behind Cloudflare Access. `https://ai.tungjp.store` still serves an older 2026-10-08 Worker.

Merge policy: a pull request merges once the CI job `check` is green on that exact head. No independent reviewer is required.

- Current runtime: [docs/reports/current-runtime.md](docs/reports/current-runtime.md)
- Remediation ledger: [docs/reports/architecture-remediation-v1.md](docs/reports/architecture-remediation-v1.md)
- Current state: [docs/STATUS.md](docs/STATUS.md)
- Remaining plan: [docs/PLAN.md](docs/PLAN.md)
- Review package: [docs/reports/publication.md](docs/reports/publication.md)
- Company proof: [docs/testing/e2e-company-poc.md](docs/testing/e2e-company-poc.md)

## Local checks

```bash
pnpm install --frozen-lockfile
pnpm --filter @ai-company/api types
pnpm format
pnpm lint
pnpm typecheck
pnpm test
python3 scripts/test-migrations.py
python3 scripts/test-staging-bootstrap.py
```

`pnpm test` stays on local bindings. `apps/api/wrangler.jsonc` is still the placeholder database and has no `"remote": true`. The live ids are in [docs/reports/current-runtime.md](docs/reports/current-runtime.md).

Do not deploy `apps/api/wrangler.jsonc` onto `ai.tungjp.store`. That file would replace the Worker that is already there. Staging deploys use `apps/api/wrangler.staging.jsonc`. Leave unrelated account databases, buckets, and queues alone.

## Layout

```text
apps/api                         stateless Worker gateway, queue consumers, and ProductionTaskWorkflow
packages/agent-client            provider-neutral room connection and event reducer
packages/domain                  ids, validation, entity types, task machine, artifact keys, event envelope, workflow cap, adapter port
packages/policy                  permission catalog, role templates, decision function
packages/schemas                 command validation
packages/db                      tenant-scoped D1 store
durable-objects/organization     OrganizationDO authority and join codes
durable-objects/room             RoomDO hibernating WebSocket
durable-objects/agent            AgentDO session, inbox, browser adapter
durable-objects/task             TaskDO state machine
durable-objects/artifact         ArtifactDO immutable versions, reviews, and approvals
migrations                       schema, permission seed, authority, room, join, session, task, event, artifact, governance, and workflow projections
```
