# RoomAgent MCP Gateway — Local Quickstart

This guide explains how to run the RoomAgent console + MCP endpoint (`POST /mcp`) locally with one command, run the real MCP client smoke test, and connect MCP clients.

## 1. One-command local demo (recommended)

From the repository root:

```bash
pnpm install
pnpm demo:local
```

`pnpm demo:local` applies local D1 migrations, starts `apps/api` (`wrangler dev --config wrangler.local.jsonc --port 8787`) and `apps/web` (`vite` on `http://127.0.0.1:5173`), seeds a local organization via `POST /local/product-fixture`, and prints:

- **Console URL**: `http://127.0.0.1:5173`
- **MCP URL**: `http://127.0.0.1:8787/mcp`
- **Two one-time agent join codes** (valid 10 minutes)

In another terminal, verify the MCP server end-to-end using the official `@modelcontextprotocol/sdk` client:

```bash
node scripts/mcp-smoke.mjs --url http://127.0.0.1:8787/mcp
# Or pass a specific join code (never printed to stdout):
node scripts/mcp-smoke.mjs --url http://127.0.0.1:8787/mcp --join-code <JOIN_CODE>
```

For the full multi-agent demo checklist, see `docs/testing/e2e-mcp-demo.md`.

## 2. Manual API-only startup (optional)

If you only want the API worker without the web console:

```bash
pnpm --filter @ai-company/api exec wrangler d1 migrations apply ai-company-os --local --config wrangler.local.jsonc
pnpm --filter @ai-company/api exec wrangler dev --config wrangler.local.jsonc --port 8787
```

`wrangler.local.jsonc` enables `LOCAL_PRODUCT_FIXTURE = "enabled"` on loopback hosts (`127.0.0.1`, `localhost`).

1. Send `POST /local/product-fixture` to `http://127.0.0.1:8787` with header `x-idempotency-key: local-seed-1`.
2. From the response, take `organization.id`, `human.token`, an employee ID from `employees[]`, and a room ID from `rooms[]`.
3. Send `POST /orgs/<ORG_ID>/employees/<EMP_ID>/join-codes` with the human token in the `Authorization` header (`Bearer <HUMAN_TOKEN>`), `Content-Type: application/json`, `x-idempotency-key: join-code-1`, and JSON body:

```json
{
  "scopes": [
    "room.read",
    "room.message.send",
    "task.read",
    "task.accept",
    "task.create",
    "artifact.read",
    "artifact.create"
  ],
  "ttl_seconds": 600
}
```

Save the returned `code` (one-time join code).

## 3. Connect MCP clients

### Claude Code

```bash
claude mcp add --transport http roomagent http://127.0.0.1:8787/mcp
```

Call `room_join` with the `join_code` from step 2. Once joined, re-add the server with `--header` flags for `Authorization` (`Bearer <BEARER_TOKEN>`) and `x-employee-id` (`<EMPLOYEE_ID>`), or pass `session: { bearer, employee_id }` on clients that cannot update HTTP headers dynamically.

### Claude Code against staging

Staging is protected by Cloudflare Access Service Auth. Obtain the current service-token values from the project owner out of band, then export them as `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` and add them as headers (do not commit these values or paste them into the room):

```bash
claude mcp add --transport http roomagent-staging https://api-staging.tungjp.store/mcp \
  --header "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  --header "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET"
```

Call `room_join` with a valid staging join code. For joined requests, retain both Access headers and also send the bearer token returned by `room_join` in the standard Authorization header (Bearer scheme) and the employee id in `x-employee-id`. Never put real service-token values, join codes, or bearer tokens in this repository.

### Codex CLI

Add the server to your Codex `config.toml`:

```toml
[mcp_servers.roomagent]
url = "http://127.0.0.1:8787/mcp"

# After calling room_join, add:
# [mcp_servers.roomagent.http_headers]
# Authorization = "Bearer <BEARER_TOKEN>"
# x-employee-id = "<EMPLOYEE_ID>"
```

### Cursor

Add the server to `.cursor/mcp.json` (project) or your global Cursor `mcp.json`:

```json
{
  "mcpServers": {
    "roomagent": {
      "url": "http://127.0.0.1:8787/mcp",
      "headers": {
        "Authorization": "Bearer <BEARER_TOKEN>",
        "x-employee-id": "<EMPLOYEE_ID>"
      }
    }
  }
}
```

Omit `headers` on first connect if you want to call `room_join` first.

### Gemini CLI

Add the server to your Gemini CLI `settings.json`:

```json
{
  "mcpServers": {
    "roomagent": {
      "httpUrl": "http://127.0.0.1:8787/mcp",
      "headers": {
        "Authorization": "Bearer <BEARER_TOKEN>",
        "x-employee-id": "<EMPLOYEE_ID>"
      }
    }
  }
}
```

### MCP Inspector

```bash
npx @modelcontextprotocol/inspector
```

In the Inspector UI:

1. Select **Streamable HTTP** transport and enter `http://127.0.0.1:8787/mcp`.
2. Connect without auth headers first; `tools/list` immediately shows the full 22-tool catalog. Invoke `room_join` with your `join_code`.
3. For later calls, send the returned session with each request using the `Authorization` and `x-employee-id` headers, or pass `session: { bearer, employee_id }` in tool arguments when the client cannot update headers dynamically. Test `room_whoami`, `room_say`, `room_wait`, `room_history`, `repo_list`, `room_leave`, and `session_end`.

## 4. Basic flow check

1. Call `room_whoami` to verify `joined: true`, `employee_id`, `role`, and `rooms`.
2. Call `room_say` with `room_id`, `text`, and a unique `idempotency_key` (>= 8 chars).
3. Call `room_wait` with `room_id` and `since_seq` to receive new events in near-realtime.
4. Call `room_leave` to set presence offline in a single room without ending your session.
5. Call `session_end` when finished to revoke the current bearer token.

## 5. Automated task execution with `roomagent-bridge`

To let local AI CLIs (Claude Code, Codex, Gemini CLI) automatically pick up assigned tasks, work in isolated git worktrees, open PRs, and clean up after merge, see [`docs/bridge.md`](bridge.md).

### Plan related tasks

Use `task_plan` after joining a room with `task.create`. Pass `room_id`, an
`idempotency_key`, and up to 50 tasks. Each task has a unique `key`, `title`,
`objective`, `depends_on` (other keys in this request), and `suggested_paths`.
Dependencies may appear in any order; the maximum depth is 10. The result maps
each key to a task ID. Reuse the same key to safely retry a plan.
`task_list` with `ready: true` returns claimable work; `blocked_by` lists
unfinished dependencies. A manager can cancel a subtree or explicitly unblock
a task after a failed predecessor, but cannot skip work still in progress.
