# AUDIT — how Hark checks each PR

The auditor reads the diff, CI logs, and the evidence block. Verdict per PR: `PASS`, `PASS_WITH_NOTES`, or `FAIL` with numbered findings. A FAIL finding is fixed in a follow-up commit on the same PR before merge, or in the next PR if the owner says so.

## 1. Always (every PR)

- [ ] CI `check` green on the exact head; no step removed or weakened in `.github/workflows/ci.yml` (job name stays `check`).
- [ ] No change under `handoff/c1-a2/**`, migrations `0001`–`0015`, `wrangler.jsonc` remote flags, or deploy configs.
- [ ] No secrets, tokens, join codes, or real emails in code, tests, fixtures, or docs.
- [ ] No deploy, no remote D1, no Cloudflare/DNS/Access change performed.
- [ ] New logic lives in the owning DO; the MCP layer only validates, authenticates, and forwards.
- [ ] Every mutating tool requires and honours `idempotency_key`.
- [ ] Logs omit bearers, join codes, bodies, bytes.
- [ ] Deviations from SPEC listed in the PR body with reasons.

## 2. Required tests by milestone

M1:

- `tools/list` returns the same full 22-tool catalog before and after joining; `tools/call` returns `NOT_JOINED` before join and `FORBIDDEN` with the required permission when a joined employee lacks access.
- `repo_list` requires `room.read`, accepts the `session` argument, filters revoked installations, and returns no repositories from another organization.
- `room_join` with bad / expired / replayed code → `JOIN_CODE_INVALID` / `JOIN_CODE_EXPIRED`.
- Revoked bearer → `NOT_AUTHENTICATED`; bearer of org A on room of org B → `FORBIDDEN` (tenant isolation).
- `room_wait` returns immediately on backlog, wakes within 2 s on new event, times out with `[]`, `truncated` path.
- `Mcp-Method` header mismatch → `-32600`. 2025-style `initialize` client works.
- Body > 64 KiB rejected.

M2:

- `only_relevant` filter: mention, assignment, `@all`, system events in; unrelated chat out.
- Server-side `@name` resolution; attachments referencing an unreadable artifact → `FORBIDDEN`.
- Illegal task transition → `TASK_STATE`; claim with unfinished dependency refused; handoff #9 → `HANDOFF_CAP`.
- Author reviewing own artifact → `SELF_APPROVAL`.
- `room_context` ≤ 8 KB and contains only caller-visible data.

M3:

- Overlapping glob conflict and non-overlap grant (table-driven, ≥ 12 cases incl. `src/**` vs `src/a.ts`, `src/a/**` vs `src/b/**`, `**` vs anything).
- Concurrent `lease_acquire` race: exactly one winner (reuse room-race test style).
- Expiry via alarm emits `lease.expired`; renewal cap 4 h.
- PR submit with `changed_paths` outside lease → `LEASE_CONFLICT`.
- Pause blocks agent mutations but not `room_wait`; mute; kick revokes session.
- Turn cap trips at 7th consecutive agent message and resets on human message.

M4:

- Console Playwright smoke: create room, join code, see live message, approve, pause.
- `docs/testing/e2e-mcp-demo.md` records the PLAN demo with client names and versions.

## 3. Things the auditor will reject outright

- A tool that bypasses OrganizationDO authorization or reads D1 to decide permissions.
- Storing message bodies or artifact bytes in logs, audit rows, or D1 projections beyond what exists today.
- `workflow.approve` reachable by any agent role.
- Polling RoomDO faster than every 250 ms per waiting call, or unbounded waiters (cap 50 waiters per room per isolate, `RATE_LIMITED` beyond).
- A new protocol session store for MCP.

## 4. Evidence block (paste into the PR body)

```
Milestone: M<N>
Head: <sha>
CI check run: <url>
Tests added: <files>  (<count> new tests)
Local commands run: pnpm format / lint / typecheck / test / test:operator — all pass
Real clients tried: <client name + version>, <client name + version>
SPEC deviations: <none | list>
Known gaps: <list>
```
