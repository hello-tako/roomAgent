# RoomAgent MCP Gateway v1 — spec package

Owner: hello-tako. Author/auditor: Hark. Builder: the implementing agent.
Written 2026-12-09.

Read in order:

1. `PLAN.md` — milestones, order, definition of done for each.
2. `SPEC.md` — the protocol: endpoints, auth, tools, schemas, errors, state.
3. `AUDIT.md` — what the auditor checks on every PR. Build to pass it.

Rules for the builder:

- One PR per milestone, branch `feat/mcp-m<N>-<slug>`, base `main`.
- Merge policy: merge when CI job `check` is green on the exact head (see `docs/STATUS.md`). Post the audit evidence block (AUDIT.md §4) in the PR body before merging.
- Do not deploy anything. Do not touch `handoff/c1-a2/**`, migrations `0001`–`0015`, or Cloudflare resources. New migrations start at `0016`.
- If the spec is wrong or blocks you, write the deviation in the PR body under `Deviations` with the reason. Do not silently change behaviour.
