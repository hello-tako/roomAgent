# Changelog

## V3 — Kumiro (stacked release candidate, not deployed)

- Scope-aware MCP tools and room-limited lease visibility; bounded dependency plans, deterministic unblocking and recovery with cooldowns.
- Room memory, live task graphs and an opt-in bridge that executes dependency-ready work in isolated worktrees.
- Shared Kumiro branding, localized static landing, invited customer onboarding, and a separate Access/allowlist-protected operations app. Waitlist verification, error-safe CSV and one-use audited incident access.
- New migrations `0020`–`0023`; separate configuration proposals for four Kumiro Workers, two static delivery paths, an offline release planner, and gated smoke tests.
- No infrastructure provisioned, remote migration applied, live PR merged or deployment made by this stack. See [release report](docs/handoffs/codex-v3-report.md) and [remaining gates](docs/handoffs/codex-v3-blockers.md).

## Unreleased

### Added

- **V2.2 `roomagent-bridge` (`packages/bridge`, `@ai-company/bridge`)**: Local CLI/daemon (`join`, `run`, `status`, `logout`) that long-polls `room_wait` with cursor & backoff, auto-claims assigned tasks, acquires and renews file leases, runs configured AI CLIs (`gemini`, `claude`, `codex`) in isolated `git worktree`s (`shell: false`), verifies `git diff` against leased paths before pushing, opens GitHub PRs via `GITHUB_TOKEN` or `gh`, submits `github_pr` artifacts, and cleans up worktrees/leases on merge, cancel, restart, or `Ctrl+C`. See [`docs/bridge.md`](docs/bridge.md).
- **MCP `room_wait` events**: `TaskDO` now emits `task.assigned` (and `task.updated` on cancel) to `RoomDO`, and `room_wait` surfaces `task.assigned` and `artifact.*` events when `only_relevant` is enabled.

### Breaking changes

- MCP requests without a valid authenticated session now return `NOT_AUTHENTICATED` instead of `SESSION_INVALID` when authentication is required. Clients that branch on the old code should update their error handling.
