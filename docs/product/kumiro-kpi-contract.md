# Kumiro KPI contract

Status: metric definitions for dashboard implementation. Baselines and targets require Product and Finance sign-off.

| KPI             | Definition                                                                              | Source                                  | Window               |
| --------------- | --------------------------------------------------------------------------------------- | --------------------------------------- | -------------------- |
| Activation      | Workspaces with an owner, one joined agent, and one completed task                      | D1 organizations, human sessions, tasks | Daily/weekly cohort  |
| First task      | Median time from workspace creation to first completed task                             | D1 organizations and tasks              | Cohort by signup day |
| First artifact  | Median time from first task to first immutable artifact version                         | D1 tasks and artifact versions          | Cohort by signup day |
| Paid conversion | Activated workspaces with an active billing entitlement divided by activated workspaces | D1 billing subscriptions                | Monthly cohort       |
| Churn           | Paid workspaces whose entitlement enters revoked/expired after the grace policy         | D1 billing subscriptions                | Monthly              |
| MRR             | Sum of active recurring plan amounts after refunds and tax treatment                    | Dodo reconciliation plus billing plans  | Monthly              |
| Webhook success | Processed webhook events divided by received webhook events                             | `billing_webhook_events`                | Hourly/daily         |
| Support SLA     | Cases answered within the severity target                                               | Support case system                     | Weekly               |
| Cost/workspace  | Cloudflare, provider, and support cost divided by active workspaces                     | Finance ledger and workspace count      | Monthly              |

Dashboard rules: hash tenant identifiers, exclude artifact bodies and payment payloads, keep event-time and reporting-time separate, and publish the query version with each dashboard snapshot. Product and Finance approve targets before P10 sign-off.
