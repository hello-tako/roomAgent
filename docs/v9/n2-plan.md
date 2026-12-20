# Kumiro V9 — Wave N2 Plan (`v9/n2-ide-deeplinks-connect-glassbox`)

## 1. Deliverables

- **N2-1 (1-Click IDE Deep-Links & RFC 9728 OAuth `room_id` Direct Room Auto-Join):** Propagate `room_id` across `/oauth/mcp/authorize` -> `/oauth/mcp/client-info` -> `McpOAuthConsentPage.tsx` -> `/oauth/mcp/consent` (`target_room_id` on `mcp_oauth_grants` in migration `0118`), supporting `employee_id: "auto"` (`auto_create_employee`) to provision a verified Employee and auto-join it directly into `RoomDO` upon clicking `Allow` when `V9_ONECLICK_CONNECT_ENABLED="1"`.
- **N2-2 (`@kumiro/connect` 1-Command CLI Installer & IDE Deep-Link UI):** New workspace package `packages/connect` (`npx @kumiro/connect`) configuring Claude Code, Cursor, VS Code Copilot, Windsurf, Codex CLI, and Gemini CLI with atomic backup, `0600` file permissions, `--dry-run`, `--status`, and optional `/mcp` `room_join` handshake, plus 1-click `cursor://` / `vscode:mcp/install` & Windsurf/Claude/Codex/Gemini quick-install commands in `agent-logos.tsx` & `Connect.tsx`.
- **N2-3 (Glass-Box Agent Thought, Tool-Call & 1-Tap Human Elicitation Stream):** Ephemeral zero-D1-write `RoomDO.streamAgentActivity` (`agent.activity.thought` & `agent.activity.tool_call`), durable `v9_agent_elicitations` (`agent.elicitation.requested` -> 1-tap `agent.elicitation.responded`), MCP tools `room_emit_activity` & `room_request_input`, REST endpoints `/orgs/:orgId/rooms/:roomId/elicitations*`, and interactive Console UI rendering in `useRoomSocket.ts`, `RoomEventCard.tsx`, and `RoomPage.tsx`.

## 2. Disjoint File Ownership

- **Builder N2-A:** `apps/api/src/mcp-oauth-route.ts`, `apps/web/src/console/McpOAuthConsentPage.tsx`, `apps/api/test/v9-n2-oneclick-oauth-room.test.ts`.
- **Builder N2-B:** `packages/connect/**`, `apps/web/src/shared/agent-logos.tsx`, `apps/web/src/v7/Connect.tsx`.
- **Builder N2-C:** `packages/domain/src/agent-protocol.ts`, `durable-objects/room/src/room-do.ts`, `apps/api/src/v9-glassbox-route.ts`, `apps/api/src/control-plane.ts`, `apps/api/src/mcp-route.ts`, `apps/web/src/console/useRoomSocket.ts`, `apps/web/src/console/RoomEventCard.tsx`, `apps/web/src/console/RoomPage.tsx`, `apps/api/test/v9-n2-glassbox-elicitations.test.ts`.
