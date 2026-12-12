# Kumiro.dev phase gate status

Recorded 2026-12-12.

## Current evidence

- PRs #42, #43, #44, #46, #47, and #49 are merged.
- Typecheck, lint, domain tests, offline smoke, and D1 preflight pass.
- Capability registry covers coding, video, and support workflows.
- Each capability is versioned and cancellable.

## Staging evidence

- Cloudflare account access is verified through the approved connection.
- D1 `kumiro-db` is in APAC.
- D1 migrations `0001` through `0027` are applied.
- Worker `kumiro-staging` is deployed.
- Staging URL:
  `https://kumiro-staging.tungbipdz.workers.dev`
- `/health` and `/healthz` return HTTP 200.
- `/mcp` rejects GET with HTTP 405.
- Invalid `room_join` creates no session.
- R2 `kumiro-artifacts` is APAC Standard.
- R2 multipart-abort lifecycle is enabled at 604800 seconds.
- All three Kumiro queues have one staging consumer.
- Domain and delivery queues use two retries and the dead-letter queue.
- Worker observability is enabled with head sampling rate 1.

## Gate matrix

- P0 scope and acceptance: PARTIAL. Owner decisions and sign-off remain.
- P1 core API and agent protocol: PASS WITH FOLLOW-UP.
- P2 interoperability: PARTIAL. Reference agents remain.
- P3 UX/product shell: PARTIAL. Full browser evidence remains.
- P4 auth/session and OAuth: PARTIAL. Provider setup and E2E remain.
- P5 Dodo billing: PARTIAL. Products, credentials, E2E, and reconciliation remain.
- P6 Cloudflare staging: PASS. Deploy, migration, health, queue, R2 evidence pass.
- P7 edge security: BLOCKED. Production Worker, DNS, TLS, and Access remain.
- P8 observability/security/DR: PARTIAL. Alerts and restore drills remain.
- P9 full staging E2E: BLOCKED.
- P10 commercial readiness: BLOCKED.
- P11 canary and GA: BLOCKED.

## Release decision

Production remains closed until owner decisions, provider setup, full staging E2E,
security/DR, commercial sign-off, and canary evidence are complete.

OAuth and billing flags remain disabled.

## Known access limitation

No secret values were created or printed. R2 and queue inventory evidence came
through the Cloudflare API connection.
