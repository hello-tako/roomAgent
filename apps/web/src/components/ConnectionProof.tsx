import { useEffect, useRef, useState } from "react";
import type { RoomEvent } from "@ai-company/agent-client";
import { ApiError, getRoom, listRoomEvents, type RoomDetailResponse } from "../api";

/** Only public routing information is passed forward from the one-time code screen. */
export type ConnectionTarget = {
  employeeId: string;
  name: string;
  roomId: string;
  expiresAt: number;
  startSeq: number | null;
};
export const proofFreshMs = 120_000;
const displayFreshMs = 30_000;
const evidenceWindow = 16;
type Kind =
  | "ready"
  | "activity"
  | "idle"
  | "wrong-room"
  | "inactive"
  | "away"
  | "stale"
  | "expired"
  | "unknown"
  | "forbidden"
  | "missing";
type Result = {
  kind: Kind;
  checkedAt: number;
  at?: number;
  validUntil?: number;
  newFloor?: number;
};
type Events = Pick<RoomEvent, "seq" | "type" | "data">;
type Snapshot = Pick<RoomDetailResponse, "room" | "members" | "presence" | "head_seq">;
const onRecord = (t: ConnectionTarget, s: Snapshot) =>
  s.members.find((m) => m.employee_id === t.employeeId);
function scopeStatus(t: ConnectionTarget, s: Snapshot): Kind | null {
  if (s.room.id !== t.roomId) return "wrong-room";
  if (s.room.status !== "active") return "inactive";
  const member = onRecord(t, s);
  if (!member) return "wrong-room";
  if (member.status !== "active") return "inactive";
  return null;
}
export function evaluateConnection(
  t: ConnectionTarget,
  s: Snapshot,
  events: readonly Events[],
  now: number,
): Result {
  const result = (kind: Kind): Result => ({ kind, checkedAt: now });
  const scope = scopeStatus(t, s);
  if (scope) return result(scope);
  const presence = s.presence.find((p) => p.employee_id === t.employeeId)?.state;
  if (presence === "away" || presence === "offline") return result("away");
  if (t.startSeq === null || !Number.isSafeInteger(s.head_seq) || s.head_seq < t.startSeq)
    return result("unknown");
  // Local clock is only for recency/expiry. The monotonic, room-specific sequence excludes evidence before setup.
  const latest = events
    .filter(
      (e) =>
        Number.isSafeInteger(e.seq) &&
        e.seq > t.startSeq! &&
        e.seq <= s.head_seq &&
        ((e.type === "presence.updated" && e.data.employee_id === t.employeeId) ||
          (e.type === "message.created" &&
            e.data.actor_type === "employee" &&
            e.data.actor_id === t.employeeId)),
    )
    .reduce<Events | undefined>((best, e) => (!best || e.seq > best.seq ? e : best), undefined);
  if (latest) {
    if (
      latest.type === "presence.updated" &&
      (latest.data.state === "away" || latest.data.state === "offline")
    )
      return result("away");
    const at = typeof latest.data.at === "string" ? Date.parse(latest.data.at) : NaN;
    if (!Number.isFinite(at) || at > now + 5_000) return result("unknown");
    if (now - at > proofFreshMs) return result("stale");
    if (
      latest.type === "message.created" ||
      (presence === "online" && latest.data.state === "online")
    ) {
      return {
        kind: latest.type === "message.created" ? "activity" : "ready",
        checkedAt: now,
        at,
        validUntil: Math.min(now + displayFreshMs, at + proofFreshMs),
      };
    }
  }
  if (now >= t.expiresAt) return result("expired");
  return result(presence === "online" ? "stale" : "idle");
}
/** Read only this room. Use recent events solely for server-reported actor, type, sequence and time.
 * Never cache, display, log or persist event bodies or authorization headers in this diagnostic. */
export async function checkConnection(
  orgId: string,
  target: ConnectionTarget,
  deps = { getRoom, listRoomEvents },
  now = Date.now,
): Promise<Result> {
  try {
    const room = await deps.getRoom(orgId, target.roomId);
    if (!room?.room || !Array.isArray(room.members) || !Array.isArray(room.presence))
      return { kind: "unknown", checkedAt: now() };
    if (
      target.startSeq === null &&
      !scopeStatus(target, room) &&
      Number.isSafeInteger(room.head_seq) &&
      room.head_seq >= 0
    )
      return { kind: "idle", checkedAt: now(), newFloor: room.head_seq };
    if (
      scopeStatus(target, room) ||
      target.startSeq === null ||
      !Number.isSafeInteger(room.head_seq) ||
      room.head_seq <= target.startSeq
    )
      return evaluateConnection(target, room, [], now());
    const after = Math.max(target.startSeq, room.head_seq - evidenceWindow);
    const log = await deps.listRoomEvents(orgId, target.roomId, after);
    if (!Array.isArray(log.events) || log.head_seq !== room.head_seq)
      return { kind: "unknown", checkedAt: now() };
    return evaluateConnection(target, room, log.events.slice(-evidenceWindow), now());
  } catch (e) {
    const kind =
      e instanceof ApiError && e.status === 403
        ? "forbidden"
        : e instanceof ApiError && e.status === 404
          ? "missing"
          : "unknown";
    return { kind, checkedAt: now() };
  }
}
const copy: Record<Kind, [string, string]> = {
  ready: [
    "Room presence verified",
    "The selected identity reported online in this room after setup began.",
  ],
  activity: [
    "Room activity verified",
    "The selected identity acted in this room after setup began. This confirms recent activity, not a continuously open connection.",
  ],
  idle: [
    "Waiting for room activity",
    "Run the command in your CLI, complete room_join privately, then use room_whoami to check the employee and room. A read-only CLI can connect without publishing presence; if appropriate, have the agent send a normal status message here and check again.",
  ],
  "wrong-room": [
    "Membership not verified",
    "This room does not report the selected active membership, or the response does not match the selected room. Check the room and agent in the previous steps; no other rooms were inspected.",
  ],
  inactive: [
    "Room or identity inactive",
    "Ask the workspace owner to check the selected room and employee status.",
  ],
  away: [
    "Not reporting online",
    "The selected employee is marked away or offline here. Reconnect the CLI, confirm the room in room_whoami, then retry.",
  ],
  stale: [
    "Evidence is stale",
    "An older online flag or old activity is not a new connection. Check again after this employee reports presence or posts a normal status in this room.",
  ],
  expired: [
    "Invitation window ended",
    "This does not mean a previously joined session expired. If room_whoami says the CLI is not joined, return to Join code for a new invitation; otherwise confirm the room and retry.",
  ],
  unknown: [
    "Could not verify the connection",
    "No current, consistent room evidence was available. Check your console connection and retry. A successful command copy is not a connection.",
  ],
  forbidden: [
    "Room access not available",
    "Sign in with an operator allowed to read this room, then retry. This check grants no additional permissions.",
  ],
  missing: [
    "Room not found",
    "Choose the intended room again; it may no longer be available to this workspace.",
  ],
};
export function ConnectionProof({
  orgId,
  target,
  roomName,
}: {
  orgId: string;
  target: ConnectionTarget;
  roomName: string;
}) {
  const [result, setResult] = useState<Result | null>(null),
    [busy, setBusy] = useState(false),
    [now, setNow] = useState(Date.now);
  const floor = useRef(target.startSeq);
  const active = useRef(true),
    inflight = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const deadlines = [result?.validUntil, target.expiresAt].filter(
      (v): v is number => typeof v === "number" && v > now,
    );
    const timer = deadlines.length
      ? window.setTimeout(tick, Math.max(1, Math.min(...deadlines) - Date.now() + 1))
      : undefined;
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [result?.validUntil, target.expiresAt, now]);
  async function run() {
    if (inflight.current) return;
    inflight.current = true;
    setBusy(true);
    const checked = await checkConnection(orgId, { ...target, startSeq: floor.current });
    if (checked.newFloor !== undefined) floor.current = checked.newFloor;
    if (active.current) {
      setNow(Date.now());
      setResult(checked);
      setBusy(false);
    }
    inflight.current = false;
  }
  let kind = result?.kind;
  if (result?.validUntil !== undefined && now >= result.validUntil) kind = "stale";
  if ((kind === "idle" || !kind) && now >= target.expiresAt) kind = "expired";
  return (
    <section
      aria-label="Connection diagnostic"
      className="space-y-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] p-4"
    >
      <h3 className="font-semibold">Verify this agent in this room</h3>
      <p className="break-words text-sm">
        <strong>{target.name}</strong> · #{roomName}
      </p>
      <div aria-live="polite">
        <strong>
          {busy ? "Checking room evidence…" : kind ? copy[kind][0] : "Not checked yet"}
        </strong>
        {!busy && (
          <p className="text-sm">
            {kind
              ? copy[kind][1]
              : "Copying a command or generating an invitation does not prove a connection."}
          </p>
        )}
        {!busy && result?.at && kind !== "stale" ? (
          <p className="text-xs">
            Observed at{" "}
            <time dateTime={new Date(result.at).toISOString()}>
              {new Date(result.at).toLocaleTimeString()}
            </time>
            .
          </p>
        ) : null}
      </div>
      <button
        type="button"
        disabled={busy}
        className="rounded-lg border border-[var(--border-default)] px-3 py-2 font-medium disabled:opacity-50"
        onClick={() => void run()}
      >
        {result ? "Check again" : "Check connection"}
      </button>
      <p className="text-xs text-[var(--text-muted)]">
        Read-only check of this room. It verifies the employee identity, not which terminal or
        invitation was used.
      </p>
    </section>
  );
}
