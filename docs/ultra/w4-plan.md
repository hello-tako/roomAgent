# Wave W4 Implementation Plan: Industry Packs & Open Template Gallery (`0080..0089`)

- **Branch:** `ultra/w4-integration` (stacked on `ultra/w6-integration` @ `bdd802c`)
- **Migrations:** `0080..0089` (`0001..0079` byte-identical, `-- Rollback:` header in every migration, verified with `test-migrations.py` populated DB & `d1_preflight.py`)
- **Default-OFF Flags (`"0"`):**
  - `W4_PACKS_ENGINE_ENABLED`, `W4_GALLERY_ENABLED`, `W4_CUSTOM_PACKS_ENABLED`
  - `W4_COMMERCE_APPROVAL_GATE_ENABLED`, `W4_RESEARCH_CITATIONS_ENABLED`
  - Per-Pack launch order flags (Phần D4 `docs/decisions-pending.md`): `W4_PACK_DEV_ENABLED`, `W4_PACK_CREATOR_ENABLED`, `W4_PACK_COMMERCE_ENABLED`, `W4_PACK_RESEARCH_ENABLED`, `W4_PACK_SUPPORT_ENABLED`, `W4_PACK_AGENCY_ENABLED`, `W4_PACK_EDUCATION_ENABLED`, `W4_PACK_LOCALIZATION_ENABLED`
  - Frontend gating via `VITE_W4_PACKS_ENGINE_ENABLED` / `VITE_W4_GALLERY_ENABLED` (default `"0"`).

## 1. Scope (`W4-1..W4-8`)

- **Open Pack Format (`packages/schemas/src/pack-schema.ts` + `packs/<id>/pack.json`):** Declarative schema (`id`, `version`, `room_template`, `suggested_roles`, `tools`, `approval_gates`, `workflow_steps`, `docs_md`, `starter_prompts`) + zero-core-edit file loader (`loadPackFromJson`, `loadPacksFromDir`, `packs/index.ts` for Worker runtime, plus `/orgs/:orgId/packs/custom` manifest registration).
- **8 Full Packs + Niche Pack:**
  1. `dev`: GitHub App PR workflow, file lease board, CI gate + diff preview (`W4-1`).
  2. `creator`: Storyboard/scenes, license-tracked asset library, fact-check -> approve -> SRT export (`W4-2`).
  3. `commerce`: CSV catalog import/export (Shopify/TikTok Shop safe CSV escaping), multilingual product copy, mandatory human approval before publish (`publish_status` check) (`W4-3`).
  4. `research`: URL-required citations, claim verification state (`unverified|verified|disputed`), auto-generated Table of Contents report (`W4-4`).
  5. `support`: Omnichannel inbox (`slack`, `discord`, `telegram`, `line`, `email`, `web`), agent draft reply, human approval, SLA timer tracking (`W4-5`).
  6. `agency`: Multi-client workspace isolation, content calendar, client share report link (`W4-6`).
  7. `education`: Lesson plan/quiz, rubric-based grading draft, mandatory human review before grade release (`W4-7`).
  8. `localization` (`W4-8`): Sample niche Pack proving `packs/<id>/pack.json` extension pattern; plus tests loading a new file-based Pack (`legal` fixture) with zero core edits.
- **Console UI (`apps/web/src/console/W4PacksPage.tsx`):** Lazy-loaded `/app/packs` Template Gallery, 1-click Pack room installer, active Pack workflow runner & specialized tabs (Storyboard/SRT, Commerce Catalog+Approval, Research Citations, Support SLA Inbox, Agency Clients, Education Rubric) + 5-viewport Playwright (`artifacts/w4/manifest.json`).

## 2. File Ownership Split

- **Subagent 1 (`W4-Schema-Packs`):** `packages/schemas/src/pack-schema.ts`, `packages/schemas/src/index.ts`, `packs/*/pack.json` (`dev`, `creator`, `commerce`, `research`, `support`, `agency`, `education`, `localization`), `packs/index.ts`, `packages/schemas/test/pack-schema.test.ts`.
- **Subagent 2 (`W4-Backend-Engine`):** `apps/api/src/w4-packs-engine.ts`, `apps/api/src/w4-domain-packs.ts`, `apps/api/test/w4-packs.test.ts` (testing all 8 Packs end-to-end with sample agent step run + file-only custom Pack test + strict RBAC/approval/citation invariants).
- **Subagent 3 (`W4-Console-Gallery-E2E`):** `apps/web/src/api/w4.ts`, `apps/web/src/console/W4PacksPage.tsx`, `apps/web/src/console/ConsoleRoutes.tsx`, `apps/web/src/console/ConsoleLayout.tsx`, `apps/web/src/test/w4-packs.test.tsx`, `apps/web/e2e/w4-packs-gallery.spec.ts`, `apps/web/playwright.v8.config.ts`.
- **Coordinator:** Migrations `0080..0089` + manifest + `scripts/test-migrations.py`, wire `registerW4PacksRoutes(app)` in `apps/api/src/index.ts`, run Reviewer + full 9-Point Self-Check Gate.
