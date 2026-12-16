# Kumiro V9 Brand & UI Overhaul — Verification & Self-Check Report

- **Branch:** `v9/neon-brand-ui-overhaul` (branched from `ultra/r15-light-theme` @ `69d4948b71d5dd3f99a07594b67cb8106cf08ef1`)
- **Commit Train:**
  1. `dc8b9b2` (`V9-UI-1`): Brand identity overhaul, Convergence Prism vector logo, pure `<path>` wordmark/lockup, 25 custom Kumiro vector icons, Optical Alabaster & Electric Cobalt token architecture, regenerated favicon/PWA/OG assets, and V9 research/design-system docs.
  2. `901a5d3` (`V9-UI-2`): Flagship commercial Landing redesign with interactive Live Multi-Agent Control Room Hero Showcase, Quick-Connect MCP switcher, Micro-UI Bento & 8-Pack switcher, plus all 17+ satellite pages (`/pricing`, `/security`, `/docs`, `/status`, `/changelog`, `/support`, `/for/*`, legal pages).
  3. `1cab27b` (`V9-UI-3`): Console overhaul into 5 Core Hubs + Live Room Tree, 3-Pane Commercial Room Studio (`RoomPage`, Glass-Box trace `RoomEventCard`, Focus/Operator Mode, resizable Contextual Stage, mobile Bottom Sheet), Auth/Onboarding/MCP OAuth Consent/V7 Studio, and data-first W1-W7 workspaces.
  4. `V9-UI-4` (this commit): Admin V9 optical styling, transactional HTML email V9 overhaul, V9 brand/icon regression test suite, 6-viewport Playwright + `axe-core@4.14.1` visual capture harness, Independent Reviewer audit, and resolution of all 25 HIGH/MED/LOW findings.

---

## 1. Automated Verification Gates (All Passed Post-Final-Edit)

| Gate                                     | Command                                                                               | Result                          | Details                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Monorepo Unit & Script Tests             | `pnpm test`                                                                           | **PASS (1,035 / 1,035)**        | `agent-client` 16, `domain` 76, `bridge` 97, `policy` 17, `schemas` 10, `admin` 21, `web` 142 (incl. `r15-light-theme.test.ts` 3/3 and new `v9-brand-overhaul.test.ts` 5/5), `api` 574 (incl. `w8-status-emails.test.ts` 10/10), Node script tests 78 (incl. i18n parity, changelog check, mobile audit, load rooms), Python SDK 4. Above 1,030 floor. |
| Operator Hardening Suite                 | `TMPDIR=/private/tmp pnpm test:operator`                                              | **PASS (379 / 379)**            | 0 failures, 0 skipped.                                                                                                                                                                                                                                                                                                                                 |
| TypeScript Typecheck                     | `pnpm typecheck`                                                                      | **PASS (0 errors)**             | All 18 workspace packages + TypeScript SDK.                                                                                                                                                                                                                                                                                                            |
| ESLint                                   | `pnpm lint`                                                                           | **PASS (0 errors, 0 warnings)** | Full monorepo including `scripts/capture-v9-screens.mjs`.                                                                                                                                                                                                                                                                                              |
| Prettier Formatting                      | `pnpm format`                                                                         | **PASS (0 diffs)**              | All matched files formatted cleanly.                                                                                                                                                                                                                                                                                                                   |
| Production Builds                        | `pnpm --filter @ai-company/{landing,web,admin} build`                                 | **PASS (3 / 3)**                | Landing initial JS: `190,126 B / 204,800 B` gzip (`14,674 B` headroom); Web Console initial JS: `249,951 B / 358,400 B` gzip (`108,449 B` headroom); Admin bundle: `86.03 KB` gzip.                                                                                                                                                                    |
| Bundle Budget & Mobile Audit             | `node scripts/check-bundle-budget.mjs && node scripts/check-mobile-landing-audit.mjs` | **PASS**                        | 375px mobile landing: `fcpMs: 176`, `loadMs: 33`, `themeColor: "#f6f8fc"`, `colorScheme: "light"`, `overflow: false`, `imgsWithoutAlt: 0`.                                                                                                                                                                                                             |
| Playwright E2E (Landing & Console)       | `pnpm --filter @ai-company/web exec playwright test -c playwright.v8.config.ts`       | **PASS (67 / 67)**              | Covers Landing, Satellites, Motion, Personas, W8 Docs/Status/SEO, Console W1-W8, Gate 5 UX Journey across `375 / 390 / 430 / 768 / 1280` viewports.                                                                                                                                                                                                    |
| Playwright E2E (Admin)                   | `pnpm --filter @ai-company/admin exec playwright test`                                | **PASS (5 / 5)**                | Access control, keyboard mutation confirmation, 375px mobile drawer, light theme lock, org flags/audit.                                                                                                                                                                                                                                                |
| Multi-Viewport Visual & `axe-core` Audit | `node scripts/capture-v9-screens.mjs`                                                 | **PASS (162 / 162 audits)**     | 27 screens x 6 viewports (`375 / 390 / 430 / 768 / 1280 / 1440`), **49 PNGs** in `docs/v9/screens/`, **0 horizontal overflows**, **0 dark backgrounds** (forced OS dark scheme), **0 `axe-core@4.14.1` WCAG 2.0/2.1/2.2 A/AA critical/serious violations**.                                                                                            |

---

## 2. Hard Boundary & Policy Checks

- **Zero forbidden files modified:** `migrations/0001..0115`, `apps/api/wrangler.jsonc`, and `handoff/c1-a2/**` are 100% untouched.
- **Zero legacy warm-paper/cream/coral traces:** Verified by `apps/web/src/test/v9-brand-overhaul.test.ts` and recursive grep across `packages/brand/**`, `apps/web/**`, `apps/admin/**`, `apps/api/src/w8-status-emails.ts`, and `scripts/generate-brand-assets.mjs`.
- **Single-source DTCG token integrity (`R15-a/b/c`):** `apps/web/src/test/r15-light-theme.test.ts` passes 3/3 with 0 color literals outside `packages/brand/src/tokens.{css,ts}` and `relativeLuminance(#F6F8FC) = 0.9376 > 0.88`.
- **Pure `<path>` brand vectors:** `packages/brand/assets/{icon,monochrome,wordmark,lockup}.svg` contain zero `<text>` or `system-ui` fallbacks.
- **Pricing canon & public repo hygiene:** Free `$0`, Pro `$8/mo` or `$80/yr`, Team `$20/seat/mo` or `$200/seat/yr`, 14-day trial, 100% 14-day refund, USD, Dodo Payments. Zero secrets, zero real personal emails or home paths, zero fabricated logos, testimonials, or SLA claims.
- **Browser translation & i18n resilience:** `translate="no"` / `notranslate` + `dom-guard.ts` preserved; 100% recursive EN/VI/JA dictionary parity verified by `scripts/test-i18n-completeness.mjs`.

---

## 3. Independent Reviewer Audit & Resolution Summary

An independent `research` subagent (never involved in authoring code for this overhaul) audited the complete diff (`69d4948..HEAD` + uncommitted V9-UI-4 changes) and opened **all 49 / 49 PNG screenshots** in `docs/v9/screens/` via `read_file`. All 25 findings (4 HIGH, 13 MED, 8 LOW) were fixed and re-verified:

### HIGH Findings Resolved (4 / 4)

1. **Command Palette (`Cmd+K`) focus trap stealing focus onto Close button (`apps/web/src/shared/ui.tsx`):** Updated `Modal` initial focus to prioritize `[autofocus], [data-autofocus], input:not([disabled]), textarea:not([disabled])` over the top-right Close button; visually confirmed in `console-cmdk-1440.png`.
2. **MCP OAuth Consent mock error state (`scripts/capture-v9-screens.mjs`):** Added `/oauth/mcp/client-info` mock returning verified `Claude Code MCP Desktop` and updated wait condition; visually confirmed active `Verified` badge and enabled `Deny` / `Allow` controls in `console-mcp-consent-{390,1440}.png`.
3. **Room Studio 5th Stage tab clipping (`apps/web/src/console/RoomPage.tsx`):** Increased `STAGE_DEFAULT_WIDTH` to `416px` and switched the 5-tab bar to a clean `grid-cols-5` layout without redundant narrow icons; visually confirmed all 5 tabs (`Tasks (4)`, `DAG`, `Leases (2)`, `Memory (1)`, `Agents (3)`) render untruncated at `1280px` and `1440px`.
4. **Localhost `127.0.0.1:8787` URL in Landing Hero screenshots (`scripts/capture-v9-screens.mjs`):** Built landing capture target with `VITE_BRAND_ENV=prod-kumiro` so `landing-home-*.png` renders production `https://api.kumiro.dev/mcp`.

### MEDIUM Findings Resolved (13 / 13)

5. **Changelog mock schema mismatch (`scripts/capture-v9-screens.mjs`):** Updated `/v1/changelog/public` mock to flat W8 API fields (`version_tag`, `title_en`, `summary_en`, `published_at`); visually confirmed rich release notes in `landing-changelog-1440.png`.
6. **Room Studio `RECONNECTING` and V7 empty chat (`scripts/capture-v9-screens.mjs`):** Added `page.routeWebSocket` returning `{ v: 1, type: "session.ready", data: { head_seq: 104 } }` (showing green `LIVE WS`) and emitted `message.created` events for V7 Studio.
7. **V7 Room Kanban clip and textarea grip (`apps/web/src/v7/studio.css`):** Added `resize: none` on `.compose textarea`, styled optical gradient `<progress>`, fixed `.empty-log` spacing, and laid out `.v7 .studio .v8-board` as a clean 2-column grid on desktop.
8. **Programmatic `<h1>` focus ring (`apps/web/src/shared/tokens.css`):** Suppressed visual outline on `h1[tabindex="-1"]:focus` and `h1[tabindex="-1"]:focus-visible` while keeping programmatic focus announcements; visually verified in `console-agents-1440.png`.
9. **Fabricated uptime metrics in capture mock (`scripts/capture-v9-screens.mjs`):** Removed hardcoded `uptime_90d` and `p95_ms` fields from `statusPublic`.
10. **Pack Gallery header buttons wrapping on desktop (`apps/web/src/console/W4PacksPage.tsx`):** Added `shrink-0 sm:flex-nowrap` to keep `Import Custom Pack JSON` and `Refresh` inline.
11. **Workspace Hub `Enable notifications` visual state (`apps/web/src/console/W6WorkspaceHubPage.tsx`):** Styled as calm secondary button when `!pushConfigured` (while preserving non-disabled attribute expected by `w6-console.test.tsx`), and mocked ready push config in demo capture.
12. **Integrations empty middle grid and tall form (`apps/web/src/console/W5IntegrationsPage.tsx`):** Adapted card grid to `grid-cols-1` when single item and compacted right-rail form into 2-column field pairs so the submit CTA sits above the 900px fold.
13. **Mobile Onboarding redundant step numbering (`apps/web/src/console/W6PackOnboardingPage.tsx`):** Stripped leading `\d+\.\s*` inside numbered step pills.
14. **Duplicate `"Kumiro for"` prefix on Persona pages (`apps/web/src/landing/W6PersonaPages.tsx`):** Changed hero badge to localized `"Industry Solution"` label.
15. **Missing `translate="no"` on landing/OAuth code tokens (`HomePage.tsx`, `LiveRoomHeroShowcase.tsx`, `McpOAuthConsentPage.tsx`):** Added `translate="no"` and `notranslate` on CLI snippets, diffs, leases, digests, redirect URIs, scopes, and employee IDs.
16. **Hardcoded English labels on tri-locale surfaces (`HomePage.tsx`, `LandingLayout.tsx`, `ConsoleLayout.tsx`):** Localized hero quick-connect labels, pricing subnotes, footer support prefix, and 5 Core Hub sidebar/bottom-nav titles across EN/VI/JA.
17. **Internal wave labels in commercial UI (`W7CommercialPage.tsx`, `W6PackOnboardingPage.tsx`, `apps/admin/src/views.tsx`):** Replaced `Wave W7 Commercial`, `Dodo Billing V2`, `Onboarding v2`, `W1-1`, and `W1-2` with customer-facing labels while preserving test-asserted `disabled_off` in `w7-overage-notice`.

### LOW Findings Resolved (8 / 8)

18. Stripped duplicate digit prefix in Docs TOC (`W8DocsHubPage.tsx`) and tightened mobile docs search placeholder (`w8-copy.ts`).
19. Tightened Design System vector icon cell font/padding (`W6DesignSystemPage.tsx`) so `DeterministicLease` renders untruncated.
20. Updated unauthenticated Login badge from `"Verified Session"` to `"Zero-Trust Sign-In"` (`AuthFlowPages.tsx`).
21. Omitted duplicate pack category when `cat === pack.id` (`W4PacksPage.tsx`).
22. Replaced `break-all` with `break-words` on lease chips and enabled 2-line wrap on mobile Glass-Box trace summaries (`RoomEventCard.tsx`).
23. Shortened long employee IDs inside MCP consent `<select>` options (`McpOAuthConsentPage.tsx`).
24. Formatted human-readable UTC timestamps (`W3CollabPage.tsx`, `W8StatusPage.tsx`), tucked live status dot inside `Live status feed` badge, trimmed Changelog top rail (`satellites.css`), capitalized Marketplace filter pills with CSS `capitalize` (`W5MarketplacePage.tsx`), and enriched Agents/Admin/Collab capture mocks.
25. Pinned Commercial refresh icon top-right on mobile (`W7CommercialPage.tsx`), switched mobile Hub KPI cards to `grid-cols-2` (`W6WorkspaceHubPage.tsx`), anchored desktop Console sidebar with `lg:sticky lg:top-0 lg:h-screen` (`ConsoleLayout.tsx`), and upgraded desktop Landing top-nav items to semantic `<Link>` elements (`LandingLayout.tsx`).

---

## 4. Visual Evidence Matrix (`docs/v9/screens/`, 49 PNGs / 162 Audits)

All 27 screens were audited across all 6 viewports (`375`, `390`, `430`, `768`, `1280`, `1440`) with `0` horizontal overflow, `0` dark background violations (`rgbAvg = 248.67` on all light surfaces), and `0` `axe-core@4.14.1` critical/serious violations. Exact audit JSON is archived in [audit-summary.json](./screens/audit-summary.json).

| Section | Screen Slug             | Viewports Captured (PNG)                   | Overflow (All 6 VPs) | `axe-core` Critical/Serious (All 6 VPs) |
| ------- | ----------------------- | ------------------------------------------ | :------------------: | :-------------------------------------: |
| Landing | `landing-home`          | `375`, `390`, `430`, `768`, `1280`, `1440` |          0           |                    0                    |
| Landing | `landing-pricing`       | `390`, `1440`                              |          0           |                    0                    |
| Landing | `landing-security`      | `390`, `1440`                              |          0           |                    0                    |
| Landing | `landing-docs`          | `390`, `1440`                              |          0           |                    0                    |
| Landing | `landing-status`        | `1440`                                     |          0           |                    0                    |
| Landing | `landing-changelog`     | `1440`                                     |          0           |                    0                    |
| Landing | `landing-for-dev`       | `1440`                                     |          0           |                    0                    |
| Landing | `landing-support`       | `1440`                                     |          0           |                    0                    |
| Landing | `landing-privacy`       | `1440`                                     |          0           |                    0                    |
| Auth    | `console-login`         | `390`, `1440`                              |          0           |                    0                    |
| Auth    | `console-onboarding`    | `390`, `1440`                              |          0           |                    0                    |
| Auth    | `console-mcp-consent`   | `390`, `1440`                              |          0           |                    0                    |
| Studio  | `console-room-studio`   | `375`, `390`, `430`, `768`, `1280`, `1440` |          0           |                    0                    |
| Studio  | `console-v7-room`       | `390`, `1440`                              |          0           |                    0                    |
| Console | `console-hub`           | `390`, `1440`                              |          0           |                    0                    |
| Console | `console-agents`        | `1440`                                     |          0           |                    0                    |
| Console | `console-integrations`  | `1440`                                     |          0           |                    0                    |
| Console | `console-packs`         | `390`, `1440`                              |          0           |                    0                    |
| Console | `console-marketplace`   | `1440`                                     |          0           |                    0                    |
| Console | `console-collab`        | `1440`                                     |          0           |                    0                    |
| Console | `console-commercial`    | `390`, `1440`                              |          0           |                    0                    |
| Console | `console-design-system` | `1440`                                     |          0           |                    0                    |
| Console | `console-cmdk`          | `1440`                                     |          0           |                    0                    |
| Admin   | `admin-overview`        | `390`, `1440`                              |          0           |                    0                    |
| Admin   | `admin-orgs`            | `1440`                                     |          0           |                    0                    |
| System  | `system-offline`        | `390`, `1440`                              |          0           |                    0                    |
| System  | `system-w8-email`       | `1440`                                     |          0           |                    0                    |
