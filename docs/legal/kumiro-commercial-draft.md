# Kumiro commercial and trust copy

Status: legal-review draft. Replace bracketed decisions before publication. This file is not a contract, price sheet, or consent record.

## Service summary

Kumiro is a workspace service that coordinates coding, media, and support tasks through typed agent handoffs. A workspace owner controls membership, task permissions, artifacts, and connected providers. Kumiro does not grant an agent permission to publish, merge, charge, or contact a third party unless an owner-approved capability explicitly allows that action.

## Terms decisions required

- Legal entity and notice address: `[OWNER / FINANCE]`
- Launch countries and export restrictions: `[OWNER / LEGAL]`
- Governing law and venue: `[LEGAL]`
- Availability commitment and support hours: `[PRODUCT / SUPPORT]`
- Acceptable-use restrictions for malware, fraud, harassment, copyright, and unsafe video: `[LEGAL / SAFETY]`
- Suspension and termination process, including data export window: `[LEGAL / PRODUCT]`

## Privacy decisions required

- Controller and processor roles by workspace: `[LEGAL]`
- Data categories: account identity, workspace metadata, task envelopes, artifacts, audit records, billing IDs, and provider identity IDs.
- Purpose and lawful basis per category: `[LEGAL]`
- Retention by category and deletion exceptions for security, billing, and legal holds: `[LEGAL / SECURITY]`
- Subprocessors and data residency: `[LEGAL / INFRA]`
- Data subject access, correction, export, and deletion SLA: `[LEGAL / SUPPORT]`
- Incident notification channel and timing: `[SECURITY / LEGAL]`

Kumiro should publish only the minimum provider identity fields needed for account linking. OAuth authorization codes, PKCE verifiers, payment payloads, signed URLs, and artifact bytes must never appear in logs or support tickets.

## DPA and cookies

The DPA must identify instructions, confidentiality, security measures, subprocessors, international transfers, deletion/return, and audit rights. Cookie notice must list the session cookie, security controls, analytics if enabled, purpose, lifetime, and consent category. Essential security/session cookies must remain host-only, Secure, HttpOnly where applicable, and SameSite=Lax.

## Billing and refunds

- Plans, currency, monthly/annual cadence, trial, tax treatment, and product IDs: `[FINANCE]`
- Refund window and cancellation effective date: `[FINANCE / LEGAL]`
- Grace-period duration and entitlement behavior after payment failure: `[PRODUCT / FINANCE]`
- Invoice and receipt issuer, support address, and billing portal URL: `[FINANCE / SUPPORT]`

No amount, product ID, tax rule, or charge is valid until Finance records the decision and Dodo sandbox E2E evidence exists.

## Publication gate

Product, Finance, Security, Legal, and Support sign the final versions. The release record links the approved documents, version/date, effective date, owner, and rollback or takedown procedure. Until then, landing and checkout copy must say that pricing and availability are pending.
