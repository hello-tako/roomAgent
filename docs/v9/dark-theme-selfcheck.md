# Kumiro V9 — Optical Obsidian Dark Mode & Dual-Theme Self-Check Report (`V9-UI-5`)

- **Branch:** `v9/neon-dual-theme-dark-mode` (isolated worktree `/private/tmp/roomAgent-v9-dark-ui`, branched from `2c6e2cd`)
- **Design System Version:** Kumiro V9.5 Dual-Theme (`Optical Alabaster Light` <-> `Optical Obsidian Dark`)
- **Date:** `2026-12-16`
- **Role:** Chief Design System & UI Architect (Đội Giao Diện Kumiro V9)

---

## 1. Executive Summary

Implemented a production-grade **Optical Obsidian & Luminous Cobalt Dark Mode** running in seamless parallel with **Optical Alabaster Light Mode** across every Kumiro V9 user-facing surface (`apps/landing`, `apps/web` Console + Auth + Onboarding + Checkout + MCP OAuth + V7 Studio + Design System + Offline PWA fallback, and `apps/admin` Platform Operations) with:

- **Default Light Mode preserved 100%** (static HTML `<meta name="color-scheme" content="light">`, `<meta name="theme-color" content="#f6f8fc">`, `:root { color-scheme: light; }`, zero `class="dark"`, zero `prefers-color-scheme: dark`).
- **Zero-FOUC hydration** via compact, zero-hex inline `<script>` in `apps/web/index.html`, `apps/admin/index.html`, and `apps/web/public/offline.html` reading `localStorage.getItem("kumiro:theme")`.
- **Instant parallel switching (`Light <-> Dark`)** shared across packages via `packages/ui/src/theme.ts` (`@ai-company/ui/theme`) and `apps/web/src/shared/theme.tsx`:
  - Persists to `localStorage["kumiro:theme"]`
  - Syncs live across browser tabs via `window` `"storage"` events (including `localStorage.clear()` where `event.key === null`)
  - Synchronizes `<html data-theme>`, `<meta name="color-scheme">`, and `<meta name="theme-color">` (resolved from `@ai-company/brand` `themes.dark.bg` / `themes.light.bg`, or `--off-bg` on standalone `offline.html`)
  - Supports global keyboard shortcut `Alt+Shift+T` (ignores `event.repeat` and active `<input>`/`<textarea>`/`<select>`/`contentEditable` targets), documented in `KeyboardShortcutsModal`
  - Exposed inside Console `Cmd+K` Command Palette (`"Toggle Dark / Light Theme"`)
  - Mounted via localized (`EN` / `VI` / `JA`), reduced-motion-safe `<ThemeToggle />` on Landing (desktop header, mobile header, mobile drawer), Console (top header, expanded/collapsed rail footer, user menu), Auth/Login/Callback/Onboarding/Checkout, MCP OAuth Consent & Device Approval (via zero-conflict `StandaloneThemeShell` wrapper in `ConsoleRoutes.tsx`), Design System showcase, V7 Studio, and Platform Admin (`AdminThemeToggle` in top bar + `AccessGate`).

---

## 2. Strict Scope, Isolation & R15 / Rule 9 Compliance

| Guardrail                                                             | Requirement                                                                                                                                                       | Verified Status                                                                                                                                                                                                                                              |
| :-------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Worktree Isolation**                                                | Only `/private/tmp/roomAgent-v9-dark-ui` touched; zero changes to `/Users/tunbee27/roomAgent` or `/private/tmp/roomAgent-v9-n2`                                   | **PASS**                                                                                                                                                                                                                                                     |
| **Backend & Protected Paths**                                         | 0 changes in `apps/api/**`, `durable-objects/**`, `packages/domain/**`, `apps/api/wrangler.jsonc`, `handoff/c1-a2/**`, `migrations/**`                            | **PASS** (`0` files touched)                                                                                                                                                                                                                                 |
| **Rule 9 (Zero Legacy Test Edits)**                                   | 0 bytes modified in any pre-existing test file (`r15-light-theme.test.ts`, `v9-brand-overhaul.test.ts`, `v7-onboarding.test.tsx`, `admin.test.tsx`, etc.)         | **PASS** (`0` existing tests modified; only new `apps/web/src/test/v9-dark-theme.test.ts` added)                                                                                                                                                             |
| **Wave N2-N3 Conflict Avoidance**                                     | Avoid touching `RoomPage.tsx`, `RoomEventCard.tsx`, `McpOAuthConsentPage.tsx`, `W2RuntimePage.tsx`, `v7/Connect.tsx`, `agent-logos.tsx` unless contrast-mandatory | **PASS** — 5 of 6 untouched; only minimal CSS-var contrast swap in `apps/web/src/shared/agent-logos.tsx` so vendor badges react cleanly to Dark Mode (MCP Consent toggle injected via `ConsoleRoutes.tsx` wrapper without editing `McpOAuthConsentPage.tsx`) |
| **R15-a (Zero Hardcoded Colors & Zero `prefers-color-scheme: dark`)** | 0 `#hex`/`rgb`/`rgba`/`hsl`/`hsla` literals outside `packages/brand/src/tokens.{css,ts}`; 0 `/prefers-color-scheme\s*:\s*dark/i` matches across all source files  | **PASS** (`r15-light-theme.test.ts` 3/3 + independent grep scan)                                                                                                                                                                                             |
| **R15-b (Static Light HTML Default)**                                 | Built & source HTML retains `color-scheme="light"`, `theme-color="#f6f8fc"`, no static `class="dark"`, no `#07080c`, zero hex literals in `<script>`              | **PASS** (`r15-light-theme.test.ts` + `v9-dark-theme.test.ts`)                                                                                                                                                                                               |
| **R15-c (Dual `:root` + `:root[data-theme="dark"]`)**                 | `:root` Light tokens intact (`L > 0.88`, WCAG AA); `:root[data-theme="dark"]` Optical Obsidian tokens pass 100% WCAG 2.1 AA                                       | **PASS**                                                                                                                                                                                                                                                     |

---

## 3. WCAG 2.1 AA Mathematical Contrast Verification (`:root[data-theme="dark"]`)

Verified programmatically in `apps/web/src/test/v9-dark-theme.test.ts` against `packages/brand/src/tokens.css`:

- **Base dark surface relative luminance:** `L(--k-bg: #070B14) = 0.00335` (`< 0.05` target).
- **19 Canonical Text & Status Pairs (`>= 4.5:1` required):**
  - `--k-text` (`#F8FAFC`) on `--k-bg` (`#070B14`) / `--k-surface` (`#0D1322`) / `--k-bg-elevated` (`#151F35`): **`18.92:1` / `17.61:1` / `15.53:1`**
  - `--k-text-secondary` (`#CBD5E1`) on `--k-bg` / `--k-surface` / `--k-bg-elevated`: **`13.38:1` / `12.46:1` / `10.99:1`**
  - `--k-text-muted` (`#94A3B8`) on `--k-bg` / `--k-surface` / `--k-bg-elevated`: **`7.74:1` / `7.21:1` / `6.35:1`**
  - `--k-accent` (`#818CF8`) on `--k-bg` / `--k-surface`: **`6.80:1` / `6.33:1`**
  - `--k-accent-fg` (`#050810`) on `--k-accent` (`#818CF8`) / `--k-danger` (`#FB7185`): **`6.92:1` / `7.68:1`**
  - `--k-success` (`#34D399`) on `--k-surface` / `--k-success-soft` (`#06281E`): **`10.05:1` / `9.05:1`**
  - `--k-warning` (`#FBBF24`) on `--k-surface` / `--k-warning-soft` (`#2A1C05`): **`11.55:1` / `10.22:1`**
  - `--k-danger` (`#FB7185`) on `--k-surface` / `--k-danger-soft` (`#2D0A16`): **`7.03:1` / `6.45:1`**
- **15 Extended Semantic & 7-Vendor Agent Dark Pairs (`>= 4.5:1` required):**
  - All 15 pairs pass (`>= 5.25:1`), including elevated Grok `--k-agent-grok` (`#E2E8F0`) on `--k-agent-grok-soft` (`#1E293B`) at **`11.79:1`**, plus Claude (`#FBBF24`), Codex (`#34D399`), Gemini (`#60A5FA`), Cursor (`#818CF8`), Kimi (`#2DD4BF`), and Custom (`#C4B5FD`).
- **5 Non-Text Control Border & Focus Pairs (`>= 3.0:1` required):**
  - `--k-border-strong` (`#64748B`) on `--k-bg` / `--k-surface` / `--k-bg-elevated`: **`4.21:1` / `3.92:1` / `3.45:1`**
  - `--k-focus-ring` (`#818CF8`) on `--k-bg` / `--k-surface`: **`6.80:1` / `6.33:1`**

---

## 4. 6-Viewport Playwright, Live Toggle & Dual-Mode `axe-core` Evidence

Executed `node scripts/capture-v9-dark-screens.mjs` against production Vite builds of all 4 surface configurations (`@ai-company/landing`, `@ai-company/web` Console, `@ai-company/web` V7 Studio, `@ai-company/admin`) across **6 viewports (`375`, `390`, `430`, `768`, `1280`, `1440`)**. Full machine-readable log saved at [`docs/v9/dark-screens/audit-summary.json`](./dark-screens/audit-summary.json).

| Metric                                                                     |             Result             |      Target       |
| :------------------------------------------------------------------------- | :----------------------------: | :---------------: |
| **Total Dark Mode Screen × Viewport Audits**                               |      **`102 / 102 PASS`**      |      `100%`       |
| **Live Interactive `Light -> Dark -> Reload -> Light` Toggle Audits**      |       **`15 / 15 PASS`**       |      `100%`       |
| **Captured Dark Mode Evidence PNGs (`docs/v9/dark-screens/`)**             |         **`37 PNGs`**          | Complete coverage |
| **Horizontal Overflow Failures (`scrollWidth > innerWidth`)**              |            **`0`**             |        `0`        |
| **Dark Background Luminance Failures (`bgLum >= 0.05`)**                   |      **`0`** (`0.00335`)       |        `0`        |
| **Dark Primary Ink Luminance Failures (`textLum <= 0.70`)**                |      **`0`** (`0.95356`)       |        `0`        |
| **Dark Wordmark/Logo Luminance Failures (`wordmarkLum <= 0.70`)**          |      **`0`** (`0.95356`)       |        `0`        |
| **Dark `<meta name="theme-color">` Mismatches (`#070b14`)**                | **`0`** (incl. `offline.html`) |        `0`        |
| **`axe-core` Serious/Critical Violations — Dark Mode (102 audits)**        |            **`0`**             |        `0`        |
| **`axe-core` Serious/Critical Violations — Live Light Toggle (15 audits)** |            **`0`**             |        `0`        |
| **`axe-core` Serious/Critical Violations — Live Dark Toggle (15 audits)**  |            **`0`**             |        `0`        |

### Audited Screens (17 Routes × 6 Viewports)

- **Landing & Satellite Pages:** `/`, `/pricing`, `/docs`, `/security`, `/status`, `/changelog`
- **Auth & OAuth:** `/app/login`, `/app/oauth/mcp/consent`
- **Console & 3-Pane Room Studio:** `/app/hub`, `/app/rooms/:roomId`, `/app/packs`, `/app/design-system`, `Cmd+K` Command Palette
- **V7 Studio:** `/app/login` (V7), `/app/rooms/:roomId` (V7)
- **Platform Admin:** `/` (`@ai-company/admin`)
- **System Fallback:** `/offline.html`

---

## 5. Independent Visual & Accessibility Review & 100% Remediation

An independent read-only review subagent audited the full `git diff`, forbidden-path constraints, color-literal scan, `audit-summary.json`, and 15 Dark Mode PNG screenshots (`375px` through `1440px`), reporting **`0 HIGH` / `4 MED` / `5 LOW`**. All 9 findings were fixed and re-verified:

1. **`MED` — Admin `AccessGate` toggle vertical offset (`apps/admin/src/styles.css`):** Narrowed `.gate button { margin-top: 22px; }` to `.gate section button` and added `.gateHead .themeToggle { margin-top: 0; }`.
2. **`MED` — Mobile landing `ThemeToggle` stretched to 44px height (`apps/web/src/landing/v8.css`):** Added `.v8-landing .k-theme-toggle { min-height: 34px; }` outside the `768px` media query; verified crisp pill geometry in `landing-home-dark-375.png`.
3. **`MED` — CRDT awareness cursor dots using static light hexes (`apps/web/src/console/W3CollabPage.tsx`):** Mapped `COLLAB_CURSOR_PALETTE` and `resolveCollabCursorColor()` (including incoming API light/dark hexes) to theme-reactive CSS variables (`var(--k-accent)`, `var(--k-agent-*)`, `var(--k-cyan-text)`, etc.) while keeping the wire payload hex compatible.
4. **`MED` — Standalone `offline.html` `<meta name="theme-color">` remaining `#f6f8fc` in dark mode (`apps/web/public/offline.html`):** Moved the zero-hex inline `<script>` right after `<style>` in `<head>` and dynamically synced `meta[name="theme-color"]` from `getComputedStyle(document.documentElement).getPropertyValue("--off-bg").trim()` (`#070b14`). Verified by Playwright assertion across all 6 viewports.
5. **`LOW` — Shortcut key-repeat flashing & `localStorage.clear()` cross-tab sync (`packages/ui/src/theme.ts`):** Added `if (event.repeat) return;` to `subscribeThemeShortcut` and handled `event.key === null` in `subscribeThemeStorage`; added regression assertions to `v9-dark-theme.test.ts`.
6. **`LOW` — Hardcoded `duration-[180ms]` bypassing reduced motion (`apps/web/src/shared/theme.tsx`):** Switched all transitions to `duration-[var(--k-motion)] motion-reduce:transition-none`.
7. **`LOW` — Missing clickable `ThemeToggle` on `/app/oauth/mcp/consent` (`apps/web/src/console/ConsoleRoutes.tsx`):** Wrapped `oauth/mcp/consent` and `device` routes in `StandaloneThemeShell` with top-right `<ThemeToggle compact />` (zero edits to `McpOAuthConsentPage.tsx`); verified in `console-mcp-consent-dark-1440.png`, `console-mcp-consent-dark-390.png`, and live toggle audit `15/15`.
8. **`LOW` — Low internal contrast on upper K-wing in V7 Studio login convergence emblem (`apps/web/src/v7/Studio.tsx`):** Aligned `StudioConvergenceGraphic` center emblem with `KumiroLogoMark` cobalt gradient (`tokens.cobaltBright -> cobalt -> cobaltDeep`) + `tokens.white` & `tokens.cyanGlow/cyanIce` limbs; verified in `console-v7-login-dark-1440.png`.
9. **`LOW` — Duplicate `@media (max-width: 600px)` header rules (`apps/admin/src/styles.css`):** Merged into one clean non-shadowed responsive block.

---

## 6. Final Verification Gates (Post-Fix)

| Gate                                       | Command                                                                                                                                              |        Result        | Notes                                                                                                                                                                                                                                                                           |
| :----------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Formatting**                             | `pnpm format:write && pnpm format`                                                                                                                   |       **PASS**       | All files conform cleanly to Prettier                                                                                                                                                                                                                                           |
| **Frontend/UI/Brand/Script Lint**          | `pnpm exec eslint apps/web apps/admin apps/landing packages/ui packages/brand scripts/capture-v9-dark-screens.mjs`                                   |       **PASS**       | `0` errors, `0` warnings across all touched & frontend packages                                                                                                                                                                                                                 |
| **Workspace Lint (`pnpm lint`)**           | `pnpm lint`                                                                                                                                          |   **0 UI errors**    | 9 pre-existing untouched backend errors from base `2c6e2cd` in `apps/api/src/v9-starter-agent.ts:921`, `apps/api/src/w3-crdt-collab.ts:857,1212`, `durable-objects/agent/src/agent-do.ts:1446-1448`, `durable-objects/room/src/room-do.ts:2473-2475` (out of scope, untouched)  |
| **Frontend/UI/Brand Typecheck**            | `pnpm --filter @ai-company/web --filter @ai-company/admin --filter @ai-company/landing --filter @ai-company/ui --filter @ai-company/brand typecheck` |       **PASS**       | `0` TypeScript errors                                                                                                                                                                                                                                                           |
| **Workspace Typecheck (`pnpm typecheck`)** | `pnpm typecheck`                                                                                                                                     |    **16/17 PASS**    | All frontend, packages, and durable objects pass; 2 pre-existing untouched backend errors from base `2c6e2cd` in `apps/api/src/v9-starter-agent.ts:961,975` (`TS2345`, out of scope, untouched)                                                                                 |
| **Full Workspace Test Suite**              | `TMPDIR=/private/tmp pnpm test`                                                                                                                      |   **PASS (100%)**    | Exit `0` across all 17 workspace projects (`@ai-company/web` `23/23` files / `146/146` tests including `r15-light-theme.test.ts` `3/3`, `v9-brand-overhaul.test.ts` `5/5`, `v9-dark-theme.test.ts` `4/4`; `@ai-company/admin` `21/21`), Node script tests, and Python SDK tests |
| **Operator Security Suite**                | `TMPDIR=/private/tmp pnpm test:operator`                                                                                                             | **PASS (`379/379`)** | `0` fail, `0` skipped                                                                                                                                                                                                                                                           |
| **3-App Production Builds**                | `pnpm --filter @ai-company/landing build && pnpm --filter @ai-company/web build && pnpm --filter @ai-company/admin build`                            |       **PASS**       | All 3 production bundles built cleanly                                                                                                                                                                                                                                          |
| **Bundle Budget**                          | `node scripts/check-bundle-budget.mjs`                                                                                                               |       **PASS**       | `landing`: `191,363 / 204,800 B` gzip (`+13,437 B` headroom); `web`: `252,391 / 358,400 B` gzip (`+106,009 B` headroom)                                                                                                                                                         |
| **6-Viewport Dark + Toggle + `axe-core`**  | `node scripts/capture-v9-dark-screens.mjs`                                                                                                           |       **PASS**       | `102/102` dark audits, `15/15` live toggle audits, `37` PNGs, `0` serious/critical `axe-core` violations in Light & Dark                                                                                                                                                        |
