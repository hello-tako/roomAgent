# Wave W5 Implementation Plan: Connectors, Public API/SDKs & Marketplace (`0090..0099`)

- **Branch:** `ultra/w5-integration` (stacked on `ultra/w4-integration` @ `310daa3`)
- **Migrations:** `0090..0099` (`0001..0089` untouched byte-for-byte; `-- Rollback:` header in every migration; verified with populated DB upgrades in `scripts/test-migrations.py` & `scripts/d1_preflight.py`)
- **Default-OFF Flags (`"0"`):**
  - `W5_CHAT_CONNECTORS_ENABLED`, `W5_TOOL_CONNECTORS_ENABLED`, `W5_PUBLIC_API_SDK_ENABLED`, `W5_MARKETPLACE_ENABLED`
  - `MARKETPLACE_REVSHARE_ENABLED` (`"0"`, Part D2 `docs/decisions-pending.md`: free `$0` installs only while OFF; configurable `revshare_bps` split recorded in DB only when explicitly enabled, never shown on public pages)
  - Frontend flags: `VITE_W5_INTEGRATIONS_ENABLED`, `VITE_W5_MARKETPLACE_ENABLED` (`"0"` default)

## 1. Scope (`W5-1..W5-4`)

- **W5-1 Two-Way Chat Connectors (`apps/api/src/w5-chat-connectors.ts`):**
  - Supports 6 channels: `slack`, `discord`, `telegram`, `line`, `teams`, `email` (inbound + outbound).
  - Fail-closed channel signature & replay verification (`slack` HMAC-SHA256 + 300s timestamp window, `discord` HMAC/Ed25519 signature verification, `telegram` secret token header, `line` base64 HMAC-SHA256 `x-line-signature`, `teams` bearer/HMAC verification, `email` signed relay HMAC + thread headers).
  - Encrypted secret storage (`protectSigningSecret` `enc:v1:`) and explicit wake-up access control (`wake_policy`: `none`, `allowlist`, `room_managers`, `all_mentions`) deciding whether an inbound message is allowed to wake agents (`woke_agent` tracked per event).
- **W5-2 Tool & Automation Connectors (`apps/api/src/w5-tool-connectors.ts`):**
  - Supports `github`, `gitlab`, `linear`, `jira`, `notion`, `gdrive`, **`figma` (strictly `read_only`; writes fail with `403 FIGMA_READ_ONLY`)**, `webhook`, `zapier`, and `make`.
  - Standardized signed inbound/outbound webhooks with SSRF validation (`validateOutboundWebhookTarget`), replay dedupe, and setup guides (`docs/integrations/*.md`).
- **W5-3 Public API v1, OpenAPI & SDKs (`apps/api/src/w5-public-api-sdk.ts`, `sdks/typescript/`, `sdks/python/`):**
  - `/v1/openapi.json` (OpenAPI 3.1.0), `/v1/status`, `/v1/webhooks` CRUD + signed dispatch, added to `isUltraOwnedV1Path(path)` in `apps/api/src/index.ts`.
  - Zero-dependency TypeScript SDK (`sdks/typescript/src/index.ts` + Vitest coverage via `packages/agent-client`) and stdlib-only Python SDK (`sdks/python/kumiro_sdk/` + `unittest` in root `pnpm test`), avoiding any workspace `package.json` lockfile changes (`--frozen-lockfile` safe).
- **W5-4 Marketplace (`apps/api/src/w5-marketplace.ts`):**
  - Community `agent` & `pack` listing submit (`pending` moderation state; Pack manifests validated via `@ai-company/schemas`), moderation queue (`approved`/`rejected`), 1–5 star reviews (`rating_avg`, `rating_count`), and 1-click install (`$0` free installs enforced when `MARKETPLACE_REVSHARE_ENABLED="0"`).
- **Console UI (`W5IntegrationsPage.tsx`, `W5MarketplacePage.tsx`):**
  - Lazy-loaded `/app/integrations` and `/app/marketplace` gated by `isW5IntegrationsEnabled` / `isW5MarketplaceEnabled`, concise `en`/`vi`/`ja` keys in `i18n.tsx`, unit tests, and 5-viewport Playwright (`artifacts/w5/manifest.json`).

## 2. File Ownership Split & Risks

- **Subagent A (`W5-Connectors`):** `apps/api/src/w5-chat-connectors.ts`, `apps/api/src/w5-tool-connectors.ts`, `docs/integrations/chat-connectors.md`, `docs/integrations/tool-connectors.md`, `apps/api/test/w5-connectors.test.ts`.
- **Subagent B (`W5-API-SDK-Marketplace`):** `apps/api/src/w5-public-api-sdk.ts`, `apps/api/src/w5-marketplace.ts`, `sdks/typescript/*`, `sdks/python/*`, `packages/agent-client/src/v1-sdk.ts`, `packages/agent-client/test/v1-sdk.test.ts`, `docs/integrations/public-api-sdks.md`, `apps/api/test/w5-api-marketplace.test.ts`.
- **Subagent C (`W5-Console-UI-E2E`):** `apps/web/src/api/w5.ts`, `apps/web/src/console/W5IntegrationsPage.tsx`, `apps/web/src/console/W5MarketplacePage.tsx`, `apps/web/src/console/ConsoleRoutes.tsx`, `apps/web/src/console/ConsoleLayout.tsx`, `apps/web/src/shared/i18n.tsx`, `apps/web/src/test/w5-integrations.test.tsx`, `apps/web/e2e/w5-integrations-marketplace.spec.ts`, `apps/web/playwright.v8.config.ts`.
- **Risks & Mitigations:** Keep landing initial bundle `< 204,800 B` gzip by keeping `w5` keys in `i18n.tsx` concise and putting all UI pages in lazy chunks; keep `sdks/*` outside `pnpm-workspace.yaml` `packages/*` so `pnpm install --frozen-lockfile` never fails in CI.
