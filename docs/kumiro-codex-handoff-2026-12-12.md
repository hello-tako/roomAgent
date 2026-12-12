# Kumiro.dev Codex Handoff

> **Superseded (2026-12-12 JST).** Status claims below are historical. Runtime routes, staging and
> production Workers now exist; see `docs/runbooks/kumiro-billing-oauth.md` for the current
> OAuth, billing and rollout state.

Date: 2026-12-12 UTC
Repository: https://github.com/hello-tako/roomAgent
Handoff branch: `handoff/kumiro-codex-2026-12-12`
Owner: the repository owner
Purpose: transfer implementation and release coordination to the next Codex team.

## Executive status

Estimated commercial-production completion: ~40%.

The repository foundation is healthy, but this is not production-ready yet:

- Core platform, safety gates, migrations, and offline checks are substantially complete.
- PR #44 (release-runbook foundation) is draft/open and CI green.
- PR #46 (Dodo billing + Google/GitHub OAuth design/schema) is draft/open, head `bcacac9b22dc62e2a47a52394ba020ee3697b0e9`, CI run #183 green.
- PR #47 (Kumiro proposal config) is draft/open, head `d3862f18af6eba9c4cecaa93beee06a0d94c5848`, CI run #188 green.
- PR #46 and #47 are design/config work, not functional billing or social-login implementation.

## Cloudflare resources reserved for Kumiro

These are the five approved new resources. Existing production/staging resources were intentionally untouched.

- D1: `kumiro-db`, ID `013c1306-80ae-4de4-a6bd-3891916f41a8`, APAC, currently empty.
- R2: `kumiro-artifacts`, APAC, Standard, currently zero objects.
- Queue: `kumiro-domain-events`, ID `15b8f5d1799a41c59f0ce49cfcadd045`.
- Queue: `kumiro-agent-delivery`, ID `8b468b0823664c259c08c4e06b50db32`.
- Queue: `kumiro-dead-letter`, ID `5a39b26f45e84402ba6c9e2e6621a41e`.

Zone `kumiro.dev` is active but DNS records are empty. No Kumiro Worker or Access application is deployed. Do not deploy `apps/api/wrangler.kumiro.jsonc` directly: it is proposal-only and contains cron, queue consumers, Workflow, and custom-domain routes.

## Current security and auth findings

Migration `0025_billing_oauth.sql` adds OAuth/billing tables and the design document is in `docs/kumiro-billing-oauth.md`.

Important unresolved auth bridge:

- `human_sessions.identity_id` currently references Cloudflare Access `human_identities`.
- New `oauth_identities.id` cannot be used directly as a human session identity.
- Existing OrganizationDO session issuance only permits existing trusted methods and owner semantics.
- Do not reuse `issueHumanSession` as an OAuth bypass.
- A follow-up migration/contract is required for an explicit OAuth identity source or mapping, owner-only session issuance, verification, audit method, and workspace selection.

PKCE design is now corrected:

- State is single-use, short-lived, provider-bound, and redirect-bound.
- The original verifier must be retained in a secure same-browser transaction cookie or encrypted server-side record keyed by state digest.
- Consume/delete the verifier on first callback use.

## Billing/OAuth implementation blockers

No functional routes currently exist for:

- `/oauth/:provider/start`
- `/oauth/:provider/callback`
- `/billing/checkout`
- `/billing/webhook`

Before enabling them, configure through secret bindings only:

- Google OAuth client ID/secret.
- GitHub OAuth client ID/secret.
- OAuth state HMAC/encryption key.
- Dodo API key and webhook key.
- Session/cookie keys as required by the final contract.

Do not paste secrets into issues, chat, commits, or logs. Do not create live products or charges without the owner’s exact pricing, currency, trial, tax, cancellation, refund, and grace-period policy.

## Required implementation sequence

1. Freeze the owner/workspace/session-linking contract.
2. Implement and test the owner-only OAuth session bridge and migration (next migration after 0025).
3. Implement feature-flagged OAuth routes with provider mocks and replay/PKCE/open-redirect tests.
4. Implement feature-flagged Dodo hosted checkout, raw-body webhook verification, idempotent receipts, entitlement state machine, and reconciliation.
5. Create isolated staging config with verified Kumiro bindings. Keep production config separate.
6. Configure provider test apps, test products, and secrets through dashboard/bindings.
7. Deploy staging only, apply migrations, run browser E2E and failure-injection tests.
8. Add DNS/TLS/Access only after a Worker exists and health checks pass.
9. Review the stacked PR chain and merge only after exact-head CI and security review.
10. Production canary, progressive flag rollout, rollback rehearsal, and 24–72h hypercare.

## Acceptance checklist for commercial launch

- [ ] Core API and typed agent handoff contracts versioned.
- [ ] Coding, video, and support adapters pass mixed-agent E2E.
- [ ] Tenant isolation, quotas, retries, cancellation, DLQ, and replay verified.
- [ ] UX onboarding, task progress, artifacts, audit, retry/resume, responsive and accessibility tests pass.
- [ ] OAuth callback, PKCE, state replay, verified email, explicit linking, workspace selection, and session audit pass.
- [ ] Dodo checkout/webhook/reconciliation/replay/downgrade/grace tests pass in test mode.
- [ ] Staging Worker, D1, R2, Queues, DO, Workflow, DNS/TLS/Access and secrets verified.
- [ ] Production backup/restore, rollback, incident and support runbooks rehearsed.
- [ ] Terms, Privacy, DPA, refund/cancellation, abuse and support policies published.
- [ ] Go/no-go owner sign-off, canary, 24–72h hypercare, and zero open P0/P1 issues.

## Safe takeover commands

```bash
git clone https://github.com/hello-tako/roomAgent.git
cd roomAgent
git fetch origin --prune
git checkout handoff/kumiro-codex-2026-12-12
```

Review draft PRs #44, #46, and #47 before changing the merge order. Treat all provider credentials and dashboard state as external configuration, never as repository content.

## Explicit non-actions taken

- No secrets, API keys, OAuth client secrets, cookies, or browser session data were committed.
- No live Dodo products, charges, or subscriptions were created.
- No DNS records, Worker deployments, Access apps, or Cloudflare secrets were created.
- No existing production/staging Cloudflare resources were modified.
- No PR was merged.

## First task for the next team

Create a small, reviewable migration/contract PR for the OAuth-to-human-session bridge, with owner-only authorization and tests, before implementing provider callbacks. Then build billing/OAuth routes behind flags and run the staging gate.
