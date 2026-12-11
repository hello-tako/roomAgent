# Kumiro landing: mobile Lighthouse

Local source commit: `bcd5e89bc47c6094ab114cbe6b70e60104ab548a`. Measured 2026-12-12 05:18 JST.

Landing source tree: `c1237a43ea4ee308b3317e79b282d2a6f60814bf` (unchanged in the integrated P10 worktree).

Production-mode static output served on loopback with the emitted response headers. This is not a deployed-site measurement.

Lighthouse CI 0.15.1; Lighthouse 12.6.1; default mobile profile, three navigations.

| Run    | Performance | Accessibility | Best practices | SEO |
| ------ | ----------: | ------------: | -------------: | --: |
| 1      |         100 |           100 |            100 | 100 |
| 2      |         100 |           100 |            100 | 100 |
| 3      |         100 |           100 |            100 | 100 |
| Median |         100 |           100 |            100 | 100 |

The crawler fetched and validated the emitted robots.txt on every run. The browser captures use synthetic API data for Console and Admin and do not certify production Access policies.
