# Kumiro support and escalation

Status: operational draft. Support must fill the inbox, staffing, and named owners before GA.

## Inbox and case fields

Use one controlled support inbox: `[SUPPORT_INBOX]`. Every case records case ID, workspace ID hash, request IDs, UTC timestamps, release/version, severity, impact, reproduction, consent for diagnostics, owner, next update, and closure reason. Never request passwords, OAuth codes, access assertions, payment card data, signed URLs, or artifact bytes by email.

## Severity

| Severity | Definition                                                                                   | First response  | Escalation                                   |
| -------- | -------------------------------------------------------------------------------------------- | --------------- | -------------------------------------------- |
| SEV-1    | Cross-tenant exposure, account takeover, charging error at scale, or complete service outage | 15 minutes      | Security + Engineering + Product immediately |
| SEV-2    | Workspace-wide outage, failed entitlement update, or artifact loss risk                      | 1 hour          | Engineering owner within 30 minutes          |
| SEV-3    | Single-workspace degradation, repeated task failure, or blocked login                        | 1 business day  | Product/Engineering triage                   |
| SEV-4    | Question, cosmetic issue, or documentation request                                           | 2 business days | Support queue                                |

Targets are proposed until Support signs the SLA and coverage hours.

## Escalation procedures

- Security incident: stop requesting customer data, preserve case metadata, page Security, and use the OAuth/account-takeover runbook.
- Billing incident: disable checkout if needed, preserve provider event IDs and digests, and route refunds or disputes to Finance.
- Data request: verify workspace-owner authority, create a tracked export/deletion request, and follow the approved retention policy. Do not delete rows manually.
- Provider outage: link the incident to the provider status page and keep the Kumiro feature flag disabled until staging replay passes.

## Closure checklist

Reproduce or explain the issue, record the fix or workaround, confirm customer impact ended, attach only redacted evidence, update the runbook if needed, and record the owner-approved closure reason. Security and billing cases require a second reviewer.
