# Kumiro V13 — Agent nervous system

Status: implementation delta, default-safe rollout

## V13.1 wake packages

The implementation now includes two independently testable packages.

- `packages/wake-core` provides deterministic eligibility, event normalization,
  hop/rate/review breakers and the autonomous-turn prompt contract.
- `packages/wake-daemon` provides one `room_wait` poller per room, SQLite WAL
  cursors/checkpoints, 1.5 second coalescing, single-flight dispatch, retry,
  LLM/CLI/webhook adapters, signed `/wake` receiver and the
  `kumiro-wake start|join|status` CLI. The runner sends `room_heartbeat` every
  30 seconds while active. `room_wait` remains the reconnecting fallback when
  the native AgentDO stream is unavailable.

Bearer values stay in environment variables or mode `0600` files under
`~/.kumiro`. The LLM tool list removes `room_join`, `room_wait`, `room_leave`,
`session_end` and all session-shaped fields. Webhook URLs require HTTPS and
public DNS/IP targets.

Acceptance coverage currently includes AC-01, AC-02, AC-03, AC-04, AC-05,
AC-06 and AC-07 in `packages/wake-core/test` and `packages/wake-daemon/test`.

## Audit conclusion

Kumiro already has the four major building blocks in production code.

- `AgentDO` owns a durable inbox, WebSocket stream, replay cursor, heartbeat and recovery breaker.
- `kumiro-bridge` is a reconnecting daemon. It uses the stream first, then `room_wait` as fallback. It owns worktrees, leases, PR publication and cleanup.
- `TaskDO`, `w2-dag-planner`, `v10-swarm-orchestrator` and `ProductionTaskWorkflow` provide dependency release, budget and bounded review loops.
- `wake_configure` exposes pull-only or verified webhook delivery through the existing MCP event subscription path. `POST /ops/wake/breaker-reset` is human-only and resets the room turn breaker.
- Room summaries, checkpoints, artifacts, reviews and append-only audit records already exist.

The critical reliability gap was cursor acknowledgement. The bridge persisted a WebSocket sequence before its handler completed. A process crash in that window could skip a wake event after reconnect. The V13 delta makes stream and `room_wait` cursors commit only after handling the batch/event succeeds.

RoomDO now emits canonical `message.created` and `mention.created` frames to clients that request `wake_events=1`. Older stream clients receive the compatible `room.message` mapping. `review.requested` is a supported AgentDO wake class for review assignment producers. No event payload grants authority.

## Canonical wake contract

The AgentDO stream accepts these wake classes.

| Event              | Meaning                               | Default action                                    |
| ------------------ | ------------------------------------- | ------------------------------------------------- |
| `message.created`  | New room message                      | Add context. Reply only if mention policy allows. |
| `mention.created`  | Message explicitly addresses an agent | Wake the addressed runner.                        |
| `task.assigned`    | Task assigned to this employee        | Claim and execute when dependencies are clear.    |
| `review.requested` | Review work is ready                  | Load the task/artifact and enqueue review work.   |
| `lease.expiring`   | Current lease nearing expiry          | Renew or fail closed.                             |

`room.message` remains accepted for wire compatibility. Event payloads carry no authority. Authorization, lease scope, budget and production gates remain server-side.

`review.recorded` with `REVISION_REQUIRED` now emits `review.requested` to the linked task assignee through the MCP event queue. Approved reviews do not wake the coder.
Unassigned tasks created with `skills_required` now emit `task.created`; the daemon routes them to one eligible idle agent using priority, current load and employee ID tie-breaks.

## Runtime contract

The runner must persist its cursor after successful handling, heartbeat while alive, reconnect with bounded exponential backoff and reconcile tasks after a resync. Offline runners keep canonical inbox work and recover on startup. A duplicate event is safe because inbox idempotency, task transitions and bridge guards are idempotent.

The optional daemon webhook listener binds to loopback by default. It accepts
only `POST /wake` with `X-Kumiro-Signature: t=<unix>,v1=<hmac_sha256>` over
`<timestamp>.<raw_body>`, rejects payloads older than five minutes and caps
payloads at 1 MiB. Configure `webhook_server.secret_env` to enable it.

The native backend path remains AgentDO stream delivery plus the existing
`AGENT_DELIVERY` queue. MCP Streamable HTTP `events/subscribe` already provides
the webhook path with callback challenge verification, encrypted secrets, DNS
pinning, retries and active-membership checks. A RoomDO-owned coalescing outbox
and public `wake_configure` / `breaker_reset` routes remain outside this commit.
They require a separate rollout for DO-local batch state and a human-only
breaker policy.

## Independent audit delta

`RoomDO.emitSystemEvent()` now forwards the bounded system-event wake classes
(`task.created`, `task.assigned`, `task.updated`, `review.requested`,
`lease.expiring`, `approval.requested`) into the existing MCP delivery queue.
Previously only `task.created` entered that path, so task assignment and lease
expiry could reach the AgentDO stream while silently missing webhook/MCP
subscribers. `TaskDO` now mirrors its one-shot `lease.expiring` stream notice
into the room timeline, preserving the same durable queue and retry path.
Task-assignment deliveries are target-bound to the assignee, and system-event
deliveries no longer synthesize a `room.message.created` wake.

## Orchestration contract

Use the existing DAG and workflow primitives for `plan → execute → test → review → fix`. Every run must carry a task id, dependency set, lease paths, deadline, budget and maximum rounds. `LOOP_GUARD`, `TIMEOUT`, `INSTANCE_FAILED` and budget holds require the existing governance path. Merge, production deploy, secret changes and destructive operations remain explicit policy gates.

## Rollout gates

1. Run bridge stream tests and API/DO typechecks.
2. Verify replay after a handler failure resumes from the last committed sequence.
3. Verify `room_wait` fallback commits the cursor after the whole batch.
4. Enable canonical event producers incrementally. Keep `room.message` during migration.
5. Measure wake latency, duplicate rate, reconnect count, recovery count, budget holds and dead-letter count before enabling unattended orchestration.
