# Kumiro billing, plans and OAuth (V5)

Owner-approved model: Free, Pro ($8/mo, $80/yr), Team ($20/seat/mo, $200/seat/yr, min 2 seats),
USD tax-exclusive, 14-day trial, 100% refund within 14 days of the first payment (handled in
Dodo; the API has no refund endpoint). Contact: support (at) kumiro.dev.

## Flags and variables

Flags are on only for the exact string `"1"`. Every committed config keeps them `"0"`.

| Name                                                                     | Kind             | Meaning                                                                                                                        |
| ------------------------------------------------------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `OAUTH_ENABLED`                                                          | var              | Google/GitHub sign-in routes. Off: every `/oauth/*` route answers 404.                                                         |
| `BILLING_ENABLED`                                                        | var              | Checkout, webhook, portal, seats, and plan-limit enforcement. Off: limits are not enforced.                                    |
| `BILLING_OVERAGE_ENABLED`                                                | var              | Pro/Team may exceed the monthly tool-call quota (usage keeps counting). Free always blocks.                                    |
| `PRICING_PUBLIC`                                                         | var              | `GET /billing/plans` includes prices from `billing_plans`.                                                                     |
| `DODO_API_BASE`                                                          | var, optional    | `https://test.dodopayments.com` or `https://live.dodopayments.com` only. Default: live on `ENV=prod-kumiro`, test elsewhere.   |
| `DODO_PRODUCT_PRO_MONTHLY` … `_TEAM_YEARLY`                              | var              | Dodo product id per plan code (test ids on staging, live ids on prod). Never committed.                                        |
| `OAUTH_REDIRECT_BASE`                                                    | var              | `https://api.kumiro.dev` or `https://api-staging.kumiro.dev` (or local `http://127.0.0.1:8787`). Anything else disables OAuth. |
| `WEB_ORIGIN`                                                             | var              | Console origin. OAuth `return_to` and checkout return URLs must be on it.                                                      |
| `DODO_PAYMENTS_API_KEY`, `DODO_PAYMENTS_WEBHOOK_KEY` (`whsec_…`)         | secret           | Tagged keys must match the API host mode (`dodo_test_` ↔ test, `dodo_live_` ↔ live).                                           |
| `OAUTH_STATE_HMAC_KEY`, `GOOGLE_OAUTH_CLIENT_*`, `GITHUB_OAUTH_CLIENT_*` | secret           | Provider credentials.                                                                                                          |
| `ACCESS_AUD`                                                             | secret, optional | Console Access app. Prod has none: with it unset, `/orgs/*` and `/mcp` rely on bearer sessions once `OAUTH_ENABLED="1"`.       |
| `ADMIN_ACCESS_AUD`                                                       | secret           | Required for `/admin/*`; must differ from `ACCESS_AUD` when both exist.                                                        |

Wrangler replaces plain vars on every deploy. Set the product ids and flags either in the
deploy command (`--var NAME:value`) or in the dashboard with `keep_vars`, from one place only.

## Plan limits (`apps/api/src/billing-plans.ts`, seeded by migration 0028)

| Plan | Workspaces | Rooms | Concurrent agents | Repos | History  | Tool calls              | Features                     |
| ---- | ---------- | ----- | ----------------- | ----- | -------- | ----------------------- | ---------------------------- |
| Free | 1          | 2     | 3                 | 1     | 7 days   | 1,000 / UTC day         | —                            |
| Pro  | 1          | 10    | 10                | 5     | 90 days  | 30,000 / UTC month      | approve & merge, room memory |
| Team | 1          | ∞     | 25 × seats        | ∞     | 365 days | 100,000 × seats / month | + roles, audit log           |

Enforced while `BILLING_ENABLED="1"`: room creation, agent join (distinct employees with a live
runtime session), repo linking, approve-merge and room memory (HTTP + MCP), and MCP tool calls
(JSON-RPC error `-32029 quota_exceeded` with `plan`, `limit`, `used`, `reset_at`). Limit errors are
HTTP 402 with `PLAN_LIMIT_REACHED` or `FEATURE_NOT_IN_PLAN`. Downgrades keep all data.
`history_days` is published for the console; reads are not filtered yet.

## Subscription lifecycle (webhook)

- Signature: Standard Webhooks, key = base64 decode of `whsec_…`, 5-minute timestamp window.
- Processed events: `subscription.{active,renewed,updated,plan_changed,on_hold,failed,cancelled,expired}`.
  `payment.*`, `refund.*`, `dispute.*`, `license_key.*` are acknowledged; anything else is ignored.
- The product id must map to a configured plan and agree with `metadata.plan_code`
  (a provider-side `plan_changed` may move between known plans). `metadata.org_id` must be owned by
  `metadata.user_id`. Rejections answer 422 and are logged.
- Status: `active`/`trialing` → paid; `on_hold`/`failed` → 7-day grace, then Free; `cancelled`/`expired` → Free.
- Seats come only from the payload `quantity`. Older events (by payload `timestamp`) never overwrite newer state.
- An event is marked processed only together with its state change; a failure answers 500 so Dodo retries.

## HTTP contract for the console

Billing (human session `Authorization: Bearer hum_…`):

- `GET /billing/plans` (public; landing origin allowed) → plans, limits, availability, prices if public.
- `GET /orgs/{org}/billing` → `plan`, `usage`, `can_manage`.
- `POST /billing/checkout` + `Idempotency-Key` `{org_id, plan_code, seats?}` → `{checkout_url}` (owner only; Team seats 2–100).
- `POST /orgs/{org}/billing/portal` → `{url}` (Dodo customer portal: cancel, payment method, invoices).
- `POST /orgs/{org}/billing/seats {seats}` → 202; increase is prorated now, decrease applies next period.

OAuth (see the header of `apps/api/src/oauth-route.ts`): `start?return_to=` → provider →
`callback` → console `?oauth=ready|link_required|error` with a single-use HttpOnly cookie, then
`GET workspaces`, `POST session`, `POST workspace` (first workspace), or `POST link` (existing
Access user, with their current session). OAuth sessions last 8 hours.

## Production rollout checklist

1. Merge after `check` is green on the head SHA (Hark).
2. Apply migrations `0028_billing_plans.sql` and `0029_oauth_pending_logins.sql` to `kumiro-prod-db`
   (`wrangler d1 migrations apply kumiro-prod-db --remote --config apps/api/wrangler.kumiro.jsonc`).
3. On `kumiro-api` set vars: `DODO_PRODUCT_PRO_MONTHLY`, `DODO_PRODUCT_PRO_YEARLY`,
   `DODO_PRODUCT_TEAM_MONTHLY`, `DODO_PRODUCT_TEAM_YEARLY` (live ids), `DODO_API_BASE` optional
   (defaults to live on prod). Confirm secrets exist: Dodo live API + webhook keys, OAuth client
   ids/secrets, `OAUTH_STATE_HMAC_KEY`, `ADMIN_ACCESS_AUD`, `ACCESS_TEAM_DOMAIN`.
4. Deploy `kumiro-api`, then flip `OAUTH_ENABLED="1"`, `BILLING_ENABLED="1"`; keep
   `BILLING_OVERAGE_ENABLED="0"`; `PRICING_PUBLIC="1"` only when the owner approves public prices.
5. Smoke: `/healthz`, `/oauth/github/start` 302 to github.com with the prod callback,
   `/billing/plans` lists 5 plans with `available: true`, unsigned webhook → 401.
6. Rollback: set both flags to `"0"` (routes go dark, data stays). Migrations are additive.
