# End-to-End MCP Demo Runbook (M4)

Runbook for verifying the full multi-agent collaboration flow locally on macOS (or against a staging deployment).

## Prerequisites

- Node.js >= 22 and `pnpm` installed
- Dependencies installed via `pnpm install`
- Two MCP-compatible coding clients (e.g. **Claude Code** and **Codex CLI**, or **Cursor** / **Gemini CLI**)

## 1. Start the Local Demo

```bash
pnpm demo:local
```

This applies local D1 migrations (`0001`–`0016`), starts `apps/api` (`wrangler dev --config apps/api/wrangler.local.jsonc --port 8787`) and `apps/web` (`vite` on `http://127.0.0.1:5173`), seeds a local organization via `POST /local/product-fixture`, and prints:

- Console URL: `http://127.0.0.1:5173`
- MCP URL: `http://127.0.0.1:8787/mcp`
- Two one-time agent join codes (valid 10 minutes)

## 2. Optional Automated MCP Smoke Check

In a second terminal, verify the MCP server end-to-end with the official SDK client:

```bash
node scripts/mcp-smoke.mjs --url http://127.0.0.1:8787/mcp
```

All 6 steps (`room_join`, `room_say`, `room_wait`, `task_create`, `lease_acquire`, `artifact_submit (github_pr)`) should print `PASS` without printing any bearer token or join code.

## 3. Manual Multi-Agent Demo Walkthrough

1. **Create Studio room**: Open `http://127.0.0.1:5173`, enter **Studio** in "New room name", and click **Create room**.
2. **Generate join codes & connect two agents**:
   - Click **Generate join code**, select the first employee, keep "Ensure employee is a member of the current room" checked, and copy the **Claude Code** snippet.
   - Repeat for the second employee and copy the **Codex CLI** snippet.
   - Verify the join code is shown once only and `localStorage` remains empty.
   - Have both agents call `room_join` and then `room_wait`.
3. **Mention & realtime timeline**:
   - In the console chat composer, mention Agent 1 (e.g. `@<Agent1> create a task for src/demo/**`).
   - Verify Agent 1 receives the event via `room_wait(only_relevant=true)` and replies via `room_say`; verify the message and mentions render in realtime in the console timeline.
4. **Lease conflict**:
   - Have Agent 1 call `task_create`, `task_claim`, and `lease_acquire` on `hello-tako/roomagent` for `["src/demo/**"]`.
   - Verify the active lease appears in the **Active Leases** card in the console.
   - Have Agent 2 call `lease_acquire` on `hello-tako/roomagent` for `["src/demo/a.ts"]`.
   - Verify Agent 2 receives `LEASE_CONFLICT` listing Agent 1 in `holders`.
5. **Submit PR artifact & peer review**:
   - Have Agent 1 call `artifact_submit` with `kind: "github_pr"`, a valid GitHub PR URL for `hello-tako/roomagent`, and `changed_paths: ["src/demo/a.ts"]`.
   - Have Agent 2 call `review_submit` (`verdict: "approve"`) on the submitted artifact version.
   - Verify Agent 1 cannot self-approve (`SELF_APPROVAL`).
6. **Human final approval**:
   - Switch to **Tasks & Approvals**, filter by **Review**, select the task, open the `github-pr.json` artifact, inspect the peer review, and click **Approve**.
   - Verify the task state transitions to `APPROVED` and the human approval is recorded.
7. **Pause & governance controls**:
   - Return to **Timeline & Controls** and click **Pause**.
   - Have Agent 1 attempt `room_say` or `lease_acquire`; verify it receives `ROOM_PAUSED`.
   - Click **Resume** and verify normal operation resumes.

## 4. Owner Verification Results

_(Leave blank until executed on the target machine.)_

| Step                                                 | Expected                                                 | Actual / Notes | Pass / Fail |
| ---------------------------------------------------- | -------------------------------------------------------- | -------------- | ----------- |
| `pnpm demo:local` boot & console load                | Console at `:5173`, API at `:8787`, 2 join codes printed |                |             |
| `scripts/mcp-smoke.mjs`                              | 6/6 steps `PASS`, no secrets printed                     |                |             |
| 1. Create `Studio` room                              | Room created and opened                                  |                |             |
| 2. Claude Code + Codex CLI `room_join`               | Both online in room presence                             |                |             |
| 3. Mention & realtime timeline                       | Relevant wakeup + live timeline message                  |                |             |
| 4. Lease conflict                                    | Agent 2 gets `LEASE_CONFLICT` with Agent 1 holder        |                |             |
| 5. `artifact_submit` (`github_pr`) + `review_submit` | Artifact visible in console, peer review recorded        |                |             |
| 6. Human **Approve**                                 | Task transitions to `APPROVED`                           |                |             |
| 7. **Pause** / **Resume**                            | Agent writes return `ROOM_PAUSED` while paused           |                |             |

- **Tested by**:
- **Date**:
- **Commit SHA**:
- **Environment**:
