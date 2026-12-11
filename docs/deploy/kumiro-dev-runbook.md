# Kumiro production: owner-gated launch and rollback

**Status: a procedure, not a deployment record. Nothing in this document is standing approval.**
Scope: only the new `prod-kumiro` environment in the **kumiro.dev** zone. Previous production
(`ai.tungjp.store`) and staging (`*-staging.tungjp.store`) must stay untouched. Never copy their IDs,
audiences, domains, database contents, secrets, worker, queue consumers or bootstrap tokens.

Hark prepares the release, records evidence and recommends go/no-go. The **owner** approves the
specific account/zone, resources, commit, cost, operator and time window at each remote step below.
The owner controls the registrar, identity provider, GitHub App, recovery access and first administrator;
Hark may apply a specific change only if the owner delegates it. A connected account is not approval.
Write down change IDs, version IDs, PASS/FAIL and UTC timestamps in the owner's private change record;
do not put keys, keys' fingerprints linked to personal identities, raw headers, join links, email
addresses, exports or signed assertions into the repository or tickets.

## 1. Local release gates (Hark)

1. Select the approved commit. Use Node 22.18+ (native TypeScript stripping) or 24 and pnpm 10.33.2,
   with frozen lockfile. Typecheck, lint, run unit/integration and route-security tests, and build all
   three browser surfaces. Run `python scripts/d1_preflight.py manifest` and
   `python scripts/d1_preflight.py plan` **locally**, and run the offline migration tests. Manifest
   hash, order and full application to a fresh local DB must pass. Never regenerate checksums just
   to make a mismatch pass.
2. The public origins are from `packages/domain/src/brand.ts`, entry `prod-kumiro`; pass them to
   each Vite build using its public build variables. Only the **public** Turnstile site key goes in
   the landing bundle. Inspect built canonicals, sitemap, links and API requests: no staging URLs,
   placeholder keys or secret config. No fixture or staging bootstrap routes enabled in prod.
3. From the repository root, with the pinned dependencies installed:

   ```sh
   node --test scripts/test-gen-inline-worker.mjs scripts/test-smoke-kumiro.mjs
   node scripts/smoke-kumiro.mjs --offline
   for APP in api landing web admin; do
     pnpm --dir apps/api exec wrangler deploy --dry-run --config "../$APP/wrangler.kumiro.jsonc" || exit 1
   done
   ```

   Use a reviewed Workers Static Assets build by default. For the inline alternative only, build
   a single JS module from the same **reviewed public** dist (not source or the repo root):

   ```sh
   OUT="$(mktemp -d)"
   node scripts/gen-inline-worker.mjs --dist apps/landing/dist --out "$OUT/landing.mjs" --surface landing --env prod-kumiro --fallback 404
   node scripts/gen-inline-worker.mjs --dist apps/web/dist --out "$OUT/console.mjs" --surface console --env prod-kumiro --fallback spa
   node scripts/gen-inline-worker.mjs --dist apps/admin/dist --out "$OUT/admin.mjs" --surface admin --env prod-kumiro --fallback spa
   ```

   It serves GET/HEAD, exact MIME and binary bytes, navigation fallback, missing-asset 404 and the
   landing `www` redirect. For a non-SPA build use `--fallback 404`. It ignores root Wrangler
   control files and refuses symlinks, maps, unsupported files and some credential patterns.
   These checks are **not** a secret audit. Review all emitted public bytes, including JSON and JS.
   For inline deployment, prepare a **separate reviewed config** with the generated module as
   `main`, no `assets` binding and **the same restricted** name/domain/settings. Run Wrangler
   dry-run again and verify compressed size vs the account limit. Do not silently switch mechanisms.

## 2. Identity, isolated resources and a D1 preflight (owner gates)

Release configs are **top-level** `apps/{api,landing,web,admin}/wrangler.kumiro.jsonc`. Use the
specific config, not an implicit default or an invented `--env production`. Use the signed-off,
operator-local copies containing the new binding IDs. If those copies have moved, adjust relative
config paths and preserve all project-relative paths. Below, run from repository root:

```sh
W() { pnpm --dir apps/api exec wrangler "$@"; }
API=wrangler.kumiro.jsonc   # relative to apps/api for W
```

1. **Read-only gate:** owner identifies exact Cloudflare account ID and zone ID from the dashboard;
   Hark independently cross-checks them against the approved change record, Registrar/zone name
   and `W whoami`. Check DNS/Workers existing assignments for apex/www/console/admin/api and
   verify the account used by DNS, Access, Workers and D1. Stop if the zone is pending, an ID is a
   placeholder, a hostname already belongs to someone else, `workers_dev`/`preview_urls` are
   enabled or a config refers to any stale resource. Preserve a before snapshot of only approved
   new-zone records and policies. An account may also host old prod: account matching alone is
   insufficient.
2. **Provisioning approval:** in the verified account create a **new** D1 `kumiro-db`, private R2
   `kumiro-artifacts`, queues `kumiro-domain-events`, `kumiro-agent-delivery`, `kumiro-dead-letter`
   and dedicated workflow from the approved config. After separate explicit approval of each create,
   example commands from repo root (do not run before identity verification):

   ```sh
   W d1 create kumiro-db --config "$API"
   W r2 bucket create kumiro-artifacts --config "$API"
   W queues create kumiro-domain-events --config "$API"
   W queues create kumiro-agent-delivery --config "$API"
   W queues create kumiro-dead-letter --config "$API"
   ```

   Verify their metadata and new D1 UUID in the dashboard. Bind `DB` and `ARTIFACTS` to these only. DO
   namespaces belong solely to new `kumiro-api`; never use cross-script legacy bindings. Verify
   producers/consumers/DLQs and object classes in the dry-run output. If a name already exists,
   stop: prove ownership/history or choose a genuinely new target in a revised change record.

3. **D1 read-only evidence:** independently compare the dashboard account, D1 UUID and name to
   owner-approved immutable values, the API config's **DB** binding, and Wrangler's results:

   ```sh
   W d1 info kumiro-db --config "$API"
   W d1 migrations list DB --remote --config "$API"
   W d1 execute DB --remote --config "$API" --command "SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name"
   W d1 execute DB --remote --config "$API" --command "PRAGMA foreign_key_check"
   ```

   Require UUID distinct from all previous D1 IDs (including both IDs pinned in
   `scripts/d1_preflight.py`). For a fresh DB require zero application tables/rows and no applied
   migrations. Ignore only documented internal CF/SQLite bookkeeping. If not fresh, require an
   explicit recovery/upgrade plan: compare its ledger (`SELECT id,name FROM d1_migrations ORDER BY id`
   when the table exists) to an exact prefix of the checked-in manifest; compare its schema to a
   local SQLite replay through that prefix and require an empty FK check. Do not relabel staging
   evidence as production. The staging-only `verify` command cannot authorize this DB.

   **Offline Kumiro-specific check:** put the separately approved target in private
   `target.json` (exact keys: `environment`, `worker`, `accountId`, `zoneId`, `databaseName`,
   `databaseId`), never in Git. In a mode-0700 evidence directory save independently captured
   dashboard/CLI facts in `identity.json` with `accountId,zoneId,zoneName,databaseId,databaseName,worker`.
   For `schema.json` use the SQLite schema query above; for `foreign_keys.json` use the FK
   query; for `ledger.json` use the ordered migration rows (or `{"absent":true}` only if the
   schema proves the table does not exist). Use Wrangler's `--json` result or an actual row array,
   never a hand-written “PASS.” On the offline release checkout, point `$CFG` at the exact reviewed
   API config with the freshly verified DB UUID. No auth token is used by this command:

   ```sh
   python scripts/kumiro_bootstrap.py preflight --config "$CFG" --target "$PRIVATE/target.json" --evidence-dir "$PRIVATE/evidence"
   ```

   Its `PASS` is offline evidence only: it checks dedicated bindings/zone/config, manifest checksums,
   actual ledger prefix, FK check and schema fingerprint. Verify the evidence provenance independently.
   No live lookup or mutation is performed and `applyAuthorized` is always false.

4. Record a recoverable D1 export/Time Travel bookmark in approved encrypted storage and verify the
   recovery procedure independently. If any target, checksum, backup, ledger or schema is uncertain,
   **stop**. Owner signs off the pending migration set and exact DB UUID/backup point. Only then:

   ```sh
   W d1 migrations apply DB --remote --config "$API"
   W d1 migrations list DB --remote --config "$API"
   W d1 execute DB --remote --config "$API" --command "PRAGMA foreign_key_check"
   ```

   Compare final schema/ledger with a local replay of the whole manifest, no pending migrations,
   no FK violations. Require zero initial rows in the platform administrator table before bootstrap.
   No staging data imports or seeded default admin.

## 3. Access, app identity and DNS (before exposing anything)

| Scope                                                            | Intended policy and independent verification                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `console.kumiro.dev`                                             | Self-hosted Access app. Explicit invited emails only via approved Google IdP or one-time email PIN; no broad domain or “Everyone” allow. Test invited and uninvited identities.                                                                                                                                                         |
| `admin.kumiro.dev`, `api.kumiro.dev/admin/*`                     | Independent owner-only policy, correct admin AUD, verified Access JWT and app-level `platform.admin`. Being invited to Console, an org role, or holding an ordinary bearer is insufficient. Deny if admin config is missing.                                                                                                            |
| `api.kumiro.dev` private paths                                   | Deny by default; protect `/mcp`, `/orgs/*` and all other private routes. Use explicit Service Auth for authorized clients; anonymous machine MCP must return 401/403, not login HTML. Keep API audience validation at origin.                                                                                                           |
| Exactly `/github/webhook`, `/public/waitlist`, `/healthz` on API | More-specific public Access exceptions for these literal paths only: webhook must validate HMAC and delivery replay, waitlist must validate Turnstile, input, allowed origin and throttling, health must disclose no identities/bindings. Never bypass a prefix or host. Check methods, trailing paths and near-matches stay protected. |
| `kumiro.dev`, `www.kumiro.dev`                                   | Landing public only. Permanent 301 from **www** to apex preserving path/query, no open redirect.                                                                                                                                                                                                                                        |

- Owner creates Access policies **before** enabling new routes. Record correct team issuer and
  per-application audience tags. Confirm cookie flags Secure / HttpOnly (for session cookies) /
  SameSite=Lax and host-only scope; no parent-domain cookie spanning consoles. Verify private CORS
  permits exactly console/admin as intended, not the apex or wildcard; landing origin only for
  public waitlist. Check security headers on success/error and the actual waitlist with CSP.
- Owner creates a separate Turnstile widget restricted to the approved landing hostname and a
  dedicated prod GitHub App, initially on a disposable test repo only. Webhook:
  `https://api.kumiro.dev/github/webhook`. Confirm the implemented callback or setup route in the
  reviewed release before entering its exact URL in GitHub. An OAuth callback is not a webhook or
  a generic redirect; if no handler exists, leave it unset and block that flow. See the prod section
  of the GitHub App setup guide for permissions, events and rotation. Do not redirect staging's App.
- Place secrets only on the new verified Worker. Use the exact binding names in code; for example
  `W secret put GITHUB_WEBHOOK_SECRET --config "$API"` uses an interactive prompt. Set
  `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` and the server-side Turnstile secret via the same
  approved mechanism. **Secret put can create/update a Worker deployment**: keep all routes dark,
  pre-approve the affected Worker, refuse implicit creation on an unexpected name. Do not echo or
  pass secret values on command lines or through chat. Enable only the production auth mode.
- Owner verifies active zone/delegation, five intended hostnames and certificate coverage in
  Cloudflare. Do not replace unrelated A/AAAA/CNAME/MX/TXT records; if an existing record collides,
  stop. For a send-nothing domain only, separately approve apex TXT `v=spf1 -all` and `_dmarc`
  TXT `v=DMARC1; p=reject` after auditing existing senders. If real mail is planned, establish
  provider SPF, DKIM and DMARC alignment and review reports first. Do not publish duplicate SPF
  policies or introduce a mailbox/report recipient without consent.

## 4. Deploy dark, bind domains, bootstrap once (separate owner approvals)

1. For the first deploy use operator-reviewed **dark** copies of all four Kumiro configs with no
   routes/custom domains, `workers_dev: false`, `preview_urls: false`. Keep relative asset and
   source paths working. Queue consumers/cron/workflows may start on deploy even without DNS:
   verify all resources are dedicated, empty and approved. Re-run four dry builds with these exact
   copies. Never use legacy/config defaults. Record prior and candidate version IDs separately.
2. Once authorized, deploy separately in the order **API → landing → console → admin**. Command
   pattern: `W deploy --config "$REVIEWED_DARK_CONFIG"` where the operator has explicitly set
   and checked the path under this release. Require respectively `kumiro-api`, `kumiro-landing`,
   `kumiro-console`, `kumiro-admin` in `W deployments list --config "$REVIEWED_DARK_CONFIG"`.
   Verify each success before the next; no “deploy all” or unreviewed automated pushes.
3. With edge protections installed, bind only these five specific custom domains to the approved
   Workers in the verified zone. Wait for TLS ACTIVE for each name; require HTTPS redirect and a
   modern SSL configuration; no DNS-only bypass, workers.dev alias or preview URLs. Apex+www →
   landing; console → console; admin → admin; api → API. Never enable HSTS preload for a shared
   domain without owner accepting long-lived subdomain TLS obligations. Confirm before exposure.
4. **First organization AND platform admin, one-time only.** Configure the exact API path
   `/admin/bootstrap/first-owner` under the **dedicated owner-only admin Access audience**;
   never bypass it. `ADMIN_ACCESS_AUD` must differ from ordinary API/console `ACCESS_AUD`.
   The default deployment has this route disabled. Sign in through the intended protected
   identity flow and verify the human's exact issuer, stable subject and normalized email out
   of band. No “first visitor wins”, email-header identity, staging flag or shared standing grant.
5. Against the verified, freshly migrated D1, re-capture all evidence and save the counts from
   this read as the **single unwrapped row object** in `evidence/firstState.json`. Expect four zeros:

   ```sql
   SELECT (SELECT count(*) FROM human_users) AS human_users,
          (SELECT count(*) FROM human_identities) AS human_identities,
          (SELECT count(*) FROM organizations) AS organizations,
          (SELECT count(*) FROM platform_admins) AS platform_admins;
   ```

   Prepare private `first-owner.json`: copy all six approved target fields; add `repositorySha`
   (exact 40-character commit actually being released), `schemaDigest` (preflight report),
   `issuer` (HTTPS Access issuer), `adminAudience`, `subject`, lowercase `email`, `orgName` and
   `ownerDisplayName` (1–80 printable ASCII characters), `approvalRef` (opaque ticket ID),
   `expiresAt` (Unix seconds, **string**, up to 30 min ahead). All 16 values are strings.
   Do not include a key, password, token or Access assertion. Owner reviews the target, subject,
   scope, expiry and commit. Then run locally with private output and no tracing:

   ```sh
   umask 077
   python scripts/kumiro_bootstrap.py plan --config "$CFG" --target "$PRIVATE/target.json" --evidence-dir "$PRIVATE/evidence" --plan "$PRIVATE/first-owner.json" > "$PRIVATE/review.json"
   ```

   Require exit 0, `result=PASS`, no pending migrations. The output is a plan, not authorization.
   After explicit sign-off, the **owner** reviews and extracts the single
   `receiptSqlForOwnerReview` statement and runs it only after verifying the selected D1 UUID
   again (e.g. in its dashboard console). It writes only a digest-bound approval receipt to
   `platform_audit`, no user, identity or admin; never run it against any other DB. The
   bootstrap API cannot create its own receipt. A D1 clone containing this receipt must never be
   attached to the Worker; do not restore/clone a live approval window.

6. On **kumiro-api only**, temporarily configure `KUMIRO_FIRST_OWNER=enabled`,
   `KUMIRO_RELEASE_SHA=<verified commit>` and the **separately pinned** `KUMIRO_BOOTSTRAP_DIGEST`
   (set via interactive `W secret put KUMIRO_BOOTSTRAP_DIGEST --config "$API"`). Review the new
   deployment/version and bindings before proceeding. The verified owner uses their short-lived
   admin Access session; no service token, dev fixture or generic admin session can substitute.
   Send exactly one request to the API origin from the brand settings, no browser Origin,
   redirect, tracing, echoed credentials or retries. Example shape, using an owner-controlled
   mode-0600 curl config containing only the temporary authentication header or cookie:

   ```sh
   curl --disable --config "$PRIVATE/access-auth.conf" --proto '=https' --max-redirs 0 \
     --silent --show-error --fail-with-body -H 'Content-Type: application/json' \
     --data-binary @"$PRIVATE/first-owner.json" "$API_URL/admin/bootstrap/first-owner"
   ```

   Expect HTTP 201 and `FIRST_OWNER_CREATED`: one org, initial system roles/permissions, human
   and subject-pinned identity, exactly one allowlisted platform admin and a permanent audit
   marker are created atomically. A 409 is **not** success: inspect the owner-approved read-only
   evidence; do not clear existing rows or the marker. Verify counts, intended identity and
   owner/admin access privately. On success **or failure**, retire immediately: remove the two
   temporary variables and redeploy the reviewed disabled release, then
   `W secret delete KUMIRO_BOOTSTRAP_DIGEST --config "$API"`. Verify the route now returns
   404 to the authorized owner, and check the var/secret names are absent from the active
   Worker. Revoke temporary owner access material, dispose of the local credential file per
   policy and retain private approval evidence. Never delete the receipt/completion audit marks.
   An expired or failed plan requires fresh evidence and a new owner approval.

## 5. Smoke and promote

Only after explicit live-test approval, a human operator can set
`KUMIRO_ACCESS_TEAM_DOMAIN` to the exact approved **hostname**, no scheme, then run
`node scripts/smoke-kumiro.mjs --live`. This fixed-target read-only check requires apex 200 with
canonical and full HSTS, www 301 with path/query retained, both UIs 302 to that exact Access team,
API health JSON 200 and unauthenticated MCP 401/403. No redirects are followed. Failure of any
assertion stops promotion; use a signed-in browser separately to check console, owner-only admin,
CORS/cookies, negative access, rate limits and the approved UI flows.

**Mutating, separate approval:** prepare a disposable isolated org, room, employee, short-lived
Access service token and single-use join code scoped only to that fixture. Link a non-production
fixture repository with a real, untracked, same-repository PR changing only a single exact
`smoke/kumiro/<file>`. No existing customer PR and no merge permissions or approval for the smoke
employee. Pass secrets out of band through environment variables with tracing/logging disabled:
`CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`, `JOIN_CODE`; fixture selectors:
`KUMIRO_SMOKE_ROOM_ID`, `KUMIRO_SMOKE_PR_URL`, `KUMIRO_SMOKE_CHANGED_PATH`. Do not use account
tokens. Then `node scripts/smoke-kumiro.mjs --live --authenticated` verifies room join/say/wait,
create task, obtain exact-path lease, submit the real PR artifact (plus transitions). This consumes
the code, records a room event, task, lease and artifact; it does **not** approve or merge the PR.
A missing installation, mismatching diff or 5/6 is a failure, not success. Revoke the short-lived
service token, agent session and code, release/expire the fixture lease, and follow approved fixture
cleanup. Do not remove release or audit evidence. The legacy local smoke's placeholder PR is not
production verification.

## 6. Rollback and stop conditions

If auth is bypassed, domain/cert/secret is wrong, database identity drifts, migrations fail or core
health regresses: owner stops promotion. Contain first: revoke the new host mapping or enforce
deny-all on the affected Kumiro Access apps, disable affected **new** consumers/triggers if needed,
retain health evidence. Do not remove Access while a private host still routes. Revert in reverse
order (admin, console, landing, API), one verified new Worker at a time. With an approved previously
working version and compatible schema use
`W rollback "$PREVIOUS_KUMIRO_VERSION" --config "$EXACT_KUMIRO_CONFIG"` and verify deployment
history. For a first launch with no prior good version keep the route disabled; do not point it at
legacy infrastructure. DNS/domain rollback restores only the pre-change **Kumiro** snapshot; wait
for propagation and retest anonymously. A code rollback does not roll back D1, R2, queue messages,
DO state, secrets or HSTS caches. Do not drop resources or reverse SQL automatically. Isolate
writes and arrange a separately authorized compatible forward fix or restore to a **new** D1 with
verified recovery point and data-loss estimate. Rotate exposed credentials. Owner signs off
post-rollback checks and the incident/change record.

### Binding checklist before any traffic

The proposed API starts dark: hostnames alone grant no access. Set `ACCESS_TEAM_DOMAIN` to the verified team issuer, `ACCESS_AUD` to the ordinary API Access audience, and `ADMIN_ACCESS_AUD` to the different, admin-only Access audience. Service-token headers go to Access, not into the bridge child process. Both Access JWT verification and an independent allowlisted admin are required for administration. Set the independent `WAITLIST_RATE_SALT` (used for anonymized burst limits on the waitlist/webhook) and `TURNSTILE_SECRET_KEY` interactively on **kumiro-api**. The site key is public and supplied only to the landing build as `VITE_TURNSTILE_SITE_KEY`. No public form succeeds when verification is missing. Do not enable `PLATFORM_BREAK_GLASS` in steady state. A bounded incident session additionally requires an active admin, a matching audit reason/incident, and a fresh, single-use, room-specific receipt. Never share room excerpts or secrets in release reports.
