# Kumiro V10 "Hyperion" Commercial SaaS UI — Track B4 Self-Check & Audit Report

- **Branch:** `v10/neon-hyperion-ui`
- **Track:** B4 — Commercial SaaS UI, `-50%` Initial JS Bundle Cut & Unified Studios
- **Generated:** 2026-12-16
- **Design System Guardrails:** Dual-Theme (`Optical Alabaster Light <-> Optical Obsidian Dark`), zero hardcoded hex/rgb/hsl color literals outside `packages/brand/src/tokens.{css,ts}`, `translate="no"` on landing & console, locked public pricing (`Free $0`, `Pro $8/mo` / `$80/yr`, `Team $20/seat/mo` / `$200/seat/yr`, 14-day trial, 100% 14-day refund, Dodo Payments).

---

## 1. Initial JS Bundle Gzip Cut (Verified via `node scripts/check-bundle-budget.mjs`)

| Surface                             |  Baseline Initial JS Gzip |  V10 Hyperion Initial JS Gzip |                  Reduction |                  Target Budget |  Status  |
| :---------------------------------- | ------------------------: | ----------------------------: | -------------------------: | -----------------------------: | :------: |
| **Landing** (`@ai-company/landing`) | `193,065 B` (`188.54 KB`) | **`105,980 B` (`103.50 KB`)** |  **`-45.1%`** (`-87.1 KB`) |                     `< 115 KB` | **PASS** |
| **Console** (`@ai-company/web`)     | `260,468 B` (`254.36 KB`) | **`129,006 B` (`125.98 KB`)** | **`-50.5%`** (`-131.5 KB`) |                     `< 145 KB` | **PASS** |
| **Admin** (`@ai-company/admin`)     |   `95,416 B` (`93.18 KB`) |   **`76,042 B` (`74.26 KB`)** |  **`-20.3%`** (`-19.4 KB`) | Lazy split behind `AccessGate` | **PASS** |

### Key Architectural Splits Verified in Production `dist/assets/`

- `apps/web/src/shared/error-bus.ts` (zero-React, zero-motion): dropped `index-*.js` entry from `58.7 KB` / `59.7 KB` gz to **`1.49 KB` gz**.
- `apps/web/src/shared/motion/dom-features.ts` + `MotionLazyBoundary.tsx`: moved `motion/react` (`domAnimation`, **`23.0 KB` gz**) completely off the initial entry path; CSS-powered `Reveal` & `PageTransition` honor `prefers-reduced-motion`.
- `apps/web/src/shared/motion/AgentState.tsx`: replaced `lottie_light` + JSON animations with lightweight SVG/CSS animations (**`1.19 KB` gz**).
- `apps/web/src/console/ConsoleRoutes.tsx`: converted all 9 console pages (`AuthFlowPages`, `BillingAndSettingsPages`, `CheckoutPage`, `OnboardingPage`, `OverviewPage`, `McpOAuthConsentPage`, `PullRequestsAndGovernancePages`, `RoomPage`, `TasksAndAgentsPages`) to `React.lazy()` + `<Suspense>`.
- `apps/web/src/api/session-probe.ts` + `HomeBelowFold.tsx` + route-level `HomeRoute` lazy split in `LandingApp.tsx`.
- `apps/web/vite.config.ts` (`lazyI18nLocales` pre-plugin): splits `VI` (`6.32–7.97 KB` gz) and `JA` (`6.56–8.35 KB` gz) locale dictionaries into virtual lazy chunks while preserving 100% EN/VI/JA AST parity (`378` verified leaves).
- `apps/admin/src/App.tsx` + `AdminWorkspace.tsx` + `W7CommercialOpsPanel.tsx`: lazy-splits `AdminWorkspace` (`12.05 KB` gz), `ControlPlaneV2` (`7.20 KB` gz), and `W7CommercialOpsPanel` (`3.22 KB` gz) behind `AccessGate`.

---

## 2. Deliverables Implemented

1. **V10 Client API Layer (`apps/web/src/api/v10.ts` & `apps/web/src/api/v9.ts`):**
   - 1:1 Wire Contracts matching `KUMIRO_V10_HYPERION_MASTERPLAN.md` Section 3:
     - Swarms: `listSwarms`, `createSwarm`, `submitSwarmBranch`, `advanceSwarm`.
     - Time-Travel: `listCheckpoints`, `createCheckpoint`, `createRoomBranch`, `diffRoomBranch`, `mergeRoomBranch`.
     - Knowledge Graph v2: `queryKg`, `createKgNode`, `createKgEdge`, `resolveKgConflict`.
     - Live Domain Workflows: `importFountain`, `exportFountain`, `createPinTask`, `validateLocalizationIcu`.
     - Compliance, SIEM & Watchdog: `listComplianceBundles`, `generateComplianceBundle`, `verifyComplianceBundle`, `listSiemSinks`, `createSiemSink`, `deleteSiemSink`, `flushSiemSink`, `previewOcsfEvents`, `listWatchdogIncidents`, `runWatchdogScan`.
   - V9 additions (`apps/web/src/api/v9.ts`): `runRubricEval`, `publishPublicReplay`, `searchRoomMemory`.
2. **Omni-Bar `Cmd+K` / `Ctrl+K` v2 & Compact 5-Hub Sidebar (`ConsoleLayout.tsx` + `OmniBarSearch.ts`):**
   - Debounced async cross-room search across Rooms, Tasks, Artifacts & Docs, Memory FTS5, KG v2, and Agents.
   - 9 one-keystroke labeled quick actions (`Open V9/V10 Control Tab`, `Launch Swarm Run`, `Create Time-Travel Checkpoint`, `Simulate ABAC`, `Run Rubric Eval`, `Export Compliance Bundle`, `Publish Public Replay`, `Toggle Focus / Operator Mode`, `Switch Theme`).
   - 5 compact desktop hubs (`Inbox`, `Rooms + Live Tree`, `Agents & Protocols`, `Packs & Studio`, `Workspace & Governance`) with collapsible secondary subgroups persisted to `localStorage`.
3. **Unified Multi-Mode Contextual Stage (`RoomPage.tsx` + `RoomHyperionStage.tsx`):**
   - Desktop resizable stage up to `min(760px, 52vw)` persisted in `localStorage`.
   - Mobile swipe-to-dismiss bottom sheet (`onPointerDown` / `Move` / `Up`) at `375–430px` with single-instance mounting (`isDesktopViewport`) and `?stage=` URL sync.
   - 4 V10 modes: `Swarm & DAG` (real SVG DAG edges + 5-stage pipeline + microcent budget bars + `Advance`), `Time-Travel` (atomic CoW checkpoints + speculative branch + 4-plane diff + `Merge Selected Planes`), `Knowledge Graph` (node filtering + conflict resolution), and `Live Stage` (hunk diff Accept/Reject + 2-col `.fountain` & ms timeline + Spatial Pin `[x%, y%] -> Create Task` + ICU validation + `Run Rubric Eval` & `Publish Public Replay`).
4. **5th Control Center Tab (`V9ControlCenterPage.tsx` + `V10ComplianceWatchdogTab.tsx`):**
   - Bidirectional URL `?tab=webauthn|abac|finops|otel|compliance` sync.
   - Ed25519 + RFC 8785 JCS + RFC 9162 Merkle Compliance Bundle generator & verifier (`EU AI Act`, `SOC 2 Type II`, `ISO-42001`).
   - IP-Pinned OCSF v1.1 SIEM sinks (Datadog, Splunk HEC, Panther, R2 WORM) + JSON event preview.
   - Self-Healing Watchdog incidents table + `Run Chaos Fault Drill (Dry-Run)`.
5. **Interactive 5-Tab Dual-Theme Live Product Playground (`LiveRoomHeroShowcase.tsx` + `LandingLayout.tsx`):**
   - 5 live interactive tabs (`Swarm & Glass-Box`, `Time-Travel Branching`, `Zero-Trust Firewall & Passkey`, `FinOps Microcent & OTel`, `Public Replay & Compliance`) with in-frame Light/Dark theme toggle and `/replay/architecture-preview` CTA.
   - `translate="no"` and `notranslate` enforced on `v8-landing` shell.

---

## 3. Automated Quality Gates

- `pnpm format:write && pnpm format` — **PASS**
- `pnpm lint` (`eslint .`) — **PASS** (0 errors, 0 warnings)
- `pnpm --filter @ai-company/web typecheck` — **PASS**
- `pnpm --filter @ai-company/landing typecheck` — **PASS**
- `pnpm --filter @ai-company/admin typecheck` — **PASS**
- `TMPDIR=/private/tmp pnpm --filter @ai-company/web test` — **PASS** (`25/25` test files, `160/160` tests including new `v10-hyperion-ui.test.tsx`)
- `TMPDIR=/private/tmp pnpm --filter @ai-company/admin test` — **PASS** (`3/3` test files, `27/27` tests including new `admin-v10.test.tsx`)
- `node scripts/test-i18n-completeness.mjs` — **PASS** (EN/VI/JA 100% parity, 378 verified leaves)
- `node scripts/check-bundle-budget.mjs` — **PASS**

---

## 4. Playwright + `axe-core` Visual & Accessibility Audit (`scripts/capture-v10-screens.mjs`)

- **Matrix:** 7 surfaces × 6 viewports (`375, 390, 430, 768, 1280, 1440`) × 2 themes (`light`, `dark`) = **84 checks**
- **Result:** **`84 / 84 PASS`**
  - **Horizontal Overflow (`scrollWidth > viewport`):** **`0`**
  - **`axe-core` Serious / Critical Violations (WCAG 2.0/2.1/2.2 A & AA):** **`0`**
  - **Captured Retina Screenshots:** **`52`** saved under `docs/v10/ui-screens/` (machine summary: `docs/v10/ui-screens/audit-summary.json`)

### Defects Caught & Fixed During Visual + A11y Self-Inspection

1. **Mobile `?stage=` Deep-Link & Single-Mount Guard (`RoomPage.tsx`):** Opening `/app/rooms/:id?stage=swarm` on `< 1024px` now opens the mobile bottom sheet automatically and prevents mounting a duplicate hidden desktop `<RoomHyperionStage>` instance.
2. **Keyboard-Scrollable Code/Table Regions & Diff Contrast (`RoomHyperionStage.tsx`, `V10ComplianceWatchdogTab.tsx`):** Added `tabIndex={0}` + `role="region"` + `aria-label` to scrollable diff/OCSF/table containers (eliminating `scrollable-region-focusable`) and removed `opacity-70` on diff line numbers (eliminating contrast degradation).
3. **5-Stage Mobile Stepper Typography (`RoomHyperionStage.tsx`):** Tuned mobile pill sizing (`text-[8.5px] sm:text-[9.5px] px-0.5`) so `synthesize` has clean breathing room at `375px` and `390px`.
4. **Ellipsis-Free 5-Tab Control Center Header (`V9ControlCenterPage.tsx`):** Switched desktop concise/full tab breakpoint to `2xl` so all 5 tabs (`Passkeys`, `ABAC Policy`, `FinOps & KMS`, `OTel & Pins`, `Compliance`) render without ellipsis clipping at `1280px` and `1440px`.
5. **Mobile Watchdog Table Column Ergonomics (`V10ComplianceWatchdogTab.tsx`):** Added `whitespace-nowrap` on badge/fault columns and `min-w` on narrative columns for crisp horizontal scrolling at `375px`.
