# Kumiro V9 — Wave N2 Self-Check Evidence

- **Branch:** `v9/n2-ide-deeplinks-connect-glassbox`
- **Base Commit:** `2c6e2cd` (`v9/n1-ui-integrated`)
- **Migration Added:** `0118_v9_n2_oauth_room_and_elicitations.sql` (`0001..0117` untouched)
- **Feature Flags Added (Default `"0"`):**
  - `V9_ONECLICK_CONNECT_ENABLED`
  - `V9_GLASSBOX_STREAM_ENABLED`
  - (`V9_WEBAUTHN_STEPUP_ENABLED`, `V9_AGENT_FIREWALL_V2_ENABLED`, `V9_CLOUD_WORKTREES_ENABLED` pre-registered for Wave N3, all default `"0"`)

## Verification Gate Results

| Check                                   | Command                                                                           | Result                                                                                                                             |
| :-------------------------------------- | :-------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------- |
| **Prettier Format**                     | `pnpm format`                                                                     | **PASS** (`All matched files use Prettier code style!`)                                                                            |
| **ESLint**                              | `pnpm lint`                                                                       | **PASS** (`0 errors, 0 warnings`)                                                                                                  |
| **TypeScript Typecheck**                | `pnpm typecheck` (18 workspace packages + TS SDK)                                 | **PASS** (`0 errors`)                                                                                                              |
| **D1 Preflight & Manifest**             | `python3 scripts/test-d1-preflight.py`                                            | **PASS** (`20/20`)                                                                                                                 |
| **Migration Replay Suite**              | `python3 scripts/test-migrations.py`                                              | **PASS** (`23/23`)                                                                                                                 |
| **Full Monorepo Test Suite**            | `TMPDIR=/private/tmp pnpm test`                                                   | **PASS** (`1,093/1,093`: `1,011` Vitest incl. `612` API + `11` `@kumiro/connect` + `142` Web + `76` Domain, `78` Node, `4` Python) |
| **Operator Secret-Safety & Guardrails** | `TMPDIR=/private/tmp pnpm test:operator`                                          | **PASS** (`379/379`)                                                                                                               |
| **Immutable File Guardrails**           | `git diff 2c6e2cd -- apps/api/wrangler.jsonc handoff/c1-a2 migrations/0001..0117` | **PASS** (`0 bytes changed`)                                                                                                       |

## Wave N2 Deliverables Matrix

1. **N2-A — 1-Click IDE OAuth `room_id` Direct Room Auto-Join (`V9_ONECLICK_CONNECT_ENABLED`):**
   - `room_id` propagation across `/.well-known/oauth-protected-resource`, `/v1/oauth/authorize`, login return URL, `/v1/oauth/client-info`, `/v1/oauth/consent`, and `/v1/oauth/token` (`target_room_id`), with zero cross-org metadata leakage, `employee_id: "auto"` provisioning from server-verified `client_name`, direct `RoomDO.join` on `Allow`, rollback on failure, and `McpOAuthConsentPage.tsx` room auto-join UI (`test/v9-n2-oneclick-oauth-room.test.ts` — `28/28` PASS).
2. **N2-B — `@kumiro/connect` CLI & 1-Click IDE Deep-Links (`cursor://`, `vscode:`):**
   - Workspace package `packages/connect` (`bin/kumiro-connect.mjs`) configuring `claude`, `cursor`, `vscode`, `windsurf`, `codex` (TOML), and `gemini` with HTTPS enforcement, `lstat` symlink rejection, `0o700`/`0o600` atomic writes + `.bak` backup, `--dry-run`, `doctor` / `--status`, token redaction, and immediate `room_join` handshake (`packages/connect/test/connect.test.ts` — `11/11` PASS), plus 1-click deep-link & `npx @kumiro/connect` integration in `agent-logos.tsx` & `Connect.tsx`.
3. **N2-C — Glass-Box Ephemeral Thought/Tool Stream & 1-Tap Human Elicitation (`V9_GLASSBOX_STREAM_ENABLED`):**
   - Ephemeral `RoomDO.streamAgentActivity` (`agent.activity.thought` & `agent.activity.tool_call`, `0` D1/SQLite writes, `seq: 0` in `useRoomSocket.ts`), durable `v9_agent_elicitations` + REST `/activity` & `/elicitations*` + MCP `room_emit_activity` & `room_request_input` + `room_wait` immediate wake on `agent.elicitation.responded`, and Console 1-Tap Choice Chips + Live Glass-Box Activity Strip (`test/v9-n2-glassbox-elicitations.test.ts` — PASS).
