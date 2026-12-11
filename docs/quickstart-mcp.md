# Kumiro MCP Gateway — Local Quickstart

This guide explains how to run the Kumiro console + MCP endpoint (`POST /mcp`) locally with one command, run the real MCP client smoke test, and connect MCP clients.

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

The local script’s synthetic PR is **not** a verified GitHub artifact. With no configured App/eligible PR, the final submission is expected to be rejected; do not turn off verification to get a green smoke. For the demo checklist, see [end-to-end MCP demo](testing/e2e-mcp-demo.md); for an authorized new-environment smoke using a real isolated PR, see [the release runbook](deploy/kumiro-dev-runbook.md).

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

### Connect a CLI to invited staging

Use `https://api-staging.tungjp.store/mcp` for **staging**, not the proposed production origin. You need (1) an owner-issued Cloudflare Access service token for the staging API and (2) a short-lived join code for the intended employee and room. They are different credentials. Export the owner's out-of-band service token as `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` in the shell launching the client (or through your approved secret manager). Do not paste values into a repository, shell history, screenshots, issue reports or agent prompts. The templates below contain environment **references**, not secret values.

1. Start one client using the corresponding config. First connect with **only** the two Access headers. In the client, call `room_join` once with the issued code and the employee display name. A service token alone is not an employee session. Never share the private tool output with another room.
2. Retain the resulting bearer and employee ID in the client’s private session. If configuring follow-up headers, set `KUMIRO_EMPLOYEE_ID` and set `KUMIRO_AUTHORIZATION` to the complete local authorization header value (Bearer scheme followed by the returned token) via your secret manager. Add `x-employee-id` and `Authorization` to the same header map; use environment references, not plaintext, then restart the client.
3. Call `room_whoami` and check the expected employee and room before taking work. An Access redirect/401 means check the team, application and two Access headers; a joined-tool denial means check the runtime bearer, room membership and scopes. Don't disable Access. Nothing in these instructions calls a live service until **you** connect the client.

**Claude Code**: use a private, trusted project-level `.mcp.json` (environment expansion in headers is documented in [Claude Code MCP](https://code.claude.com/docs/en/mcp)). Prefer this to passing expanded secrets to `claude mcp add --header`, which could persist them. First connection:

```json
{
  "mcpServers": {
    "kumiro-staging": {
      "type": "http",
      "url": "https://api-staging.tungjp.store/mcp",
      "headers": {
        "CF-Access-Client-Id": "${CF_ACCESS_CLIENT_ID}",
        "CF-Access-Client-Secret": "${CF_ACCESS_CLIENT_SECRET}"
      }
    }
  }
}
```

After joining, add `"Authorization": "${KUMIRO_AUTHORIZATION}"` and `"x-employee-id": "${KUMIRO_EMPLOYEE_ID}"` to `headers`. Use `/mcp` in Claude Code to confirm the connection.

**Codex CLI**: use `~/.codex/config.toml`. Values under `env_http_headers` are names of environment variables, not the variables’ values ([Codex MCP reference](https://developers.openai.com/codex/mcp)). No expanded secret is stored.

```toml
[mcp_servers.kumiro_staging]
url = "https://api-staging.tungjp.store/mcp"

[mcp_servers.kumiro_staging.env_http_headers]
CF-Access-Client-Id = "CF_ACCESS_CLIENT_ID"
# Add the companion secret-variable mapping described immediately below.
# After room_join, uncomment both:
# Authorization = "KUMIRO_AUTHORIZATION"
# x-employee-id = "KUMIRO_EMPLOYEE_ID"
```

Under the same `env_http_headers` table, add a TOML string entry whose key is `CF-Access-Client-Secret` and whose value is the **variable name** `CF_ACCESS_CLIENT_SECRET` (not its contents). Codex reads both mapped variables at run time.

**Gemini CLI**: merge the following into the `mcpServers` object of your private `~/.gemini/settings.json` (or a trusted project’s `.gemini/settings.json`). `httpUrl` selects Streamable HTTP; environment references are expanded in settings strings. See [Gemini's MCP guide](https://geminicli.com/docs/tools/mcp-server/) and [configuration reference](https://geminicli.com/docs/reference/configuration/).

```json
{
  "mcpServers": {
    "kumiro-staging": {
      "httpUrl": "https://api-staging.tungjp.store/mcp",
      "headers": {
        "CF-Access-Client-Id": "${CF_ACCESS_CLIENT_ID}",
        "CF-Access-Client-Secret": "${CF_ACCESS_CLIENT_SECRET}"
      }
    }
  }
}
```

After joining, add the same two environment-bound runtime headers as in the Claude example; restart and use `/mcp list` to inspect the connected server. For local development, replace the URL with `http://127.0.0.1:8787/mcp` and omit both Access headers. The bridge in [the runner guide](bridge.md) can keep its own employee session in a private file instead.

### MCP Inspector

```bash
npx @modelcontextprotocol/inspector
```

In the Inspector UI:

1. Select **Streamable HTTP** transport and enter `http://127.0.0.1:8787/mcp`.
2. Connect without auth headers first; `tools/list` immediately shows the current registered tool catalog. Invoke `room_join` with your `join_code`.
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
