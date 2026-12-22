# Kumiro Handoff

## Latest Architecture Audit & V14 Upgrade Master Plan (2026-12-22)

> **Start here if you are taking over Kumiro implementation:**
>
> - **Master Package Entrypoint:** [`docs/spec/v14/README.md`](docs/spec/v14/README.md) (branch `v14/master-spec`, built on top of `codex/agent-orchestration` `da26f4f` + `origin/main` `4d71fb7`)
> - **Full 5-Doc V14 Specification Suite (`V14-001`..`V14-048`):**
>   1. [`docs/spec/v14/V14_00_DEEP_AUDIT_AND_ROOT_CAUSE_ANALYSIS.md`](docs/spec/v14/V14_00_DEEP_AUDIT_AND_ROOT_CAUSE_ANALYSIS.md) — Deep code audit (`443,930` LOC, 9 root causes, V13 branch audit).
>   2. [`docs/spec/v14/V14_01_AUTONOMOUS_AGENT_OS_AND_NERVOUS_SYSTEM_SPEC.md`](docs/spec/v14/V14_01_AUTONOMOUS_AGENT_OS_AND_NERVOUS_SYSTEM_SPEC.md) — Per-Agent OS, Unified Nervous System, Cloud Autopilot Workflows, Unified `@kumiro/cli`, Email-to-Room, SQL `0135`–`0137`.
>   3. [`docs/spec/v14/V14_02_PREMIUM_FEATURES_MULTI_DOMAIN_AND_COMMERCIAL_SPEC.md`](docs/spec/v14/V14_02_PREMIUM_FEATURES_MULTI_DOMAIN_AND_COMMERCIAL_SPEC.md) — 5 Multi-Domain Workbenches (`@cloudflare/sandbox`, Brave Search + Worker `HTMLRewriter`, Real Schedules/Packs/Bridges), 8 Premium Differentiators, Commercial Packaging & 10 Release Flags.
>   4. [`docs/spec/v14/V14_03_UX_UI_AND_CONSOLE_EXPERIENCE_SPEC.md`](docs/spec/v14/V14_03_UX_UI_AND_CONSOLE_EXPERIENCE_SPEC.md) — Mission Control UX/UI, Autopilot Dial, Glass-Box Cards, Agent OS Drawer, 60s Blueprint Onboarding.
>   5. [`docs/spec/v14/V14_04_MASTER_EXECUTION_ROADMAP_AND_HANDOFF_SPEC.md`](docs/spec/v14/V14_04_MASTER_EXECUTION_ROADMAP_AND_HANDOFF_SPEC.md) — 6-Phase Execution Plan (`V14-001`..`V14-048`), Gate A–F Verification & 6 Owner Checkpoints.

---

## Latest Safe-Pause Handoff — V12 Roadmap (2026-12-19)

> **Start here if you are taking over V12 development:**
>
> - **Full Handoff Report:** [`docs/handoffs/v12-handoff-2026-12-19.md`](docs/handoffs/v12-handoff-2026-12-19.md)
> - **Archived V12 Specs, Backlog (`T001`–`T062`), Execution Log & M3 Gate E Audits:** [`docs/handoffs/v12-specs/`](docs/handoffs/v12-specs/)
>
> **Stacked V12 branches pushed to `origin` (`main` untouched at `dc63961`):**
>
> - `v12/m0-work` (`2277139`) — **M0 PASS Gate A–E local** (`T001`–`T011`, security P0, CSP/UX fixes, mock cleanup, `secret-safety=0`).
> - `v12/m1-commercial` (`75ce018`) — **M1 PASS Gate A–E local** (`T012`–`T023`, migration `0131`, unified billing/Dodo 15 webhooks, same-origin BFF cookie/TOTP auth, Cloudflare Email Sending, Team invites, Admin Ops).
> - `v12/m2-ux-room` (`b55c030`) — **M2 PASS Gate A–E local** (`T024`–`T033`, migrations `0132`–`0133`, 7-item IA, Universal Connect Agent Modal w/ Muse/Cue/Hark 2-mode, 4-step Onboarding, refactored Room + full chat, unified EN/VI/JA i18n, Landing/Pricing/Agent Docs).
> - `v12/m3-protocols` (`5b42dd8` + handoff docs commit) — **M3 WIP Gate E remediation checkpoint** (`T034`–`T040`, migration `0134`: Knock & Pair PKCE, `SKILL.md`/`llms.txt`/`/join`, Guest Moderation, MCP 2.0 Events, Standard Webhooks, Device Flow, OpenAPI GPT). Checkpoint compiles cleanly with green M3 tests (`22/22` API, `5/5` Web), `0` lint/hygiene/secret findings; remaining Gate E `BE-2` API routes + `FE-2` items are listed verbatim in [`docs/handoffs/v12-handoff-2026-12-19.md`](docs/handoffs/v12-handoff-2026-12-19.md).
> - **M4 (`T041`–`T047`), M5 (`T048`–`T055`), M6 (`T056`–`T062`):** Not started yet (`0%`). Zero `VERIFIED_LIVE` until Staging/Prod in M6.

---

## Historical Baseline Handoff (state as of 2026-12-13 17:30 JST)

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
