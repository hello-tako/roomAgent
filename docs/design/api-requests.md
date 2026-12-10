# UI V1 — Deferred API Requests

Per the UI V1 file boundary rules, no backend routes (`apps/api/**`, `durable-objects/**`, `packages/**`) were modified. Where the UI V1 design specifies fields not yet returned by the existing control-plane API, the Console degrades gracefully with clear "not provided / unsupported" indicators.

The following additive API enhancements are requested for a follow-up backend cycle:

1. **Structured `target_paths` on `POST /orgs/:orgId/tasks`**
   - _Current behavior_: Create Task accepts `title`, `objective`, `room_id`, `assignee_id`. UI V1 currently appends optional target file paths cleanly to `objective`.
   - _Requested_: Optional `target_paths?: string[]` stored on the task record and surfaced on `TaskListItem` / `TaskDetailResponse`.

2. **GitHub PR branch name & per-file diff line counts on `GET /orgs/:orgId/tasks/:taskId`**
   - _Current behavior_: `TaskDetailResponse.artifacts[]` exposes `github_repo_full_name`, `github_pr_number`, `github_head_sha`, `github_ci_state`, `github_review_state`, `github_mergeable`, `github_lease_check`, and `github_violation_paths_json`. UI V1 fetches artifact JSON content for `changed_paths`/`pr_url` and displays `+/− n/a` when per-file `additions`/`deletions` are absent.
   - _Requested_: Add `github_head_ref: string | null` and optional `changed_files: Array<{ path: string; additions: number; deletions: number }>` to PR artifact metadata.

3. **CI summary & primary PR number on `GET /orgs/:orgId/tasks` (`TaskListItem`)**
   - _Current behavior_: Kanban cards only have `TaskListItem` fields (`id`, `title`, `state`, `assignee_id`, `room_id`, `handoff_count`, `pause_reason`, `updated_at`), so CI badges are only available after opening task detail.
   - _Requested_: Include optional `latest_ci_state?: "pending" | "success" | "failure" | "unknown" | null` and `pr_number?: number | null` on `TaskListItem`.

4. **Task priority metadata (optional)**
   - _Current behavior_: Not present in the domain schema; omitted cleanly on Kanban cards rather than fabricated.
   - _Requested_: Optional `priority?: "low" | "medium" | "high" | "urgent"` if teams want priority badges on the board.
