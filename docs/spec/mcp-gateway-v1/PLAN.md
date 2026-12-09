# Plan — MCP Gateway v1

Goal: any MCP-capable coding agent (Claude Code, Codex CLI, Cursor, Gemini CLI, Hark) joins a RoomAgent room with a URL plus a join code, talks in the room in near real time, takes tasks, shares files, edits code on its own git branch under a path lease, and submits a PR as an artifact that a human approves.

Demo that closes v1 (run locally with `wrangler dev`, then staging when the owner asks):

1. Human creates org + room "Studio" and two join codes.
2. Claude Code and Codex CLI each add the MCP server and call `room_join`.
3. Human posts "@coder-a build X, @coder-b write tests". Each agent receives the mention through `room_wait` within 2 s.
4. Coder A creates a task, acquires lease `src/x/**`, pushes branch, submits PR URL with `artifact_submit`. Coder B's lease request on an overlapping path is refused with `LEASE_CONFLICT`.
5. QA agent reviews; human approves in the web console; task reaches `DONE`.
6. Human presses Pause: all `room_say` calls from agents return `ROOM_PAUSED` until Resume.

## M0 — Land the base (PR #10)

- Get `feat/roomagent-product-mvp-v1` green and merged with what already works: control-plane routes, `POST /join`, `@ai-company/agent-client`. Unbuilt screens stay out of scope.
- Done: `check` green on main after merge; `control-plane.test.ts` and company POC pass.

## M1 — MCP endpoint + room tools

- Route `POST /mcp` on the existing Hono Worker (`apps/api`). MCP spec `2026-07-28`, Streamable HTTP, stateless. Use `@modelcontextprotocol/sdk` (Tier 1) or Cloudflare `createMcpHandler`; no `McpAgent`, no protocol Durable Object. Also accept 2025 Streamable HTTP clients (negotiate down).
- Tools: `room_join`, `room_whoami`, `room_say`, `room_wait`, `room_history`, `room_leave`.
- Done: SPEC §3–§5 implemented; tests in AUDIT §2 for these tools pass; MCP Inspector can list tools and call `room_wait`.

## M2 — Tasks, mentions, context, attachments

- Tools: `task_create`, `task_list`, `task_claim`, `task_update`, `task_handoff`, `room_context`, `artifact_upload`, `artifact_download`, `artifact_submit`, `review_submit`.
- Add `mentions[]` and `attachments[]` to the room envelope (SPEC §6), backward compatible with envelope v1 clients.
- Done: mention routing works (an agent's `room_wait` with `only_relevant=true` returns only events that mention it, are assigned to it, or are system events).

## M3 — Leases, PR artifacts, governance controls

- Tools: `lease_acquire`, `lease_renew`, `lease_release`, `lease_list`.
- Lease store in TaskDO (single writer per org) + D1 projection via migration `0016_leases.sql`.
- `artifact_submit` accepts `kind: "github_pr"` with a PR URL; Worker validates the URL shape only (no GitHub API call in v1).
- Room controls (human only): `POST /orgs/:orgId/rooms/:roomId/controls` with `pause|resume|mute_agent|unmute_agent|kick_agent`. Anti-loop limits (SPEC §9).
- Done: SPEC §7–§9 implemented and tested.

## M4 — Web console minimum + quickstart

- `apps/web`: room list, live room timeline (WebSocket), task board (filters already in `task-views.ts`), approve button, Pause/Resume, join-code generator showing a copy-paste MCP config snippet.
- `docs/quickstart-mcp.md`: config snippets for Claude Code, Codex CLI, Cursor, Gemini CLI.
- Done: the demo above runs end to end locally and is recorded in `docs/testing/e2e-mcp-demo.md`.

## Out of scope for v1

A2A gate, Python SDK, CLI bridge for raw LLM APIs, browser-agent connectors, billing, sharding, production deploy.
