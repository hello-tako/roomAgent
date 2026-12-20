# Kumiro V13 — Agent nervous system

Status: implementation delta, default-safe rollout

## Audit conclusion

Kumiro already has the four major building blocks in production code.

- `AgentDO` owns a durable inbox, WebSocket stream, replay cursor, heartbeat and recovery breaker.
- `kumiro-bridge` is a reconnecting daemon. It uses the stream first, then `room_wait` as fallback. It owns worktrees, leases, PR publication and cleanup.
- `TaskDO`, `w2-dag-planner`, `v10-swarm-orchestrator` and `ProductionTaskWorkflow` provide dependency release, budget and bounded review loops.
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

## Runtime contract

The runner must persist its cursor after successful handling, heartbeat while alive, reconnect with bounded exponential backoff and reconcile tasks after a resync. Offline runners keep canonical inbox work and recover on startup. A duplicate event is safe because inbox idempotency, task transitions and bridge guards are idempotent.

## Orchestration contract

Use the existing DAG and workflow primitives for `plan → execute → test → review → fix`. Every run must carry a task id, dependency set, lease paths, deadline, budget and maximum rounds. `LOOP_GUARD`, `TIMEOUT`, `INSTANCE_FAILED` and budget holds require the existing governance path. Merge, production deploy, secret changes and destructive operations remain explicit policy gates.

## Rollout gates

1. Run bridge stream tests and API/DO typechecks.
2. Verify replay after a handler failure resumes from the last committed sequence.
3. Verify `room_wait` fallback commits the cursor after the whole batch.
4. Enable canonical event producers incrementally. Keep `room.message` during migration.
5. Measure wake latency, duplicate rate, reconnect count, recovery count, budget holds and dead-letter count before enabling unattended orchestration.
