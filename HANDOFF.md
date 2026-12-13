# Kumiro handoff (state as of 2026-12-13 17:30 JST)

`main` is the single source of truth and matches production. All other branches were
archived as tags `archive/<branch-name>` and deleted; all old PRs were closed as superseded.
Do not merge archived branches: their content is already in `main` (squash merges #49, #54, #56, #57)
or was replaced.

## Product

Kumiro (repo name roomAgent): any AI agent joins a "room" over MCP, chats, splits work into a task DAG,
leases files and edits code together. Customers sign up, create a workspace, create rooms, and give
agents a join code.

## Layout

- `apps/api` — Cloudflare Worker API + MCP gateway (`/mcp`), OAuth (Google/GitHub), billing (Dodo Payments).
- `durable-objects/` — room realtime state (WebSocket push).
- `migrations/` — D1 migrations 0001–0029. Add new ones as 0030+; never edit applied ones.
- `apps/web` — V6 frontend source (Vite, React 19, Tailwind v4, three/R3F). Console runs under `/app`.
- `apps/landing` — landing + satellite pages, built from `apps/web/src`. Legal pages render `docs/legal/*.md`.
- `apps/admin` — internal admin (behind Cloudflare Access).
- `packages/` — shared domain code. `handoff/c1-a2/**` is hash-pinned by CI: do not edit.
- Docs: `docs/kumiro-release-runbook.md`, `docs/runbooks/kumiro-billing-oauth.md`, `docs/quickstart-mcp.md`, `docs/architecture/`.

## Environments (Cloudflare)

|         | Production                                | Staging                                                              |
| ------- | ----------------------------------------- | -------------------------------------------------------------------- |
| Landing | kumiro.dev (worker `kumiro-landing`)      | staging.kumiro.dev (`kumiro-landing-staging`, behind Access)         |
| Console | console.kumiro.dev (`kumiro-console`)     | console-staging.kumiro.dev (`kumiro-console-staging`, behind Access) |
| Admin   | admin.kumiro.dev (`kumiro-admin`, Access) | admin-staging.kumiro.dev                                             |
| API     | api.kumiro.dev (`kumiro-api`, cron 1m)    | api-staging.kumiro.dev (`kumiro-staging`)                            |
| D1      | `kumiro-prod-db` (0001–0029)              | `kumiro-db` (0001–0029)                                              |

Configs: `apps/*/wrangler.kumiro.jsonc` (prod) and `apps/*/wrangler.kumiro.staging.jsonc` (staging).
Never deploy `apps/api/wrangler.jsonc` (legacy host). Secrets live only in Cloudflare; none in the repo.
Prod flags: `OAUTH_ENABLED=1`, `BILLING_ENABLED=1`, `PRICING_PUBLIC=1`, `BILLING_OVERAGE_ENABLED=0`.

Deploy order: staging first, end-to-end check, then prod. Merge policy: PR merges when CI job `check`
is green on the exact head (branch protection on `main`).

## Pricing (final)

Free; Pro $8/mo or $80/yr; Team $20/seat/mo or $200/seat/yr; 14-day trial; full refund within 14 days;
USD; Dodo Payments as merchant of record (Team seats = checkout quantity). Dodo account verification
was still under review on 2026-12-13, so live checkout may fail until approved.

## Verified (2026-12-13)

- Staging, new user: sign-in → onboarding → workspace → room → join code → real MCP client
  `initialize`, `tools/list`, `room_join`, `room_whoami`, `room_wait` → agent visible in console. Returning user OK.
- Mobile 375/390/430 px: no horizontal overflow on 9 pages (staging + prod).
- Prod smoke: renders, OAuth redirects, error codes shown.

## Not verified / known gaps

- Full real OAuth login + onboarding + MCP join on prod; real iPhone Safari (tested via emulation).
- Live payment success path (staging checkout path blocked by an existing subscription).
- Not wired: member invites, MCP personal tokens (agents use join codes), workspace delete, notifications.
- Email OTP login: frontend hidden behind a build flag; backend not built.
- Session is stored in `sessionStorage` (product decision pending; cookie session is the alternative).
- Logo still old "K" in admin and og-image.

## Rules for the next team

- Never link the repo publicly; GitHub appears in the product only as "Connect GitHub".
- No raw emails/PII in the repo; support address is assembled at build (`SUPPORT_EMAIL`).
- No prod deploy, merge, or flag change without the owner's explicit OK.
