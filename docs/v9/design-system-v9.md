# Kumiro V9 Design System — "Precision Optical Tech-SaaS"

**Version:** `9.0`  
**Canonical Token Sources:** `packages/brand/src/tokens.css`, `packages/brand/src/tokens.ts`  
**Contract Compliance:** Strictly `color-scheme: light`, zero hardcoded color literals outside `packages/brand/src/tokens.{css,ts}`, WCAG 2.1 AA (`>= 4.5:1` text, `>= 3.0:1` UI borders/focus), `relativeLuminance > 0.88` on light backdrops.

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
