# Wave W6 Implementation Plan: High-Craft UI/UX, PWA, Personas & Full i18n (ZERO Migrations)

- **Branch:** `ultra/w6-integration` (stacked on `ultra/w3-integration`)
- **Migrations:** **0 new migrations** — keep `migrations/` strictly at `0001..0079` (`0001..0079` SHA-256 unchanged).
- **Default-OFF Flags (`"0"`):**
  - `W6_CONSOLE_V2_ENABLED`
  - `W6_PACK_ONBOARDING_ENABLED`
  - `W6_PWA_PUSH_ENABLED`
  - `W6_PERSONA_LANDING_ENABLED`
- **Hard Guardrails Preserved:**
  - `apps/landing` initial JS entry stays `< 200 KB` gzip (all persona landing pages & extended satellites lazy-loaded).
  - Existing public pricing untouched (`Free`, `Pro $8/$80`, `Team $20/$200`, 14-day trial, 100% 14-day refund, USD, Dodo).
  - `VITE_V7_UI_ENABLED` and `translate="no"` preserved across landing and console.
  - Zero fake testimonials, fake customer logos, fake metrics, or fake demo videos.

## 1. Scope (`W6-1..W6-8`)

### W6-1 Design System & Interactive Showcase

- Extend semantic design tokens (`apps/web/src/shared/tokens.css`, `tokens.ts`, light/dark variables, space/radius/shadow/motion scale).
- Build lazy-loaded `/app/design-system` (`W6DesignSystemPage.tsx`) showcasing color tokens, typography, badges, empty states, alerts, and AgentState motion preview.

### W6-2 Console v2 Navigation, Global Search & Org Dashboard

- Upgrade `ConsoleLayout.tsx` `Cmd/Ctrl+K` command palette with live global search filtering rooms, quick routes (`Runtime`, `Collab`, `Onboarding`, `Design System`), and shortcuts modal.
- Add Org Command Center cards & guided empty states on `W6WorkspaceHubPage.tsx` (`/app/hub`) aggregating room tasks, budget/cost alerts, and pending approvals.

### W6-3 4-Step Pack Onboarding

- Lazy-loaded `/app/onboarding-v2` (`W6PackOnboardingPage.tsx`):
  1. Workspace Identity / Sign in check
  2. Choose Starter Pack (Dev, Creator, Commerce, Research, Support, Agency)
  3. Invite Agent with 1-line copyable CLI/connector commands (Claude Code, Gemini CLI, Codex, Cursor)
  4. Send First Room Message & interactive launch checklist

### W6-4 Mobile UX & Installable PWA

- `apps/web/public/manifest.webmanifest` + `<link rel="manifest" href="/manifest.webmanifest" />` in `apps/web/index.html`.
- Safe offline shell service worker (`apps/web/public/sw.js`) that ONLY caches static public shell assets and NEVER caches `/orgs/*`, `/v1/*`, `/admin/*`, or `/oauth/*`.
- `apps/api/src/w6-pwa-push.ts` gated by `requireUltraFlag("W6_PWA_PUSH_ENABLED")` storing fail-closed encrypted Web Push subscriptions (`WEBHOOK_ENCRYPTION_KEY`) in existing `room_notification_preferences` (`channel = 'web_push'`, 0 D1 migrations!) + `/pwa/status` & `/pwa/push/subscribe`.
- Mobile 375px zero-overflow layout audit across console & landing.

### W6-5 Truthful Persona Landing Pages

- Lazy-loaded `apps/web/src/landing/W6PersonaPages.tsx` mounted in `LandingApp.tsx` (`/for/dev`, `/for/creator`, `/for/commerce`, `/for/research`, `/for/support`, `/for/agency`) + lazy persona switcher links from Home/Landing footer, pointing only to real `/pricing`, `/docs`, `/security`, `/changelog`, `/support` routes (and updating `LANDING_ROUTES` in `apps/landing/vite.config.ts`).

### W6-6 V8 Motion & Reduced-Motion Respect

- Audit/enhance `apps/web/src/shared/motion/` so every transition/animation honours `@media (prefers-reduced-motion: reduce)` (`0ms` instant fallback).

### W6-7 Complete `vi`/`en`/`ja` i18n Parity

- Complete trilingual dictionaries (`apps/web/src/shared/i18n.tsx`) covering Console v2, Onboarding v2, PWA, Design System, and Persona pages.
- Automated completeness checker `scripts/test-i18n-completeness.mjs` wired into `pnpm test` guaranteeing exact key parity across `en`, `vi`, `ja`.

### W6-8 Bundle Budget & A11y CI Enforcement

- `scripts/check-bundle-budget.mjs` verifying `apps/landing` initial entry JS `< 200 KB` gzip and `apps/web` Console main entry within budget after builds.
- 5-viewport Playwright suite `apps/web/e2e/w6-ux-personas-pwa.spec.ts` covering `375`, `390`, `430`, `768`, `1280` across Persona pages, Design System, Hub, Onboarding v2 (`0` horizontal overflow, `0` axe serious/critical, `artifacts/w6/manifest.json`).

## 2. File Ownership Split across Parallel Subagents

- **Subagent 1 (`W6-Backend-PWA`):** `apps/api/src/w6-pwa-push.ts`, `apps/api/test/w6-pwa-push.test.ts`, `apps/web/public/manifest.webmanifest`, `apps/web/public/sw.js`, `apps/web/index.html`.
- **Subagent 2 (`W6-Console-V2`):** `apps/web/src/console/W6DesignSystemPage.tsx`, `apps/web/src/console/W6WorkspaceHubPage.tsx`, `apps/web/src/console/W6PackOnboardingPage.tsx`, `apps/web/src/console/ConsoleLayout.tsx`, `apps/web/src/console/ConsoleRoutes.tsx`, `apps/web/src/test/w6-console.test.tsx`.
- **Subagent 3 (`W6-Personas-i18n-Budgets`):** `apps/web/src/landing/W6PersonaPages.tsx`, `apps/web/src/LandingApp.tsx`, `apps/web/src/landing/LandingLayout.tsx`, `apps/web/src/shared/i18n.tsx`, `apps/landing/vite.config.ts`, `scripts/test-i18n-completeness.mjs`, `scripts/check-bundle-budget.mjs`, `apps/web/e2e/w6-ux-personas-pwa.spec.ts`, `apps/web/playwright.v8.config.ts`.
- **Coordinator:** Wire `registerW6PwaPushRoutes` in `apps/api/src/index.ts` and `scripts/test-i18n-completeness.mjs` in root `package.json`, run all verifications & independent W6 Reviewer.
