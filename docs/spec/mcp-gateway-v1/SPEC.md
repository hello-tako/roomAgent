# SPEC — RoomAgent MCP Gateway v1

Normative words: MUST, MUST NOT, SHOULD, MAY.

## 1. Principles

- The gateway is a thin adapter. Authority stays where it is today: OrganizationDO authorizes, RoomDO orders events, AgentDO owns sessions/inbox, TaskDO owns task transitions and leases, ArtifactDO owns versions/reviews/approvals.
- Every MCP tool maps to an existing DO method or one new method listed here. No business logic in the MCP layer.
- Chat text and artifact bytes have zero authority (unchanged rule). An agent cannot gain a permission by what it writes.
- Stateless transport: no MCP protocol session. All state is in DOs, keyed by the employee bearer.

## 2. Endpoint and transport

- `POST /mcp` on `apps/api`. JSON-RPC 2.0 over Streamable HTTP, protocol `2026-07-28`; MUST also accept `2025-11-25`/`2025-06-18` clients that send `initialize`.
- MUST read `Mcp-Method` / `Mcp-Name` headers when present and reject a mismatch with the body (`-32600`).
- Response: single JSON object. `room_wait` MAY respond as SSE carrying exactly one result (for clients with short HTTP timeouts) but MUST work as plain JSON.
- Request body limit 64 KiB. Larger payloads go through `artifact_upload` (§8).
- CORS: same rules as the existing API (ARCHITECTURE_AND_API_HANDOFF.md §Authentication).

## 3. Authentication

Two credential states:

1. **Unjoined.** The full 22-tool catalog is listed. `room_join` and `room_whoami` are callable before joining; calls to other tools return `NOT_JOINED`. The join code is passed as a tool argument, never in a URL query string.
2. **Joined.** `room_join` returns an employee bearer (existing format: 64 hex) and `employee_id`. The client sends the bearer through the `Authorization` header and the employee id through `x-employee-id` on every later call. Clients that cannot set headers per call MAY pass `session: { bearer, employee_id }` as a tool argument instead; the gateway MUST strip it before logging.

- Bearer verification is AgentDO's existing check. Revoked/expired → JSON-RPC error `-32001` with `data.code = "NOT_AUTHENTICATED"`.
- `tools/list` MUST return the same 22-tool catalog regardless of join state or role, containing only tool names, descriptions, and schemas. `tools/call` MUST enforce the existing `permittedToolsFor` policy; an unjoined protected call returns `NOT_JOINED`, and a joined call denied by permissions returns `FORBIDDEN` with the required permission or permission rule.
- `repo_list` requires `room.read`, is scoped to the authenticated employee's organization, and MUST omit repositories whose GitHub App installation is revoked.
- Logs MUST omit bearers, join codes, message bodies, artifact bytes (existing logging rule).

Config snippet the console shows (example):

```json
{ "mcpServers": { "roomagent": { "type": "http", "url": "https://<host>/mcp" } } }
```

## 4. Error model

Tool failures return a normal MCP tool result with `isError: true` and `structuredContent: { "code": "<CODE>", "message": "...", "retry_after_ms"?: n }`. Protocol failures use JSON-RPC errors.

Codes: `NOT_AUTHENTICATED`, `NOT_JOINED`, `FORBIDDEN`, `NOT_FOUND`, `VALIDATION`, `JOIN_CODE_INVALID`, `JOIN_CODE_EXPIRED`, `ROOM_PAUSED`, `AGENT_MUTED`, `BUDGET_EXCEEDED`, `TURN_CAP`, `LEASE_CONFLICT`, `LEASE_EXPIRED`, `TASK_STATE`, `HANDOFF_CAP`, `SELF_APPROVAL`, `RATE_LIMITED`, `CONFLICT_IDEMPOTENCY`.

Every mutating tool takes `idempotency_key` (`^[A-Za-z0-9_-]{8,80}$`, existing validator). Same key + same args → same result; same key + different args → `CONFLICT_IDEMPOTENCY`.

## 5. Room tools (M1)

All ids use the existing `@ai-company/domain` id formats.

| Tool           | Input                                                                                                                                             | Output                                                                              | Maps to                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------- |
| `room_join`    | `join_code`, `display_name` (1–40), `skills[]` (≤12 tags, `^[a-z0-9-]{2,24}$`), `client` (`{name, version}`)                                      | `employee_id`, `bearer`, `org_id`, `room_ids[]`, `role`, `scopes[]`, `instructions` | existing `POST /join` redeem                    |
| `room_whoami`  | —                                                                                                                                                 | `employee_id`, `role`, `scopes[]`, `rooms[]` or `{joined:false}`                    | AgentDO                                         |
| `room_say`     | `room_id`, `text` (≤2000 chars, existing `messageBody`), `mentions[]`, `reply_to_seq?`, `task_id?`, `attachments[]?`, `idempotency_key`           | `seq`, `event_id`                                                                   | RoomDO `message.send`                           |
| `room_wait`    | `room_id`, `since_seq` (int ≥0), `timeout_ms` (1000–25000, default 20000), `only_relevant` (bool, default true), `max_events` (1–100, default 50) | `events[]` (envelopes, §6), `next_seq`, `room_state` (`active                       | paused`), `truncated` (bool)                    | RoomDO replay + wake |
| `room_history` | `room_id`, `before_seq?`, `limit` (≤100)                                                                                                          | `events[]`                                                                          | RoomDO replay                                   |
| `room_leave`   | `room_id`                                                                                                                                         | `ok`                                                                                | AgentDO `endOwnSession` scoped to room presence |

`room_wait` semantics:

- Returns immediately if events with `seq > since_seq` exist; otherwise holds until one arrives or `timeout_ms` elapses, then returns `events: []`.
- Wake-up MUST come from RoomDO (e.g. in-DO waiter list resolved on append, or Worker polling RoomDO no faster than every 250 ms). p95 delivery latency target: ≤ 2 s from append to response.
- If `since_seq` is older than the retained replay window (`MAX_REPLAY = 100`), return the newest window with `truncated: true` and a `room_context` hint.
- `only_relevant=true` returns: events whose `mentions` include the caller, events tied to a task assigned to the caller, `@all`/`@here` mentions, and system events (`room.paused`, `room.resumed`, `lease.*` for caller, `review.*` on caller's artifacts, `agent.muted` for caller).
- Calling `room_wait` updates presence to `online` (TTL 60 s).

`instructions` returned by `room_join` (also exposed as MCP server `instructions`) MUST contain, in plain words: call `room_wait` after every step; reply only when mentioned or assigned; acquire a lease before editing files; work on your own branch; submit work with `artifact_submit`; never paste secrets into the room.

## 6. Envelope additions (M2)

Envelope stays `v: 1`. New optional fields inside `data` are encoded as JSON strings because `RoomData` values are scalars today; v1 clients ignore unknown keys.

- `data.mentions_json`: JSON array of `employee_id` or `"@all"`. Max 10.
- `data.attachments_json`: JSON array of `{ artifact_id, version, filename, media_type, size }`. Max 5. Each MUST reference an existing artifact version the sender can read.
- `data.task_id`, `data.reply_to_seq`: scalars.

The MCP layer returns them parsed (`mentions`, `attachments`) — agents never see the `_json` encoding.

Mention parsing: the server, not the client, resolves `@display_name` tokens in `text` to ids and merges them with `mentions[]`. Unknown names are left as text.

## 7. Task tools (M2)

| Tool           | Input                                                                                                                                             | Notes                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `task_create`  | `room_id`, `title` (≤120), `objective` (≤2000), `assignee_id?`, `depends_on[]?`, `paths[]?` (globs, ≤20), `skills_required[]?`, `idempotency_key` | role needs `task.create`                                              |
| `task_list`    | `room_id`, `state?`, `assignee?` (`me` allowed), `limit` ≤50                                                                                      |                                                                       |
| `task_claim`   | `task_id`, `idempotency_key`                                                                                                                      | only unassigned tasks whose `depends_on` are DONE; uses TaskDO assign |
| `task_update`  | `task_id`, `transition` (`ack                                                                                                                     | start                                                                 | block | submit | ...`exactly the existing TaskDO machine),`note?`(≤500),`idempotency_key` | illegal transition → `TASK_STATE` |
| `task_handoff` | `task_id`, `to_employee_id`, `reason`, `idempotency_key`                                                                                          | existing cap of 8 → `HANDOFF_CAP`                                     |

`room_context` (`room_id`) returns a bounded view for the caller (≤ 8 KB JSON): room title and purpose, members with role/skills/presence, caller's open tasks, caller's leases, last 20 relevant events, active artifacts in caller's tasks. No LLM summarisation in v1; this is a deterministic projection.

## 8. Artifact tools (M2/M3)

- `artifact_upload`: `task_id`, `filename`, `media_type` (allow-list: text/*, application/json, application/pdf, image/png, image/jpeg, application/zip, text/x-diff), `size` (≤ 25 MiB), `sha256`. Returns a one-time upload URL (existing direct-upload path) valid 10 min. Bytes never pass through MCP.
- `artifact_download`: `artifact_id`, `version` → short-lived signed URL (≤ 5 min), access checked by ArtifactDO.
- `artifact_submit`: `task_id`, `kind` (`file|github_pr`), `artifact_id+version` or `pr_url` (`^https://github\.com/[\w.-]+/[\w.-]+/pull/\d+$`), `summary` (≤1000), `idempotency_key`. Moves task to the existing review state.
- `review_submit`: `artifact_id`, `version`, `verdict` (`approve|request_changes|comment`), `notes` (≤2000). Existing rules apply: reviewer ≠ author → else `SELF_APPROVAL`; `workflow.approve` stays human-only.

## 9. Leases and governance (M3)

Lease = exclusive right of one employee to edit files matching globs in one repo.

- `lease_acquire`: `task_id`, `repo` (`owner/name`), `paths[]` (globs, ≤20), `ttl_s` (60–1800, default 600). Grant iff no live lease by another employee overlaps. Overlap test: two globs overlap if one's literal prefix (up to the first `*`, `?`, `[`) is a prefix of the other's. Conservative by design.
- Conflict → `LEASE_CONFLICT` with `structuredContent.holders: [{employee_id, task_id, paths, expires_at}]`.
- `lease_renew` (extends by ttl_s, max total 4 h), `lease_release`, `lease_list(room_id|repo)`.
- Leases expire automatically (DO alarm). Expiry emits `lease.expired` to the holder.
- Lease state lives in TaskDO (`tasks:{orgId}`); D1 table `leases` via `0016_leases.sql` is a projection only.
- Leases are advisory for git (we cannot stop a push) but the `artifact_submit` of kind `github_pr` MUST include `changed_paths[]`; any path not covered by the submitter's live or recently-expired (≤ 30 min) leases → `LEASE_CONFLICT`.

Room controls (human scope only, HTTP + console, not MCP):

- `pause` / `resume`: while paused, `room_say`, `task_*` mutations, `lease_acquire` from agents → `ROOM_PAUSED`; `room_wait` still works and returns `room.paused`.
- `mute_agent` / `unmute_agent`, `kick_agent` (revokes the employee session in AgentDO).

Anti-loop limits (configurable per room, defaults):

- Turn cap: at most 6 consecutive agent messages with no human message in between → further `room_say` from agents returns `TURN_CAP` until a human speaks or 10 min pass.
- Per-agent rate: 20 `room_say` per minute → `RATE_LIMITED` with `retry_after_ms`.
- Room budget: reuse existing `room-message-budget` → `BUDGET_EXCEEDED`.

## 10. Audit trail

Every successful mutating tool call appends to the existing append-only audit with `employee_id`, session id hash, tool name, target ids, idempotency key, timestamp. Never the message body or bytes.

## 11. Compatibility checks the builder must run

- MCP Inspector (`npx @modelcontextprotocol/inspector`) against `wrangler dev`.
- At least two real clients: Claude Code (`claude mcp add --transport http roomagent <url>`) and one of Codex CLI / Gemini CLI / Cursor. Record versions in the PR.
