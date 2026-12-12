# GitHub App setup for roomAgent

This guide prepares the GitHub App integration for **staging only**. The repository does not contain an App ID, private key, webhook secret, or installation token. Do not paste secrets into source files, issues, pull requests, logs, or test fixtures.

## 1. Create the GitHub App

Create a GitHub App owned by the appropriate account or organization. Use the following repository permissions:

| Permission    | Access                         |
| ------------- | ------------------------------ |
| Contents      | Read and write                 |
| Pull requests | Read and write                 |
| Checks        | Read-only                      |
| Metadata      | Read-only (required by GitHub) |

Subscribe to these webhook events:

- `pull_request`
- `pull_request_review`
- `check_suite`
- `check_run`
- `installation`

Set the App webhook URL to:

```text
https://api-staging.tungjp.store/github/webhook
```

Generate a strong webhook secret in the GitHub App settings. Generate/download the App's private key and note the numeric App ID. Keep all three values in a password manager or the staging secret manager; never commit them.

## 2. Allow only the webhook path through Cloudflare Access

The GitHub delivery cannot complete an interactive Cloudflare Access login. Add a **path-specific Bypass** for `/github/webhook` on the staging hostname in the Cloudflare Access configuration. Do not bypass the entire `api-staging.tungjp.store` host or any other API path. The webhook handler must validate GitHub's HMAC signature itself.

After configuring the bypass, verify that a request to `/github/webhook` reaches the Worker while the rest of the staging API remains protected by its existing Access policy.

## 3. Add staging Worker secrets

In the Cloudflare dashboard, open the staging Worker `ai-company-os-api-staging`, then **Settings → Variables and Secrets**. Add these three values as **encrypted secrets**, not plaintext variables:

- `GITHUB_APP_ID` — numeric GitHub App ID
- `GITHUB_APP_PRIVATE_KEY` — the complete PEM private key generated for the App
- `GITHUB_WEBHOOK_SECRET` — the webhook secret configured in GitHub App settings

Set them only on staging. Do not add these names or values to the production Worker, `wrangler` configuration, `.dev.vars`, committed fixtures, or CI secrets unless that environment is explicitly being configured later.

## 4. Install the App on a test repository

Install the App only on a dedicated test repository first. Grant access to the repository used for V2.1 verification. The server will use installation tokens internally; those tokens must never be returned to agents or shown in Console responses.

Once the owner has created the App, added the three staging secrets, installed it on the test repository, and approved a staging deployment, run the staging verification. Until those steps and explicit deployment approval are complete, end-to-end staging verification remains pending.

## 5. Webhook processing

The Worker verifies `X-Hub-Signature-256` against the exact request body with HMAC-SHA256 before parsing or processing it. Invalid or missing signatures return `401`. `X-GitHub-Delivery` is recorded in D1 for replay protection; a repeated delivery ID is acknowledged with `200` and skipped. Delivery records older than seven days are pruned. Unknown event types are acknowledged with `202`. If processing a recognized event fails, the delivery record is removed and the handler returns `502` so GitHub can retry.

- `pull_request` opened/reopened/synchronize events read the current PR from GitHub to avoid stale, out-of-order webhook deliveries reverting its head SHA. A changed head resets CI to `pending` and lease status to `unchecked`; the lease is rechecked by the GitHub artifact gate.
- Completed `check_suite` and `check_run` events refresh the check runs for the tracked head SHA. The projection remains `pending` while checks are running, is `success` only when the observed checks all succeed, and is `failure` for any completed non-success check. Zero checks or incomplete pagination stays `unknown`.
- `pull_request_review` submitted events update review state; a merged `pull_request` close publishes `artifact.merged`; an `installation` deleted event marks the installation revoked and changes its tracked CI state to `unknown`.

State changes are published to the room timeline as `artifact.ci_updated`, `artifact.review_updated`, or `artifact.merged`. The handler does not expose installation tokens to agents or Console.

## Kumiro candidate (owner action only)

Use a separate GitHub App/installation for the proposed Kumiro environment. Webhook: `https://api.kumiro.dev/github/webhook` (JSON, signed using the new Worker secret). Use `https://console.kumiro.dev/settings` as the setup URL; use that console origin for a callback only if the owner configures the corresponding authorization flow. The current console links an authorized installation ID and repository directly; it does not exchange OAuth codes. Do not reuse production/staging keys, installation tokens, or webhook secrets. This change does not create an App or test a live webhook.
