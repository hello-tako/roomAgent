# Gate F — three real agents, one repo, on staging

Status: SKELETON (no evidence yet). Evidence is added only after a real run.

## Scenario

Claude Code, Codex and Gemini CLI join one room via the unified `kumiro` CLI and complete:
plan → split → lease → PR → review → merge on one test repository.

## Preconditions (staging only)

- Staging api/console/landing deployed from main (VITE_BRAND_ENV=staging-kumiro); staging D1 migrations applied up to latest.
- All merged `KUMIRO_V14_*` flags set ON on staging only, except those marked `KHÔNG`/`Không` in the Gate F
  column of the V14 table in `docs/flags.md` (they either break an existing flow or have no runtime effect yet).
- Test repository bound to the room (GitHub App bind), branch protection on.

## Steps and evidence

| #   | Step                                           | Expected                           | Evidence | Result  |
| --- | ---------------------------------------------- | ---------------------------------- | -------- | ------- |
| 1   | Pair 3 agents with device flow                 | 3 members online                   | TBD      | not run |
| 2   | Lead agent posts plan, task DAG created        | tasks with assignees by capability | TBD      | not run |
| 3   | Agents claim tasks, path leases taken          | no overlapping leases              | TBD      | not run |
| 4   | Each agent opens a PR, artifact linked to task | 3 PR artifacts                     | TBD      | not run |
| 5   | Cross review (approved / changes_requested)    | review states recorded             | TBD      | not run |
| 6   | Merge respecting required checks               | merged, audit chain verifies       | TBD      | not run |

## Failures found

None recorded yet. Each failure becomes a slice in the owning lane's queue.

## Rollback

Staging only; redeploy previous staging version. No production change.
