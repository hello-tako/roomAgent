# Kumiro.dev phase gate status

Recorded 2026-12-12 from `main`, local HEAD `5dc780a`.

## Current evidence

- GitHub PR chain #42, #43, #44, #46, #47, and #49 merged. CI for the merged chain is green.
- Repository-wide typecheck and lint pass.
- Domain capability registry now covers `coding.execute`, `video.render`, and `support.reply`, each versioned and cancellable. Domain tests pass, 23 tests across 9 files.
- Offline smoke tests pass, 5/5.
- D1 preflight config pass.

## Staging evidence

- Cloudflare account `ef250a88911fd24073cb73d1c07e0218` authenticated as `tungbipdz@gmail.com`.
- D1 `kumiro-db`, ID `013c1306-80ae-4de4-a6bd-3891916f41a8`, APAC.
- Remote D1 migrations `0001` through `0027` applied. Ledger count 27, max ID 27. Latest entries are `0025_billing_oauth.sql`, `0026_oauth_workspace_links.sql`, and `0027_billing_runtime.sql`.
- Worker `kumiro-staging` deployed at version `2aac80ba-ba76-4648-abc4-a8a2f177ba90`.
- Staging URL `https://kumiro-staging.tungbipdz.workers.dev`.
- `/health` and `/healthz` returned HTTP 200.
- `/mcp` rejects GET with HTTP 405.
- Invalid unauthenticated `room_join` returns structured `JOIN_CODE_INVALID` without creating a session.
- R2 `kumiro-artifacts` exists in APAC, Standard storage. Lifecycle has an enabled multipart-abort rule at 604800 seconds.
- Queues `kumiro-domain-events`, `kumiro-agent-delivery`, and `kumiro-dead-letter` each have one producer and one `kumiro-staging` consumer. Domain and delivery queues use two retries and the configured dead-letter queue.
- Worker observability is enabled with head sampling rate 1.

## Gate matrix

| Phase                          | Status              | Evidence or remaining work                                                                                                                                                                                         |
| ------------------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P0 scope and acceptance        | PARTIAL             | ICP, launch country, language, pricing, quota, retention, SLO, RTO/RPO, RACI, and acceptance sign-off are not recorded.                                                                                            |
| P1 core API and agent protocol | PASS WITH FOLLOW-UP | Typed envelope, lifecycle/error taxonomy, tenant/workspace/authz/idempotency/artifact validation, quotas, correlation IDs, and contract tests exist. Public envelope freeze evidence remains to be signed.         |
| P2 interoperability            | PARTIAL             | Typed handoff, capability registry, queues, DLQ, replay, R2 manifest, and tenant tests exist. Provider adapters and runnable coding/video/support reference agents remain.                                         |
| P3 UX/product shell            | PARTIAL             | Console, onboarding, rooms, tasks, and timeline exist. Full artifact/admin/offline/accessibility/error-path browser evidence remains.                                                                              |
| P4 auth/session and OAuth      | PARTIAL             | Access fallback, owner-scoped sessions, OAuth state/PKCE routes, callback limits, and workspace-link migration exist. Provider apps, secrets, mocks, and staging callback E2E remain.                              |
| P5 Dodo billing                | PARTIAL             | Checkout guards, org-scoped idempotency, webhook schema foundation, and billing migration exist. Dodo product IDs, credentials, sandbox checkout/webhook E2E, reconciliation, portal, and quota middleware remain. |
| P6 Cloudflare staging          | PASS                | Dry-run, deploy receipt, remote migration receipt, health smoke, MCP negative smoke, R2 existence/lifecycle, queue consumers, and observability verified.                                                          |
| P7 domain and edge security    | BLOCKED             | Production Worker, DNS, TLS, Access policy, WAF/rate limits, and exact OAuth callbacks remain.                                                                                                                     |
| P8 observability, security, DR | PARTIAL             | Request IDs, redaction, tenant hash, telemetry config, and runbooks exist. Alerts plus remote backup/restore and rollback drills remain.                                                                           |
| P9 full staging E2E            | BLOCKED             | OAuth, billing, mixed-agent workflow, chaos, mobile/accessibility/performance evidence remain.                                                                                                                     |
| P10 commercial readiness       | BLOCKED             | Legal, pricing, refunds, support, escalation, KPI drafts exist. Product, Finance, Security, and Support sign-off remains.                                                                                          |
| P11 canary and GA              | BLOCKED             | Production resources, provider apps, secrets, staged flags, rollback, hypercare, and GA approval remain.                                                                                                           |

## Release decision

Production remains closed until P0 decisions, provider setup, full staging E2E, security/DR, commercial sign-off, and canary evidence are complete.

## Known access limitation

The authenticated Wrangler token has Workers and D1 write scopes. R2 and queue inventory evidence was read through the Cloudflare API connection. No secret values were created or printed.
