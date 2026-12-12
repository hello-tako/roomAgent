# Kumiro observability, security, and disaster recovery

Status: operator runbook and evidence contract. This document does not claim that a production alert, backup, or restore drill has run.

## Signal contract

The API emits one `http.request` JSON record when `OBSERVABILITY_LOGS=enabled`. The record contains `request_id`, a validated `correlation_id`, a truncated SHA-256 `tenant_hash`, method, path without query string, status, and duration. It never records headers, bodies, query parameters, OAuth codes, payment payloads, artifact bytes, or secrets. Staging enables this variable in `apps/api/wrangler.kumiro.staging.jsonc`. Production must enable it only after the reviewed config is approved.

Cloudflare Workers Observability remains the source for request volume, p95 duration, 5xx rate, uncaught exceptions, and sampled traces. D1 is the source for durable workflow, webhook, and dead-letter projections. R2 object metadata is the source for artifact retention checks.

## Alert thresholds

| Signal                            | Page threshold                                        | Triage query or view                                                                | First action                                                                                           |
| --------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| API 5xx                           | >2% for 5 minutes or 5 consecutive errors             | Workers Analytics, grouped by path and status                                       | Disable the affected feature flag, capture request IDs, compare candidate and previous Worker versions |
| API p95                           | >2 seconds for 10 minutes                             | Workers Analytics                                                                   | Check D1 latency, queue backlog, and recent deployment                                                 |
| OAuth replay or callback failures | 5 in 10 minutes per provider                          | `http.request` records plus OAuth state rows                                        | Keep OAuth disabled, revoke the provider app secret if compromise is suspected                         |
| Webhook failures                  | 3 failed events or 5 minutes without processing       | `billing_webhook_events` grouped by status                                          | Stop entitlement mutations, retain raw provider event ID and payload digest only                       |
| DLQ growth                        | Any new production row or >10 rows in 15 minutes      | `SELECT queue_name, reason, COUNT(*) FROM dead_letters GROUP BY queue_name, reason` | Pause consumers, inspect one message ID, replay only after approval                                    |
| Entitlement drift                 | Any subscription without a matching active/grace plan | `billing_subscriptions` joined to `billing_plans`                                   | Disable checkout, reconcile from provider dashboard, do not hand-edit entitlement rows                 |
| R2 failures                       | 3 upload/download failures in 5 minutes               | Workers Analytics and R2 metrics                                                    | Disable artifact writes, preserve immutable metadata, test a signed URL with a non-sensitive object    |

Thresholds are initial defaults. Product, Security, and Finance must sign the values before production paging.

## Read-only triage queries

Run against the exact approved D1 binding. These queries do not mutate state.

```sql
SELECT queue_name, reason, COUNT(*) AS count
FROM dead_letters
GROUP BY queue_name, reason
ORDER BY count DESC;

SELECT status, stage, COUNT(*) AS count
FROM workflow_runs
GROUP BY status, stage
ORDER BY count DESC;

SELECT status, COUNT(*) AS count
FROM billing_webhook_events
GROUP BY status;

SELECT entitlement_status, provider_status, COUNT(*) AS count
FROM billing_subscriptions
GROUP BY entitlement_status, provider_status;

PRAGMA foreign_key_check;
```

Never paste row bodies, signed URLs, email addresses, provider payloads, or access assertions into tickets. Record only environment, UTC timestamp, release/version ID, query counts, request IDs, and digests.

## Incident runbooks

### OAuth outage or suspected account takeover

1. Set the OAuth feature flag to `0` and verify `/auth/*` returns the controlled disabled response.
2. Preserve request IDs and provider, state digest, and failure code. Do not retain the authorization code or verifier.
3. Review state rows for replay or expiry anomalies. Revoke and rotate the affected provider secret through the provider console.
4. Re-enable only after callback, PKCE, redirect, and session audit tests pass in staging.

### Dodo outage or webhook replay

1. Set billing to disabled. Existing entitlements remain governed by their last verified state and grace policy.
2. Compare `billing_webhook_events` IDs and payload digests with the provider event list. Insert the event ID before any retry.
3. Reconcile subscriptions from the provider dashboard. Do not create a replacement charge to repair a projection.
4. Re-enable checkout after a sandbox replay, bad-signature, stale-timestamp, and duplicate-event test passes.

### Stuck queue or DLQ growth

1. Stop replay and capture queue name, message ID, event ID, reason, attempts, and release version.
2. Confirm the consumer code and schema are compatible. A duplicate event must remain idempotent.
3. Replay one approved message into staging first. Replay production only with an incident reference and owner approval.
4. Verify projections and DLQ count, then resume the consumer in a bounded window.

## Recovery drill

Run quarterly in staging and after any migration that changes durable state.

1. Capture a D1 Time Travel bookmark or encrypted export, the Worker version ID, queue names, R2 bucket name, and migration ledger.
2. Stop writers with the platform control flag. Verify no checkout, webhook, artifact upload, or task mutation succeeds during the window.
3. Restore a disposable staging target from the bookmark or export. Run the full migration preflight, `PRAGMA foreign_key_check`, health checks, and the offline company workflow test.
4. Verify counts and digests for organizations, tasks, workflow runs, billing webhook IDs, and artifact manifests. Compare with the pre-drill evidence.
5. Restore the control flag, run one signed URL read and one mixed-agent workflow, then record duration, data loss window, and any deviations.
6. Keep the restore receipt and test output in the private change record. Never attach a restored clone to a production Worker.

A passing local SQLite checkpoint test is evidence for the procedure only. It is not evidence that remote D1 Time Travel or R2 restore has run.

## Rollback

- Application defect: disable the feature flag, then roll back to the last verified Worker version. Re-run health, auth, webhook, entitlement, artifact, and mixed-agent smoke checks.
- Schema defect: do not perform destructive D1 rollback. Pause writes, preserve the bookmark/export, and ship a forward-compatible migration or restore a separately approved database target.
- Queue defect: pause consumers, leave messages durable, deploy the compatible consumer, and replay through the idempotency path.
- DNS or Access defect: restore only the approved Kumiro DNS/Access snapshot. Do not touch legacy zones or resources.

Every rollback record includes candidate SHA, previous version ID, flag changes, exact timestamps, request IDs, health output, and owner decision.

## Drill evidence template

```text
Environment:
UTC start/end:
Release SHA and Worker version:
D1 database ID and migration ledger:
Bookmark/export digest:
Writers paused at:
Restore target:
Foreign-key check:
Health checks:
Workflow and artifact checks:
Observed data-loss window:
Rollback version:
Owner / incident reference:
Result: PASS | FAIL
```
