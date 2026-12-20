# Kumiro V9 Design System — "Precision Optical Tech-SaaS"

**Version:** `9.6` (Dual-Theme: Optical Alabaster Light & Optical Obsidian Dark + V9-UI-6 Commercial Studios)  
**Canonical Token Sources:** `packages/brand/src/tokens.css`, `packages/brand/src/tokens.ts`  
**Contract Compliance:** Default `color-scheme: light` (`:root`) with explicit opt-in `:root[data-theme="dark"]` (`color-scheme: dark`), zero hardcoded color literals outside `packages/brand/src/tokens.{css,ts}`, zero `prefers-color-scheme: dark` media overrides, WCAG 2.1 AA (`>= 4.5:1` text, `>= 3.0:1` UI borders/focus) on both Light and Dark surfaces, `relativeLuminance > 0.88` on Light canvas and `< 0.05` on Dark canvas.

---

## 1. Brand Identity: "Kumiro Convergence Prism"

### 1.1. Symbol Architecture (`packages/brand/assets/icon.svg`, `64×64` optical grid)

The V9 Kumiro emblem replaces the legacy rounded square + stick `K` + disconnected orange dot with a **geometric Convergence Prism / Orchestration Core**:

- **Outer Container:** Precision architectural squircle (`rx="16"`) in deep-to-electric cobalt (`#2335C2 -> #2E44E6 -> #4338CA`) with subtle optical prism refraction highlight along the top-left bevel.
- **Inner Convergence Geometry:** Three faceted directional vectors (representing independent multi-vendor agents — Claude, Codex, Gemini, MCP/A2A) converging cleanly into a central **octagonal/diamond deterministic core** while forming an unmistakable architectural **`K` monogram** in negative/positive optical balance:
  - Left vertical **Anchor Spine** (`pure white #FFFFFF`): deterministic room sequence (`seq`) & audit ledger.
  - Upper-right **Inbound Prism Wing** (`specular ice-cyan #67E8F9 -> #E0F2FE`): concurrent agent telemetry converging into the room.
  - Lower-right **Outbound Execution Wing** (`pure white #FFFFFF`): human-approved verified artifact/PR output.
  - Center **Deterministic Lock Node** (`#06B6D4` / `#FFFFFF` specular core): atomic path lease & SHA-256 verification core.
- **Legibility:** Tested crisp from `16×16` favicon through `512×512` PWA icon, plus high-contrast `monochrome.svg` for dark/ink-only embossing.

### 1.2. Pure Vector Wordmark (`wordmark.svg` & `lockup.svg`)

- **Zero `<text>` tags:** Every glyph in `K u m i r o` is constructed from calibrated geometric `<path>` Bézier curves with optical kerning, vertical stem alignment, and clean terminal cuts, guaranteeing identical rendering across macOS, Windows, Linux, iOS, Android, and headless OG image rasterizers.

### 1.3. Custom 24+ Kumiro Vector Icon Suite (`apps/web/src/shared/kumiro-icons.tsx`)

All proprietary icons adhere to a `24×24` optical grid, `1.75px` primary precision stroke (`strokeLinecap="round"`, `strokeLinejoin="round"`), and a secondary duotone optical tint layer (`currentColor` at `12%–18%` opacity or CSS variable accents — **zero hardcoded hex values**):

- **Core Orchestration (10 icons):** `ConvergenceRoomIcon`, `OrchestratorNodeIcon`, `DeterministicLeaseIcon`, `CrdtLiveStageIcon`, `GlassBoxThoughtIcon`, `ZeroTrustHitlIcon`, `FinOpsBreakerIcon`, `CloudWorktreeIcon`, `MerkleAuditIcon`, `SequenceStreamIcon`.
- **Protocol Badges (6 icons):** `ProtocolMcpIcon`, `ProtocolA2aIcon`, `ProtocolAcpIcon`, `ProtocolWebhookIcon`, `ProtocolCloudRunnerIcon`, `ProtocolLocalBridgeIcon`.
- **8 Industry Pack Emblems:** `PackDevIcon`, `PackCreatorIcon`, `PackAgencyIcon`, `PackCommerceIcon`, `PackOpsIcon`, `PackSupportIcon`, `PackFinanceIcon`, `PackResearchIcon`.
- **System & Architectural Graphics:** Technical vector scene replacing clipart `print.svg` and clean vector dispatch emblem replacing `plane.svg`.

---

## 2. Optical Alabaster & Electric Cobalt Color Architecture

Every color token below is mathematically verified for WCAG 2.1 AA contrast and light-surface luminance:

### 2.1. Surfaces & Elevation (3-Tier Light Depth)

| Token               | Hex / Value                 | Luminance / Role                                                                                          |
| :------------------ | :-------------------------- | :-------------------------------------------------------------------------------------------------------- |
| `--k-bg`            | `#F6F8FC`                   | `L = 0.9376` — Optical Cool Alabaster base canvas (Landing, Console stream, Admin body)                   |
| `--k-bg-rail`       | `#EEF2F8`                   | `L = 0.8846` — Precision Cool Slate left navigation rail & secondary chrome                               |
| `--k-bg-elevated`   | `#F0F4FA`                   | `L = 0.9013` — Recessed architectural panels, code blocks, table headers, inset wells                     |
| `--k-bg-tonal`      | `#E8EEF7`                   | Hover wells, progress tracks, quiet pill fills                                                            |
| `--k-surface`       | `#FFFFFF`                   | `L = 1.0000` — Pure Specular White cards, modals, drawers, Contextual Stage, active inputs                |
| `--k-surface-glass` | `rgba(255, 255, 255, 0.86)` | Translucent floating chips & frosted sticky headers                                                       |
| `--k-header-bg`     | `rgba(246, 248, 252, 0.88)` | Frosted top navigation bar (`backdrop-filter: blur(16px)`)                                                |
| `--k-border`        | `#DCE3EE`                   | 1px architectural structural hairline                                                                     |
| `--k-border-strong` | `#64748B`                   | Control borders (`4.31:1` on elevated, `4.48:1` on bg, `4.76:1` on surface — passes WCAG 1.4.11 `>= 3:1`) |

### 2.2. Typography Ink (3-Tier Obsidian Slate)

| Token                | Hex       | On `#F6F8FC` (`--k-bg`) | On `#FFFFFF` (`--k-surface`) | On `#F0F4FA` (`--k-bg-elevated`) |
| :------------------- | :-------- | :---------------------: | :--------------------------: | :------------------------------: |
| `--k-text`           | `#090D1A` |     `18.22:1` (AAA)     |       `19.37:1` (AAA)        |         `17.55:1` (AAA)          |
| `--k-text-secondary` | `#334155` |     `9.74:1` (AAA)      |       `10.35:1` (AAA)        |          `9.38:1` (AAA)          |
| `--k-text-muted`     | `#475569` |     `7.13:1` (AAA)      |        `7.58:1` (AAA)        |          `6.87:1` (AA+)          |

### 2.3. Commercial Brand Accents & Semantic Status

| Token               | Hex       | Contrast Verified                                             | Purpose                                                                                    |
| :------------------ | :-------- | :------------------------------------------------------------ | :----------------------------------------------------------------------------------------- |
| `--k-accent`        | `#2E44E6` | `6.40:1` on bg / `6.81:1` on white & with white fg            | Primary Electric Cobalt-Indigo CTA, active states, links                                   |
| `--k-accent-hover`  | `#2335C2` | `8.72:1` with white fg                                        | Primary button hover & active pressed state                                                |
| `--k-accent-soft`   | `#EDF1FF` | —                                                             | Tinted cobalt pill/active rail fill                                                        |
| `--k-accent-border` | `#6374F5` | —                                                             | Highlighted card/badge border                                                              |
| `--k-cyan`          | `#0369A1` | `5.93:1` on white / `5.36:1` on `#E6F6FE`                     | Optical Prism Cyan text/telemetry accent (bright prism `#06B6D4` for graphic strokes/dots) |
| `--k-violet`        | `#5B21B6` | `8.98:1` on white / `7.95:1` on `#F3EFFE`                     | Prism Violet agent orchestration & MCP accents                                             |
| `--k-success`       | `#047857` | `5.48:1` on white / `4.94:1` on `#E6F7F0`                     | Operational health, CI green, approved gates                                               |
| `--k-warning`       | `#92400E` | `7.09:1` on white / `6.56:1` on `#FEF5E7`                     | Pending HITL review, lease expiry, budget threshold                                        |
| `--k-danger`        | `#BE123C` | `6.29:1` on white / `5.52:1` on `#FEECEF` / `6.29:1` white fg | Circuit breaker tripped, destructive gates, errors                                         |
| `--k-info`          | `#1D4ED8` | `6.70:1` on white / `5.95:1` on `#EAF2FF`                     | Informational status & protocol badges                                                     |

### 2.4. Vendor Agent Identity Palette (Light-Safe High Contrast)

| Agent                 | `--k-agent-*`                     | `--k-agent-*-soft` |
| :-------------------- | :-------------------------------- | :----------------- |
| Claude / Anthropic    | `#B45309` (Warm Terracotta Amber) | `#FEF3E6`          |
| Codex / OpenAI        | `#047857` (Precision Emerald)     | `#E6F7F0`          |
| Gemini / Google       | `#1D4ED8` (Optical Cobalt Blue)   | `#EAF2FF`          |
| Cursor                | `#2E44E6` (Electric Indigo)       | `#EDF1FF`          |
| GitHub Copilot / Grok | `#1E293B` (Deep Carbon Slate)     | `#EDF1F7`          |
| Windsurf / Kimi       | `#0F766E` (Deep Optical Teal)     | `#E6F7F5`          |
| Custom MCP / A2A      | `#5B21B6` (Prism Violet)          | `#F3EFFE`          |

---

## 3. Typography, Grid, Elevation & Motion Specification

- **Display Font:** `"Space Grotesk", "Geist Variable", sans-serif` — tight tracking (`-0.035em` to `-0.045em`), balanced wrapping (`text-wrap: balance`).
- **UI & Body Font:** `"Geist Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif` — crisp across EN, VI (full diacritics), and JA.
- **Technical / Telemetry Font:** `"Geist Mono Variable", ui-monospace, monospace` — used for `seq #`, `SHA-256`, lease globs, CLI commands, pricing numerals, and eyebrow markers.
- **Optical Coordinate Grid:** Subtle `32px` hairline matrix (`rgba(9, 13, 26, 0.045)`) masked radially in Hero and architectural callout zones.
- **Multi-Layer Specular Shadows:**
  - `--k-shadow-xs`: `0 1px 2px rgba(9, 13, 26, 0.04), inset 0 1px 0 rgba(255, 255, 255, 0.8)`
  - `--k-shadow`: `0 2px 6px rgba(9, 13, 26, 0.05), 0 8px 20px -4px rgba(46, 68, 230, 0.14)`
  - `--k-shadow-card`: `0 1px 2px rgba(9, 13, 26, 0.04), 0 10px 28px -8px rgba(9, 13, 26, 0.08)`
  - `--k-shadow-modal`: `0 20px 56px -12px rgba(9, 13, 26, 0.22), 0 0 0 1px rgba(9, 13, 26, 0.06)`
- **Motion Physics:** `--k-ease-out: cubic-bezier(0.22, 1, 0.36, 1)`, `--k-motion-fast: 140ms`, `--k-motion: 180ms`, `--k-motion-slow: 280ms`, collapsing automatically to `0ms` under `prefers-reduced-motion: reduce`.

---

## 4. Console & Mobile Architecture Specification

1. **5 Core Hubs + Live Room Tree (`ConsoleLayout`):**
   - `Inbox` (`/app/overview`, `/app/hub`, `/app/approvals`)
   - `Rooms` (collapsible live room tree with status dots & `+ New Room`)
   - `Agents & Connectors` (`/app/agents`, `/app/runtime`, `/app/directory`, `/app/integrations`)
   - `Packs & Marketplace` (`/app/packs`, `/app/marketplace`)
   - `Workspace` (`/app/tasks`, `/app/prs`, `/app/collab`, `/app/audit`, `/app/billing`, `/app/commercial`, `/app/settings`, `/app/design-system`)
   - All existing URLs remain 100% intact and navigable; grouped sub-hub strips allow instant lateral switching inside each hub.
2. **Adaptive 3-Pane Commercial Room Studio:**
   - **Compact 48px Header:** Room title, live agent presence pills (`AgentBadgeAvatar`), `Focus / Operator Mode` toggle, compact budget/status telemetry, `+ Connect Agent`, and Contextual Stage toggle.
   - **Center Activity Stream:** Redesigned `RoomEventCard` with vendor `AgentBadgeAvatar`, collapsible Glass-Box thought/tool trace drawer, `LEASED` path chips, inline diff hunks, HITL approval actions, and `@agent` / `/` command composer.
   - **Resizable Right Contextual Stage:** Drag handle (`role="separator"`), tabbed inspector (`Tasks`, `DAG`, `Leases`, `Memory`, `Agents`), plus clean `+ New` Drawer/Modal creation across W3/W4/W5/W7/Tasks/PRs pages.
3. **Mobile-First PWA (`375px–430px`):**
   - Single `48px` compact header, `56px` thumb-zone bottom navigation bar across the 5 Core Hubs, swipeable/toggleable Bottom Sheet for Contextual Stage, and `0px` horizontal overflow everywhere.

---

## 5. Dual-Theme Architecture: Optical Obsidian & Luminous Cobalt Dark Mode (`V9-UI-5`)

Kumiro V9 ships parallel **Optical Alabaster (Light)** and **Optical Obsidian (Dark)** themes with instant, zero-FOUC switching synchronized across Landing, Satellite Docs/Pricing/Status/Security pages, Console, Auth/Onboarding/Checkout, V7 Studio, Offline fallback, and Platform Admin.

### 5.1. Activation, Persistence & Zero-FOUC Hydration

- **Explicit Attribute Contract:** Light remains the static HTML default (`<meta name="color-scheme" content="light">`, `<meta name="theme-color" content="#f6f8fc">`, `:root { color-scheme: light; }`). Dark Mode activates strictly via `:root[data-theme="dark"] { color-scheme: dark; ... }` — never via `prefers-color-scheme: dark` or `class="dark"`.
- **Zero-FOUC Inline Bootstrap:** `apps/web/index.html`, `apps/admin/index.html`, and `apps/web/public/offline.html` embed a zero-hex inline `<head>` script reading `localStorage.getItem("kumiro:theme")`; when `"dark"`, it sets `data-theme="dark"` and updates `meta[name="color-scheme"]` before first paint.
- **Shared Runtime Engine (`packages/ui/src/theme.ts` + `apps/web/src/shared/theme.tsx`):**
  - Persists `"light" | "dark"` under `kumiro:theme` in `localStorage`.
  - Synchronizes across open browser tabs via the `storage` event.
  - Updates `data-theme`, `meta[name="color-scheme"]`, and `meta[name="theme-color"]` (sourced exclusively from `themes.light.bg` / `themes.dark.bg` in `@ai-company/brand`).
  - Supports global `Alt+Shift+T` shortcut (ignoring form inputs) and `"Toggle Dark / Light Theme"` inside the Console `Cmd+K` Command Palette.
  - `<ThemeToggle />` renders a 180ms optical Sun/Moon capsule with `aria-pressed`, localized EN/VI/JA `aria-label` + shortcut tooltip, and `translate="no"` protection across Landing headers (desktop + mobile), Console topbar + rail footer + user menu, Auth/Login/Callback/Onboarding/Checkout headers, V7 Studio header, Design System page, and Platform Admin header + access gate.

### 5.2. Optical Obsidian Dark Surface & Elevation Hierarchy

| Token               | Hex / Value                 | Luminance / Role                                                                                          |
| :------------------ | :-------------------------- | :-------------------------------------------------------------------------------------------------------- |
| `--k-bg`            | `#070B14`                   | `L = 0.00335` (`< 0.05`) — Deep Optical Obsidian base canvas                                              |
| `--k-bg-rail`       | `#050810`                   | Recessed Obsidian left navigation rail & secondary chrome                                                 |
| `--k-bg-warm`       | `#0A0F1D`                   | Subtle atmospheric optical band canvas                                                                    |
| `--k-bg-tonal`      | `#10182B`                   | Quiet progress tracks & tonal pill fills                                                                  |
| `--k-surface`       | `#0D1322`                   | Primary card, panel, modal, and Contextual Stage surface                                                  |
| `--k-surface-warm`  | `#101729`                   | Soft warm-obsidian alternate card / row tint                                                              |
| `--k-bg-elevated`   | `#151F35`                   | Inputs, code blocks, table headers, popovers, inset wells                                                 |
| `--k-surface-glass` | `rgba(13, 19, 34, 0.84)`    | Frosted floating chips & navigation pills                                                                 |
| `--k-header-bg`     | `rgba(7, 11, 20, 0.86)`     | Translucent sticky top navigation bar (`backdrop-filter: blur(16px)`)                                     |
| `--k-specular-top`  | `rgba(255, 255, 255, 0.07)` | Micro-specular top-edge rim highlight on elevated obsidian cards                                          |
| `--k-border`        | `#1E293B`                   | Structural 1px obsidian hairline                                                                          |
| `--k-border-subtle` | `#162032`                   | Quiet internal divider                                                                                    |
| `--k-border-strong` | `#64748B`                   | Control borders (`4.14:1` on bg, `3.89:1` on surface, `3.45:1` on elevated — passes WCAG 1.4.11 `>= 3:1`) |

### 5.3. Dark Ink, Luminous Accents & Semantic Status (WCAG 2.1 AA Verified)

| Token                | Hex       | Contrast Verified                                                           | Purpose                                                       |
| :------------------- | :-------- | :-------------------------------------------------------------------------- | :------------------------------------------------------------ |
| `--k-text`           | `#F8FAFC` | `18.81:1` on bg / `17.71:1` on surface / `15.69:1` on elevated              | Primary luminous ink & `KumiroWordmark` glyph stroke          |
| `--k-text-secondary` | `#CBD5E1` | `13.26:1` on bg / `12.48:1` on surface / `11.06:1` on elevated              | Secondary body copy & navigation labels                       |
| `--k-text-muted`     | `#94A3B8` | `7.68:1` on bg / `7.23:1` on surface / `6.40:1` on elevated                 | Metadata, timestamps, telemetry eyebrows                      |
| `--k-accent`         | `#818CF8` | `6.60:1` on bg / `6.21:1` on surface / `5.25:1` on `#17204A` (`6.71:1` fg)  | Luminous Electric Cobalt-Indigo CTAs, focus rings, active tab |
| `--k-accent-hover`   | `#A5B4FC` | `10.05:1` with `--k-accent-fg` (`#050810`)                                  | Primary CTA hover state & hero gradient highlight             |
| `--k-cyan-text`      | `#38BDF8` | `8.65:1` on surface / `7.10:1` on `#08283D`                                 | Optical Prism Cyan telemetry & lease indicators               |
| `--k-violet`         | `#C4B5FD` | `10.04:1` on surface / `9.02:1` on `#221545`                                | Orchestration & MCP highlights                                |
| `--k-success`        | `#34D399` | `9.64:1` on surface / `8.21:1` on `#06281E`                                 | Operational health, CI green, approved gates                  |
| `--k-warning`        | `#FBBF24` | `11.10:1` on surface / `9.93:1` on `#2A1C05`                                | Pending HITL approvals & budget warnings                      |
| `--k-danger`         | `#FB7185` | `6.88:1` on surface / `6.69:1` on `#2D0A16` / `7.44:1` with `--k-accent-fg` | Circuit breaker tripped, errors, destructive actions          |
| `--k-info`           | `#60A5FA` | `7.29:1` on surface / `6.11:1` on `#0F2347`                                 | Informational badges & system telemetry                       |

### 5.4. Dark-Safe Vendor Agent Identity Palette

All `<AgentBadgeAvatar />` badges reference CSS variables (`var(--k-agent-*)` / `var(--k-agent-*-soft)`), ensuring seamless transition between Light and Dark Mode with `>= 5.25:1` badge contrast:

| Agent                 | `--k-agent-*` (Dark) | `--k-agent-*-soft` (Dark) | Contrast  |
| :-------------------- | :------------------- | :------------------------ | :-------: |
| Claude / Anthropic    | `#FBBF24`            | `#2A1C05`                 | `9.93:1`  |
| Codex / OpenAI        | `#34D399`            | `#06281E`                 | `8.21:1`  |
| Gemini / Google       | `#60A5FA`            | `#0F2347`                 | `6.11:1`  |
| Cursor                | `#818CF8`            | `#17204A`                 | `5.25:1`  |
| GitHub Copilot / Grok | `#E2E8F0`            | `#1E293B`                 | `11.87:1` |
| Windsurf / Kimi       | `#2DD4BF`            | `#062A29`                 | `8.23:1`  |
| Custom MCP / A2A      | `#C4B5FD`            | `#221545`                 | `9.02:1`  |

---

## 6. Commercial Studios, Public Replay & Control Plane v2 (`V9-UI-6`)

`V9-UI-6` extends the Dual-Theme Optical Alabaster / Optical Obsidian design system across four high-value commercial surfaces while keeping `0` hardcoded color literals outside `packages/brand/src/tokens.{css,ts}` and preserving strict `React.lazy` initial-bundle budgets (`landing <= 204,800 B` gzip, `web <= 358,400 B` gzip):

### 6.1. Smart Room Studio Composer & Progressive Disclosure (`Focus Mode` vs `Operator Mode`)

- **Structured `/` Command Builder (`RoomComposerMenus.tsx`):** Typing `/` at the start of the composer (or clicking `>_ /command`) opens an accessible floating command palette (`role="listbox"`) covering `/assign`, `/handoff`, `/plan`, `/doc`, `/remember`, `/budget`, and `/worktree` with `ArrowUp`/`ArrowDown` navigation, `Enter`/`Tab` structured template insertion, and `Esc` dismissal.
- **Live `@agent` Mention Picker (`RoomComposerMenus.tsx`):** Typing `@` (or clicking `@agent`) opens a presence-aware agent directory displaying `<AgentBadgeAvatar />`, live status indicators (`online` / `busy` / `offline`), and member roles.
- **Progressive Disclosure (`room-mode.ts`, `localStorage["kumiro:room-mode"]`):**
  - Toggleable via the compact Room Header switch, global `Alt+Shift+O` shortcut, or `Cmd+K` Command Palette (`Switch to Operator Mode` / `Switch to Focus Mode`), synchronized across browser tabs.
  - **`Focus Mode` (Default):** Decluttered collaboration stream optimized for product, design, and operations users — keeps messages, structured tasks, and HITL approval gates prominent while hiding low-level sequence/digest telemetry.
  - **`Operator Mode`:** Reveals `seq #`, server-emitted short `sha256:` digests, atomic lease globs & TTL telemetry, and auto-expands Glass-Box trace drawers.

### 6.2. Zero-Trust, Passkeys, 4-Tier ABAC Simulator, FinOps & OTel Trace Studio (`/app/v9-control`)

Lazy-loaded via `React.lazy` (`apps/web/src/console/V9ControlCenterPage.tsx`) and backed by typed REST client `apps/web/src/api/v9.ts` with graceful `404 FEATURE_DISABLED` commercial preview cards and explicit error/retry states for transient failures:

1. **Tab 1 — Passkeys & FIDO2 Transaction Step-Up (`/orgs/:orgId/security/webauthn/*`):** Enrolls hardware/platform passkeys via `navigator.credentials.create` (supporting both camelCase WebAuthn JSON and live snake_case options + COSE `-7`/`-8`/`-257` algorithms), revokes keys, and updates `require_for_merge`, `require_for_risky_approval`, and `require_for_critical_spend_cents`.
2. **Tab 2 — 4-Tier ABAC Policy & Blast-Radius Simulator (`/orgs/:orgId/policies/*`):** Visual composer (`FORBID > ESCALATE_HITL > PERMIT`, `SHADOW_ENFORCE` vs `ENFORCE`), `Agent Capability Sandbox` (`max_data_classification`, `allowed_mcp_tools`, `allowed_repo_path_globs`, `egress_domain_allowlist`, `max_spend_microcents_per_turn`) with explicit `Save Sandbox`, and a **"Run 10,000-Event Dry-Run Simulation"** visualizer comparing `allow_to_deny`, `deny_to_allow`, `escalate_hitl_count`, `unchanged_count`, and `top_affected_actions`.
3. **Tab 3 — FinOps Microcent Router, Circuit-Breaker & KMS Envelope v2:** Department budget ledgers in microcents (`1 USD = 100,000,000 µ¢`) with `70%` / `90%` model auto-downgrade threshold markers, EWMA & 6-Turn Loop Circuit-Breaker one-click resets, and Per-Org KMS DEK (`enc:v2:`) 90-day rotation controls.
4. **Tab 4 — OTel GenAI Trace Flamegraph, Rubric Eval Gate & 2-Way Ecosystem:** Interactive `gen_ai.*` waterfall flamegraph with per-span latency (`ms`), token counts, microcent cost, and attribute inspection; Rubric Eval Gate scorecards; Remote OAuth 2.1 PKCE/DPoP MCP Tool Routers; and an interactive 2-Way Figma Spatial Pin canvas linked to Linear issue keys.

### 6.3. Public Room Replay & Viral PLG `1-Click Fork Pack` (`/replay/:slug` & `/app/replays/:slug`)

- Lazy-loaded via `React.lazy` (`apps/web/src/replay/RoomReplayPage.tsx`) on both the public Landing surface and inside Console (automatically omitting nested `<main>` landmarks when embedded in Console).
- Calls `GET /v1/public/replays/:slug`, rendering honest `"Replay not found or private"` states for unknown slugs and explicit `"Interactive Architecture Preview"` labeling only for `architecture-preview` or in-console feature-flag fallback (zero fabricated customer data).
- Includes step-by-step playback (`Play`/`Pause`, `1x`/`2x`), timeline scrubbing, `All` / `Agent` / `Diff` / `Approval` filtering, conditional `DLP Scrubbed & SHA-256 Verified` vs `Unscrubbed Replay` cryptographic badges, `<ThemeToggle compact />`, and **`1-Click Fork Pack to Workspace`** (`POST /orgs/:orgId/replays/:slug/fork`).

### 6.4. Platform Admin Control Plane v2 (`apps/admin/src/ControlPlaneV2.tsx`)

Accessible at `/control-plane` under Platform Admin (`adminApi` hitting `/admin/v2/*`, with graceful `404` degradation when `V9_DPOP_MERKLE_ADMIN2_ENABLED=0` and full Light + Dark token parity):

1. **Status, Incidents & Email Outbox (`GET /admin/v2/status-outbox`)**
2. **DLQ Inspector & Throttled Bulk Replay (`GET /admin/v2/dlq`, `POST /admin/v2/dlq/replay-batch`)**
3. **Noisy-Neighbor Leaderboard & 1-Click Surgical Throttle (`GET /admin/v2/noisy-neighbors`, `POST /admin/v2/tenants/:orgId/throttle`)**
4. **RFC 9162 Merkle Audit & Hash-Chain Verifier (`GET /admin/v2/orgs/:orgId/merkle-verify`)**
5. **Dual-Control Break-Glass (`GET /admin/v2/break-glass`, `POST .../request`, `POST .../:id/countersign`)** enforcing two independent Platform Admins, live 15-minute TTL countdowns, and automatic tamper-evident customer audit receipts.
