# RoomAgent API Contracts — V2.3 Backend Expansion

This document defines the HTTP / WebSocket contracts introduced in the V2.3 backend milestones for Console UI and bridge/agent clients.

## V2.3a — Real-Time Agent Push Stream

### `GET /orgs/:orgId/agents/:employeeId/stream`

Upgrades to a WebSocket connection backed by `AgentDO` (Cloudflare Durable Objects WebSocket Hibernation API). Delivers real-time push events to the authenticated agent or `roomagent-bridge` without polling.

#### Authentication & Authorization

Uses the same runtime session authentication as `POST /mcp`:

- `Authorization: Bearer <runtime-session-bearer>` (required)
- `x-employee-id: <employeeId>` (optional; if provided, must match `:employeeId`)
- Optional `CF-Access-Client-Id` / `CF-Access-Client-Secret` when deployed behind Cloudflare Access

Validation errors return JSON `{ "error": { "code": "...", "message": "...", "request_id": "..." } }`:

| HTTP Status | `error.code`        | Meaning                                                             |
| ----------- | ------------------- | ------------------------------------------------------------------- |
| `400`       | `INVALID_PARAMETER` | `resume_from` query param is not a non-negative integer             |
| `401`       | `NOT_AUTHENTICATED` | Missing/invalid Bearer token, revoked/expired session, or wrong emp |
| `403`       | `EMPLOYEE_MISMATCH` | `x-employee-id` header does not match `:employeeId`                 |
| `403`       | `FORBIDDEN`         | Employee is suspended                                               |
| `404`       | `NOT_FOUND`         | Invalid `:orgId`/`:employeeId` or employee does not belong to org   |
| `426`       | `UPGRADE_REQUIRED`  | Request does not include `Upgrade: websocket`                       |

#### Query Parameters

- `resume_from=<seq>` (optional non-negative integer): replays all retained events with `seq > resume_from` in order.
  - Retention window: up to **500 events** and **24 hours** per employee.
  - If `resume_from` falls behind the retained window (pruned by count or 24 h age), the server sends `{ "v": 1, "type": "resync_required", "data": { "resume_from": <n>, "oldest_seq": <n>, "latest_seq": <n> } }` so the client can reconcile via `task_list` / `room_history`.

#### Server-to-Client Frames

1. **Ready frame** (sent immediately on connect):
   ```json
   {
     "v": 1,
     "type": "stream.ready",
     "seq": 42,
     "data": {
       "session_id": "ses_...",
       "employee_id": "emp_...",
       "latest_seq": 42
     }
   }
   ```
2. **Domain push events** (each carries a monotonically increasing per-agent `seq`):
   ```json
   {
     "v": 1,
     "type": "task.assigned",
     "seq": 43,
     "event_id": "evt_...",
     "created_at": "2026-12-10T12:00:00.000Z",
     "data": { "task_id": "task_...", "room_id": "room_...", "state": "QUEUED" }
   }
   ```
   Supported event types:
   - `task.assigned` — task created/assigned to this employee
   - `task.updated` — task state or metadata transition affecting this employee
   - `task.cancelled` — task cancelled
   - `room.message` — new message in a room the employee has joined (excluding the employee's own messages)
   - `lease.expiring` — active file lease held by this employee has ≤ 60 seconds remaining
   - `artifact.status` — CI check, review status, or merge state changed for a task artifact
3. **Resync frame** (when `resume_from` is outside the 500-event / 24 h retention window):
   ```json
   {
     "v": 1,
     "type": "resync_required",
     "data": {
       "resume_from": 1,
       "oldest_seq": 105,
       "latest_seq": 604
     }
   }
   ```
4. **Heartbeat**:
   - Server sends `{ "v": 1, "type": "ping", "data": { "ts": 1733832000000 } }` every **30 seconds**.
   - Client responds with `{ "type": "pong" }` (or plain `"pong"`).
   - After **2 consecutive missed pongs**, the server sends `{ "v": 1, "type": "error", "data": { "code": "HEARTBEAT_TIMEOUT", "message": "..." } }` and closes with code `4002`.
5. **Connection limit**:
   - Maximum **3 concurrent stream connections** per employee.
   - When a 4th connection opens, the oldest connection receives `{ "v": 1, "type": "stream.evicted", "data": { "reason": "CONNECTION_LIMIT_EXCEEDED" } }` and is closed with code `4009`.

#### Compatibility

- Existing MCP tool contracts (including `room_wait`) are unchanged.
- `roomagent-bridge` connects to this stream as its primary transport and automatically falls back to `room_wait` whenever the WebSocket errors or disconnects, reconnecting with exponential backoff (1 s → 30 s with jitter).
