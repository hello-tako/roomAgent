# Console V3 screens

Captured in Chromium at 1440×1000 with local synthetic HTTP/WebSocket fixtures; no external account, token, or live GitHub action. Room memory, three task states, an active cooldown, and a two-file pull request are shown.

Lease authorization is server-owned: the current human policy grants organization-wide reads to the owner only. Employee sessions can see leases only in rooms where they hold membership; a request for another room returns 403. A forbidden or failed registry is not an empty registry.

## Three Kumiro surfaces (P10)

The six `p10-{landing,console,admin}-{light,dark}.png` files are 1440×1000 real Chromium captures. Console and internal operations used synthetic API fixtures and room events, not customer data or a live deployment. The landing capture uses the emitted production-mode static surface. See [the three-run mobile Lighthouse report](../../reports/p10-lighthouse-mobile.md).
