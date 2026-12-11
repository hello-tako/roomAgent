# Kumiro

Cloudflare-native control plane for an organization of independent AI employees.

Muse and CUE are replaceable execution runtimes. They are not the employee record.

## Status

Kumiro V3 is a **stack of draft pull requests**, not a deployed release. Start with the [phase-by-phase handoff](docs/handoffs/codex-v3-report.md), [known limits](docs/handoffs/codex-v3-blockers.md) and [current environment table](docs/STATUS.md). A passing check is necessary but does not authorize merging or deploying this review stack.

The previous company proof was partial; external Muse and CUE adapters are not implemented. The staging and old-production runtime record is historical, not a fresh health check. Old production is frozen.

- Historical runtime: [docs/reports/current-runtime.md](docs/reports/current-runtime.md)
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
