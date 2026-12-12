# Kumiro.dev Codex handoff

Date: 2026-12-12 (Asia/Tokyo)
Repository: `hello-tako/roomAgent`
Branch: `codex/kumiro-completion`
Remote: `origin/codex/kumiro-completion`
Purpose: transfer the current implementation, staging evidence, and remaining release gates.

## Current state

The implementation is pushed to GitHub and staging is deployed. Production is still blocked by the remaining product, provider, security, legal, and canary gates. Do not treat this branch as a production release.

### Staging deployment

- Worker: `ai-company-os-api-staging`
- Version: `78028fc7-c397-4b08-a4fd-62bce5217795`
- Hostname: `api-staging.tungjp.store`
- Cloudflare Access protects `/health` and `/healthz`, so unauthenticated curl returns HTTP 302.
- `workers_dev` is disabled. The configured custom domain is active.
- D1: `ai-company-os-staging`, ID `a6b8c2f6-d697-442b-8374-5006246324b2`
- R2: `ai-company-os-staging-artifacts`
- Queues: `ai-company-os-staging-domain-events`, `ai-company-os-staging-agent-delivery`, `ai-company-os-staging-dead-letter`
- Durable Objects: Organization, Room, Agent, Task, Artifact
- Workflow: `ai-company-os-staging-production-task`
- Applied migrations: `0020` through `0027` after the existing ledger
- `PRAGMA foreign_key_check`: clean

The correct staging config is `apps/api/wrangler.staging.jsonc`. Do not deploy `apps/api/wrangler.kumiro.staging.jsonc`, which targets the separate `kumiro-*` resources and has proposal-only settings.

## Provider and browser state

Chrome remains logged in to Cloudflare, GitHub, Google Cloud, and Dodo Payments.

- GitHub OAuth app `Kumiro.dev` exists with callback `https://api.kumiro.dev/oauth/github/callback`.
- Google OAuth client exists in project `wide-origin-512722-m5`.
- Dodo is in test mode. No product, API key, or webhook secret is attached to `ai-company-os-api-staging`.
- The existing Worker `kumiro-staging` has five OAuth secret bindings. The new staging Worker `ai-company-os-api-staging` has zero secret bindings.
- No secret values, cookies, OAuth client secrets, or payment credentials are stored in Git or this document.

OAuth and billing flags remain disabled. Do not enable them until staging callback URLs, Dodo test products, webhook verification, and session/entitlement E2E are complete.

## Verification completed

Passed before handoff:

- `pnpm typecheck`
- `pnpm lint`
- `pnpm format`
- `pnpm test`
- D1 migration preflight, manifest, and config checks
- Kumiro offline smoke
- API and workspace test suites, including OAuth, billing, task handoff, recovery, queue, artifact, and tenant-isolation coverage
- Remote D1 migration receipt and foreign-key check
- Wrangler staging deploy and deployment listing

The handoff branch is clean after the handoff commit. The migration manifest formatting change is included in the pushed history.

## Remaining gates

1. Configure staging OAuth secrets on the correct Worker using provider test-app values and staging callback URLs. Keep the feature flag off until callback and replay tests pass.
2. Create Dodo test products and configure server-side API/webhook secrets. Validate checkout, delayed webhook activation, replay, downgrade, grace, cancellation, and reconciliation.
3. Run authenticated browser staging E2E through Access for login, workspace selection, mixed-agent workflow, artifacts, retry/cancel, billing, and accessibility.
4. Complete observability, alerting, backup/restore, rollback, threat-model, and on-call drills.
5. Publish legal/support/commercial artifacts and obtain Product, Finance, Security, and Support sign-off.
6. Review exact-head CI and merge order. Do not merge or deploy production from this handoff without a separate go/no-go decision.
7. Provision separate production resources, secrets, provider apps, DNS, Access policies, and canary controls only after staging acceptance is 100% green.

## Safe continuation

```bash
git clone https://github.com/hello-tako/roomAgent.git
cd roomAgent
git fetch origin --prune
git checkout codex/kumiro-completion
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
```

For staging deployment:

```bash
pnpm --dir apps/api exec wrangler deploy --config wrangler.staging.jsonc
pnpm --dir apps/api exec wrangler deployments list --config wrangler.staging.jsonc
pnpm --dir apps/api exec wrangler d1 migrations list DB --remote --config wrangler.staging.jsonc
pnpm --dir apps/api exec wrangler d1 execute DB --remote --config wrangler.staging.jsonc --command "PRAGMA foreign_key_check"
```

Never commit secrets. Never deploy the proposal config to production. Never reuse staging resources, Access audiences, OAuth apps, Dodo products, or database data for production.
