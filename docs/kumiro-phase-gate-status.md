# Kumiro.dev phase gate status

Recorded 2026-12-12 from branch `codex/phase1-5-implementation`, commit `de7cad0`.

## Evidence baseline

- CI run #231 passed.
- API bootstrap, staging, and Stage-C tests passed, 13/13 targeted checks.
- API typecheck, lint, format, and D1 preflight passed.
- OAuth route limits, workspace-scoped billing idempotency, and checkout host allowlist are implemented.

## Staging evidence

- Cloudflare account `<cloudflare-account-id>` verified.
- D1 `kumiro-db`, ID `013c1306-80ae-4de4-a6bd-3891916f41a8`, APAC.
- Migrations `0001` through `0027` applied remotely. The ledger contains 27 rows and no pending migration.
- Worker `kumiro-staging` deployed at version `37f29ba5-bdf2-4a2a-8128-682fefb97c38`.
- Staging URL `https://kumiro-staging.<account-subdomain>.workers.dev`.
- `/health` and `/healthz` returned HTTP 200.
- `/mcp` rejects GET with HTTP 405 and requires POST. Invalid unauthenticated `room_join` returns `JOIN_CODE_INVALID` without creating a session.
- R2 `kumiro-artifacts` exists.
- Queues `kumiro-domain-events`, `kumiro-agent-delivery`, and `kumiro-dead-letter` each have one producer and one `kumiro-staging` consumer.
- Worker observability is enabled with head sampling rate 1.

## Gate matrix

| Phase                          | Status  | Evidence or remaining work                                                                                                                                                                                         |
| ------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P0 scope and acceptance        | PARTIAL | ICP, launch country, language, pricing, quota, retention, SLO, RTO/RPO, RACI, and acceptance sign-off are not recorded.                                                                                            |
| P1 core API and agent protocol | PARTIAL | Core lifecycle, idempotency, quotas, correlation, and contract tests exist. A single frozen public cross-agent envelope remains.                                                                                   |
| P2 interoperability            | PARTIAL | Typed handoff, queues, DLQ, replay, R2 manifest, and tenant tests exist. Reference coding/video/support agents and provider adapters remain.                                                                       |
| P3 UX/product shell            | PARTIAL | Console, onboarding, rooms, tasks, and timeline exist. Full artifact/admin/offline/accessibility/error-path coverage remains.                                                                                      |
| P4 auth/session and OAuth      | PARTIAL | Access fallback, owner-scoped sessions, OAuth state/PKCE routes, callback limits, and workspace-link migration exist. Provider apps, secrets, mocks, and staging callback E2E remain.                              |
| P5 Dodo billing                | PARTIAL | Checkout guards, org-scoped idempotency, webhook schema foundation, and billing migration exist. Dodo product IDs, credentials, sandbox checkout/webhook E2E, reconciliation, portal, and quota middleware remain. |
| P6 Cloudflare staging          | PASS    | D1 migration receipt, Worker deploy, health smoke, R2 existence, queue consumers, and observability verified.                                                                                                      |
| P7 domain and edge security    | BLOCKED | Production Worker, DNS, TLS, Access policy, WAF/rate limits, and exact OAuth callbacks remain.                                                                                                                     |
| P8 observability, security, DR | PARTIAL | Request IDs, redaction, and observability config exist. Alerts, runbooks, backup/restore drill, and rollback drill remain.                                                                                         |
| P9 full staging E2E            | BLOCKED | OAuth, billing, mixed-agent workflow, chaos, mobile/accessibility/performance evidence remain.                                                                                                                     |
| P10 commercial readiness       | BLOCKED | Legal, pricing, refunds, support, escalation, and KPI sign-off remain.                                                                                                                                             |
| P11 canary and GA              | BLOCKED | Production resources, provider apps, secrets, staged flags, rollback, hypercare, and GA approval remain.                                                                                                           |

Production remains closed until P0 decisions, provider setup, full staging E2E, security/DR, commercial sign-off, and canary evidence are complete.
