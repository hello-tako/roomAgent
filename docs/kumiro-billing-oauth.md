# Kumiro paid plans and social sign-in design

This is a safe implementation contract. It does not create a Dodo account, register provider applications, charge a customer, publish a Worker, or store secrets.

## Decisions

- Dodo Payments is the billing system of record. Kumiro stores provider IDs, normalized subscription state, entitlement snapshots, and immutable webhook receipts.
- Checkout is hosted. The browser never receives a Dodo secret or creates a subscription directly.
- Access is granted only after a verified Dodo webhook or server-side reconciliation, never from a return URL alone.
- Google and GitHub use server-side authorization-code flow. State is single-use, short-lived, provider-bound, redirect-bound, and stored hashed.
- A provider identity cannot silently attach to an existing account by email. Linking a second provider requires an authenticated session and explicit confirmation.
- Existing Cloudflare Access invitations remain supported while OAuth is opt-in.

## Proposed plans

| plan | entitlement | starting limits                                 |
| ---- | ----------- | ----------------------------------------------- |
| free | kumiro.free | one workspace, one active agent                 |
| pro  | kumiro.pro  | higher agent, room, and artifact limits         |
| team | kumiro.team | shared workspace, audit export, priority queues |

Prices, currency, trial, tax, and cancellation policy stay in Dodo. Japan is listed as an accepted payment country. Kumiro's AI, video, and support features still require merchant-policy review.

## Dodo checkout and entitlement flow

1. An authenticated owner calls POST /billing/checkout with a plan code and idempotency key.
2. The Worker validates the plan against an allowlist and calls the official Dodo TypeScript SDK server-side: checkoutSessions.create with product_cart and the selected product ID. Return only the hosted checkout URL.
3. The browser visits hosted checkout. The return URL is informational and never grants access.
4. Dodo calls POST /billing/webhook. Preserve the raw body and verify with client.webhooks.unwrap(payload, { headers, key }) using webhook-id, webhook-signature, and webhook-timestamp. Reject invalid or stale signatures with 401.
5. Insert the provider event ID before applying it. A unique constraint makes retries harmless. Apply the normalized subscription and entitlement update atomically.
6. Handle subscription active, updated, renewed, plan changed, on hold, past due, cancelled, expired, and payment-failure events. Grant only an active/paid state; downgrade or revoke after the configured grace period.
7. A scheduled reconciliation may retrieve subscriptions from Dodo and repair missed events. It must never grant access from a client callback.

Required Worker secrets: DODO_PAYMENTS_API_KEY and DODO_PAYMENTS_WEBHOOK_KEY. Use test-mode credentials first. Never log keys, signatures, payloads, or customer data.

## Google and GitHub OAuth

Production callbacks:

- https://api.kumiro.dev/oauth/google/callback
- https://api.kumiro.dev/oauth/github/callback

Local callbacks:

- http://127.0.0.1:8787/oauth/google/callback
- http://127.0.0.1:8787/oauth/github/callback

Register exact callback URLs, never wildcards. If api.kumiro.dev is not published, keep OAuth disabled instead of using an unverified host.

### Start

GET /oauth/:provider/start validates the provider, creates random state, stores only a digest with a five-minute expiry, and redirects to the provider. Retain the original PKCE verifier, not just its digest, in either a same-browser transaction cookie (`HttpOnly`, `Secure`, `SameSite=Lax`, short-lived and path-scoped) or an encrypted server-side transaction record keyed by the state digest. Bind that retained verifier to the state, provider, redirect URI, and fixed post-login path. The digest alone cannot reconstruct the verifier. Include state, redirect_uri, client_id, response_type=code, and minimal scopes: openid email profile for Google; read:user user:email for GitHub. Use PKCE S256 for both.

### Callback

GET /oauth/:provider/callback rejects missing, expired, reused, mismatched, or wrong-provider state. Atomically retrieve the original verifier from the bound transaction and delete/consume that transaction on first callback use, before exchanging the code; never try to use the digest as the verifier. Exchange the code server-side, fetch the profile, and use provider plus provider subject as the stable identity key. Create a human user only when no identity exists. Never trust submitted email or display name. Issue the existing short-lived human session and redirect to a fixed allowlist.

GitHub may return no public email. Fetch the authenticated email endpoint and require a verified address before account creation. Do not request repository write scopes for sign-in; repository integration remains a separate GitHub App.

Required Worker secrets: GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, GITHUB_OAUTH_CLIENT_ID, GITHUB_OAUTH_CLIENT_SECRET, and OAUTH_STATE_HMAC_KEY or an equivalent encryption key.

## Database contract

Migration 0025_billing_oauth.sql adds:

- oauth_login_states: state digest, provider, redirect URI, PKCE verifier digest, expiry, consumed timestamp, unique digest.
- oauth_identities: provider, provider subject, user ID, normalized email, profile name, timestamps, unique provider plus subject.
- billing_plans: plan code, Dodo product ID, entitlement code, active flag, limits JSON.
- billing_customers: one Dodo customer ID per human user.
- billing_subscriptions: Dodo subscription ID, user/org, plan, provider status, period end, entitlement status.
- billing_webhook_events: unique provider event ID, type, payload digest, receipt time, processing status, error code.

Do not seed live product IDs or activate plans in this migration. An operator seeds test products, then production products in a separate gate.

## Security and failure rules

- Never accept OAuth access tokens as Kumiro sessions.
- Never auto-link by email and never allow arbitrary return_to URLs.
- Enforce state single-use, PKCE, expiry, origin checks, and rate limits.
- Verify webhook signatures against raw bytes before JSON parsing.
- Record event IDs before side effects and make entitlement writes idempotent.
- Treat Dodo return pages as untrusted.
- On provider outage, fail closed for new sign-ins and retain existing sessions.
- On webhook outage, retain last-known entitlement and surface reconciliation-needed; do not silently upgrade or downgrade.
- Keep OAuth identities separate from Cloudflare Access mappings until an owner explicitly links them.

## Acceptance tests

1. State replay, expiry, provider mismatch, redirect mismatch, PKCE mismatch, and open redirects are rejected.
2. Google and GitHub callbacks each create one identity and issue the existing human session; replay is idempotent.
3. A GitHub account without a verified email is rejected without creating a user.
4. Same-email provider accounts are not auto-linked.
5. A valid Dodo webhook grants once; replay has no duplicate grant.
6. Invalid signature, stale timestamp, wrong event ID, and malformed payload cause no database side effects.
7. Cancelled, expired, failed, on-hold, and plan-changed events transition entitlements correctly.
8. Checkout rejects unknown plans, non-owners, conflicting idempotency keys, and missing secrets.
9. Browser return without a webhook never unlocks a plan.
10. Existing Access and local-fixture tests remain green with OAuth disabled.

## Operator setup links

- Google Cloud OAuth client setup: https://console.cloud.google.com/apis/credentials
- GitHub OAuth Apps: https://github.com/settings/developers
- Dodo dashboard/API keys/products: https://app.dodopayments.com/developer

Do not paste client secrets, API keys, or webhook keys into chat. After provider apps and test-mode products exist, add Worker secrets and run the test-mode E2E matrix before enabling production.

## Official references

- Google web-server OAuth: https://developers.google.com/identity/protocols/oauth2/web-server
- GitHub OAuth web flow: https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps
- GitHub OAuth app setup: https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app
- Dodo TypeScript SDK: https://github.com/dodopayments/dodopayments-typescript
- Dodo merchant acceptance: https://docs.dodopayments.com/miscellaneous/merchant-acceptance
