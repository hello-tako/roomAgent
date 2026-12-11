# Kumiro release runbook (dark rehearsal first)

This runbook is for the first Kumiro release only. It is intentionally
read-only until the separate Cloudflare resource, secret, Access, upload, and
publication approvals are complete. It does not change the existing production
or staging environments.

## 1. Freeze the exact candidate

1. Record the commit SHA and the local migration manifest
   `migrations/meta/_journal.json`.
2. Build and test from that SHA. Keep generated output and credentials out of
   the repository.
3. Use `apps/api/wrangler.dark.jsonc` for the first dark rehearsal. It has
   explicit `triggers.crons: []` and empty queue producer/consumer lists.
   Removing DNS alone is not an inert boundary: the Worker export still contains
   a scheduled handler and queue consumer code.

## 2. Inspect a new D1 database without mutating it

Do **not** run:

```sh
wrangler d1 migrations list DB --remote
```

On an empty database that command can create Wrangler's migration ledger.
Instead, perform these reads in order:

1. Read the database metadata through the Cloudflare API
   (`GET /accounts/{account_id}/d1/database/{database_id}`) and verify the
   returned database ID, name, state, and size.
2. Read the SQLite catalog only:

   ```sh
   wrangler d1 execute DB --remote --json --command \
     "SELECT type, name, tbl_name, sql FROM sqlite_master \
      WHERE type IN ('table','index','trigger','view') \
      ORDER BY type, name"
   ```

3. Confirm that the catalog is empty apart from system entries before any
   application migration. If a `d1_migrations` table is present, query it
   directly as a read-only catalog check:

   ```sh
   wrangler d1 execute DB --remote --json --command \
     "SELECT name, applied_at FROM d1_migrations ORDER BY id"
   ```

   Never create that table merely to inspect it. If it is absent, record
   `ledger: absent`.

4. Compare the observed schema and optional ledger rows with the frozen local
   manifest. A mismatch is a stop condition, not a reason to repair remotely.

## 3. Dark rehearsal gates

- Run the exact offline, Worker, browser, and protocol tests from the candidate
  commit.
- Verify no cron invocation, queue delivery, outbound URL, credential read, or
  external send occurred.
- Exercise health and denied-access paths only. Do not run application
  migrations, seed data, webhook registration, Access setup, DNS changes, or
  publication from the dark config.
- Save the request IDs and test report with the candidate SHA.

## 4. Publication is a separate gate

Only after dark evidence is complete may an operator prepare a publication
configuration. That configuration must explicitly name the approved D1, R2,
queue, Durable Object, Access, secret, and domain resources. Recheck every
resource by exact name and ID immediately before publication. Run the same
metadata/catalog reads above first; do not substitute Wrangler's migration-list
command.

A green CI run, a local dry-run, an empty resource, or a removed DNS record is
not a production deployment. The current old production and staging targets
remain unchanged until an explicit publication gate is passed.
