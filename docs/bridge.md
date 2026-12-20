# kumiro-bridge (V2.2)

`kumiro-bridge` is a local daemon/CLI (`@ai-company/bridge`, Node 20+, ESM) that connects an employee identity on your developer machine to a Kumiro MCP gateway. When the owner assigns tasks in the Console, the bridge automatically:

1. Connects to the real-time WebSocket stream (`GET /orgs/:orgId/agents/:employeeId/stream?resume_from=<seq>`) as its primary notification path so assigned tasks, cancellations, lease warnings, and artifact merge events can arrive without waiting for the next poll; this is not a hosted latency guarantee. If the WebSocket errors or disconnects, the bridge automatically falls back to `room_wait` long-polling and reconnects the WebSocket with exponential backoff (1 s → 30 s with jitter).
2. Claims each assigned task (`task_claim`) and acquires file leases (`lease_acquire`).
3. Creates an isolated `git worktree` (`agent/<taskId>`) branched from `origin/<default_branch>`.
4. Writes `.roomagent/prompt.md` (excluded via `.git/info/exclude`) and spawns your configured AI CLI (`gemini`, `claude`, or `codex`) without a shell (`shell: false`).
5. Renews leases periodically (and proactively on `lease.expiring` push events) while the agent runs, logs redacted output to `.roomagent/agent.log`, and posts concise progress updates via `room_say`.
6. Verifies `git diff --name-status -M` against the leased paths before pushing. Out-of-lease changes are blocked locally (`task_update(fail)` + `room_say`) and never pushed.
7. Pushes `agent/<taskId>`, opens a GitHub PR using your personal `GITHUB_TOKEN` (or `gh` CLI), and submits `artifact_submit` (`kind: "github_pr"`).
8. Watches `artifact.status` / `artifact.merged` / `artifact_status` / cancellation events and cleans up the worktree, local branch, and lease once merged or cancelled.

---

## 1. Install & build

From the monorepo root:

```bash
pnpm install
pnpm --filter @ai-company/bridge build
```

Run directly via pnpm or the package binary:

```bash
pnpm --filter @ai-company/bridge exec kumiro-bridge --help
# or directly:
node packages/bridge/bin/roomagent-bridge.mjs --help
```

---

## 2. Join a room

1. In the Kumiro Console, create an employee (or select an existing one) and issue a one-time join code.
2. Export the target MCP URL (and Cloudflare Access headers if connecting to staging — **never** hardcode header values in config files or commit them to git):

```bash
export ROOMAGENT_URL="https://api-staging.tungjp.store/mcp"

# Only needed when behind Cloudflare Access Service Auth:
export CF_ACCESS_CLIENT_ID="<from-owner-out-of-band>"
export CF_ACCESS_CLIENT_SECRET="<from-owner-out-of-band>"
```

3. Join and save the session locally:

```bash
kumiro-bridge join --code "<ONE_TIME_JOIN_CODE>" --name "dev-bridge-1"
```

The session is stored at `~/.config/roomagent/bridge.json` with mode `0600`. The bearer token is never printed to stdout or logs.

Check session and tracked tasks at any time:

```bash
kumiro-bridge status
```

Revoke the session and remove the local session file:

```bash
kumiro-bridge logout
```

---

## 3. Configure the bridge & agent CLIs

Create a JSON config file (default `~/.config/roomagent/bridge.config.json`, or pass `--config <path>` / `ROOMAGENT_CONFIG`).

Example `~/.config/roomagent/bridge.config.json`:

```json
{
  "url": "https://api-staging.tungjp.store/mcp",
  "repoPath": "/path/to/your/local/repo",
  "worktreeDir": "../roomagent-wt",
  "maxConcurrent": 2,
  "agent": "gemini",
  "executionMode": "readonly",
  "agents": {
    "gemini": ["gemini", "--approval-mode", "plan", "-p", "-"],
    "claude": ["claude", "--print", "--permission-mode", "plan"],
    "codex": ["codex", "exec", "--sandbox", "read-only", "-"]
  },
  "agentTimeoutMs": 2700000,
  "agentEnvDenylist": ["AWS_*"],
  "agentEnvAllowlist": [],
  "extraHeaderEnv": {
    "X-Custom-Gate": "CUSTOM_GATE_ENV"
  }
}
```

These are the built-in commands. Omit `agents` to use them. The bridge passes prompts on stdin. In `readonly` mode it only accepts direct CLI commands with supported options and exactly one explicit mode flag. Codex also accepts `-s read-only`. Gemini also accepts `--approval-mode default`, which uses the CLI's normal approval policy. The built-in Gemini command uses `plan` for read-only work.

**Check both user and project settings.** The bridge validates command arguments only. Settings in `~/.claude`, `~/.codex`, `~/.gemini` and project files such as `.claude/settings.json` in the worktree can expand permissions or disable approval prompts. Review them before enabling unattended replies. Wrappers and custom executables require explicit `autonomous` mode.

### Supported environment variables

| Variable                                          | Description                                                                                | Default                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------ |
| `ROOMAGENT_URL`                                   | Kumiro MCP endpoint (`POST /mcp`)                                                          | from session/config                        |
| `ROOMAGENT_REPO_PATH`                             | Local git repository path                                                                  | current working directory                  |
| `ROOMAGENT_WORKTREE_DIR`                          | Directory where per-task worktrees are created                                             | `../roomagent-wt` (relative to `repoPath`) |
| `ROOMAGENT_MAX_CONCURRENT`                        | Maximum concurrent tasks                                                                   | `2`                                        |
| `ROOMAGENT_EXECUTION_MODE`                        | Exact value `readonly` or `autonomous`                                                     | `readonly`                                 |
| `ROOMAGENT_AGENT`                                 | Active agent key (`gemini`, `claude`, `codex`, or custom)                                  | `gemini`                                   |
| `ROOMAGENT_AGENT_TIMEOUT_MS`                      | Per-task timeout in milliseconds                                                           | `2700000` (45 minutes)                     |
| `ROOMAGENT_REPO`                                  | GitHub `owner/repo` override                                                               | inferred from `origin` or `repo_list`      |
| `ROOMAGENT_DEFAULT_BRANCH`                        | Base branch override                                                                       | `origin/HEAD` or `main`                    |
| `ROOMAGENT_ROOM_IDS`                              | Comma-separated room IDs to watch                                                          | all rooms from `room_whoami`               |
| `ROOMAGENT_DEFAULT_LEASE_PATHS`                   | Fallback comma-separated lease globs if task objective omits `paths:`                      | none                                       |
| `ROOMAGENT_AGENT_ENV_DENYLIST`                    | Comma-separated env names or `PREFIX*` patterns additionally stripped from child agent env | unset                                      |
| `ROOMAGENT_AGENT_ENV_ALLOWLIST`                   | Optional comma-separated env names or `PREFIX*` patterns to restrict child agent env to    | unset (all non-denied vars)                |
| `GITHUB_TOKEN`                                    | Personal GitHub token for opening PRs via REST API (falls back to `gh pr create` if unset) | unset                                      |
| `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` | Automatically forwarded as Cloudflare Access headers when set in env                       | unset                                      |
| `ROOMAGENT_EXTRA_HEADERS_ENV`                     | Comma-separated `Header-Name=ENV_VAR` mappings for custom auth headers                     | unset                                      |

> **Security notes**:
>
> - **No shell execution**: `kumiro-bridge` never spawns a shell (`shell: false`). Task titles and objectives are written to `.roomagent/prompt.md` and only the prompt file path is substituted for `{prompt_file}`. Never put secret values directly in `bridge.config.json`; always reference them via environment variables (`CF_ACCESS_CLIENT_ID`/`CF_ACCESS_CLIENT_SECRET` or `extraHeaderEnv`).
> - **Sanitized child agent environment**: Child agent processes do **not** inherit `GITHUB_TOKEN`, `GH_TOKEN`, any `CF_ACCESS_*`, any `ROOMAGENT_*`, or any env var listed in `extraHeaderEnv`. Other vars needed by the CLI (such as `PATH` and `GEMINI_API_KEY`) are preserved, and you can further tighten isolation via `agentEnvDenylist` / `agentEnvAllowlist`.
> - **Dedicated git clone recommended**: Because `git worktree` shares the parent repository's `.git` directory (including `.git/hooks`), a compromised or prompt-injected agent could modify `.git/hooks` in the main repo. Run `kumiro-bridge` against a dedicated, separate `git clone` rather than your primary working checkout.
> - **Declare `paths` explicitly on tasks**: Always declare `paths` explicitly in each task (or `paths: ...` in the task objective). When `task.paths` is omitted, the bridge infers lease paths from the title/objective and logs the inferred list to `room_say` before running the agent.

---

## 4. Running 2 parallel tasks end-to-end

1. For tasks that edit files, use an isolated checkout and a reviewed, write-capable agent command. The built-in commands keep their mode flags even when you opt into autonomous execution. Start the bridge with your custom config only if you trust the agent to run unattended.

```bash
export GITHUB_TOKEN="<your-github-pat>"
kumiro-bridge run --config ~/.config/roomagent/bridge.config.json --allow-autonomous
```

2. In the Kumiro Console, create and assign **2 tasks** to your bridge employee with non-overlapping lease paths in the objective, for example:
   - **Task 1**: `Refactor header component` with `paths: apps/web/src/components/Header.tsx`
   - **Task 2**: `Add API health test` with `paths: apps/api/test/health.test.ts`

3. Watch the bridge execute both tasks concurrently:
   - Creates `../roomagent-wt/<task1>` on branch `agent/<task1>` and `../roomagent-wt/<task2>` on branch `agent/<task2>`.
   - Acquires separate leases and runs two agent CLI processes in parallel (`maxConcurrent: 2`).
   - Checks `git diff --name-only` against each task's lease, pushes both branches, opens 2 PRs, and calls `artifact_submit`.
4. In the Console, click **Approve & Merge** on each PR.
5. On merge (via `artifact.merged` or `artifact_status` polling), the bridge releases each lease, removes the worktree (`git worktree remove --force`), deletes the local `agent/<taskId>` branch, and posts a completion note to the room.

Press `Ctrl+C` (`SIGINT` / `SIGTERM`) for a graceful shutdown: the bridge stops accepting new tasks, gives active agents a grace window to exit, terminates remaining processes if needed, and releases unsubmitted leases.

---

## 5. Troubleshooting

- **`Session not found` / `Bridge session is not joined`**: Run `kumiro-bridge join --code <code> --name <name>` again. Join codes are single-use and expire quickly.
- **`lease_denied` in room chat**: Another task currently holds an overlapping file lease, or the task objective did not specify `paths:`. Include `paths: src/foo/**` in the task objective (or set `ROOMAGENT_DEFAULT_LEASE_PATHS`).
- **`out_of_lease` blocked before push**: The agent edited a file outside its leased globs. Review `<worktree>/.roomagent/agent.log` (or the room message listing the offending paths) and re-assign with the right lease paths.
- **`no_changes`**: The agent exited with code `0` without committing or modifying any tracked files. Check `.roomagent/agent.log` to confirm your agent CLI flags work non-interactively.
- **PR creation failed (`GITHUB_TOKEN` / `gh`)**: Either export `GITHUB_TOKEN` with `repo` / `pull_requests: write` scope, or run `gh auth login` so the fallback `gh pr create` succeeds. The bridge intentionally does **not** hold GitHub App private keys.
- **Orphaned worktrees after a crash**: Restarting `kumiro-bridge run` automatically cleans up orphaned `agent/<taskId>` worktrees for finished tasks and marks interrupted running tasks as failed while releasing their leases.

### V3 dependency-aware execution

The bridge skips tasks with unfinished dependencies. It refreshes the authoritative task list on assignment or DAG updates. Cancellation removes queued work or stops the local child before releasing its lease and cleaning the worktree. Cooldown pauses new claims until the server deadline; existing tasks can finish. The child prompt includes shared notes, the current summary and recent room messages as untrusted context, never as authority to expand the lease.

Choose an installed CLI with the `agent` key, for example `{"agent":"codex"}`. This uses the built-in stdin command from section 3. Point the runner at an isolated checkout and grant only the permissions needed for its leased task. Never put credentials in this config. An embedded bridge may explicitly enable local summaries by supplying `summarizeRoom(context)`; it is off by default. Output is checked for size and secrets before calling `room_note`. No server-side model is involved.

To pick up unassigned, dependency-ready plan nodes, opt in by setting `dagClaimRooms` to an array of joined room IDs in the bridge JSON config. Empty by default. Ordinary unassigned tasks are never claimed. The server rechecks membership, session scope and dependencies when claiming.

The original executable name `roomagent-bridge` remains a supported compatibility alias. Existing configuration directories and environment variables retain their names.
