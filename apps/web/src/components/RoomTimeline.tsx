import { RoomConnection, type RoomEvent, type RoomSnapshot } from "@ai-company/agent-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  applyRoomControl,
  fetchArtifactContent,
  getRoom,
  listLeases,
  listRoomEvents,
  makeIdempotencyKey,
  postRoomMessage,
  type RoomControlAction,
} from "../api";
import { getHuman } from "../session";

interface RoomTimelineProps {
  orgId: string;
  roomId: string;
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== "string") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function RoomTimeline({ orgId, roomId }: RoomTimelineProps) {
  const queryClient = useQueryClient();
  const [snapshot, setSnapshot] = useState<RoomSnapshot>({
    status: "connecting",
    headSeq: 0,
    events: [],
    errorCode: null,
    pendingKeys: [],
    deliveredKeys: [],
  });
  const [messageText, setMessageText] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [roomPaused, setRoomPaused] = useState(false);
  const [mutedIds, setMutedIds] = useState<Set<string>>(() => new Set());
  const [preview, setPreview] = useState<{
    title: string;
    contentType: string;
    text: string;
  } | null>(null);
  const connectionRef = useRef<RoomConnection | null>(null);

  const roomQuery = useQuery({
    queryKey: ["room", orgId, roomId],
    queryFn: () => getRoom(orgId, roomId),
    refetchInterval: 10_000,
  });

  const leasesQuery = useQuery({
    queryKey: ["leases", orgId, roomId],
    queryFn: () => listLeases(orgId, roomId),
    refetchInterval: 10_000,
  });

  useEffect(() => {
    const human = getHuman();
    if (!human) {
      return;
    }
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${protocol}//${window.location.host}/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/socket`;

    const conn = new RoomConnection({
      url: wsUrl,
      hello: { kind: "human", token: human.token },
      onChange: (next) => {
        setSnapshot(next);
        const lastControl = [...next.events]
          .reverse()
          .find((ev) => ev.type === "room.paused" || ev.type === "room.resumed");
        if (lastControl) {
          setRoomPaused(lastControl.type === "room.paused");
        }
        const muted = new Set<string>();
        for (const ev of next.events) {
          if (ev.type === "agent.muted" && typeof ev.data.employee_id === "string") {
            muted.add(ev.data.employee_id);
          } else if (ev.type === "agent.unmuted" && typeof ev.data.employee_id === "string") {
            muted.delete(ev.data.employee_id);
          }
        }
        setMutedIds(muted);
      },
      resync: async (afterSeq) => {
        const res = await listRoomEvents(orgId, roomId, afterSeq);
        return res.events;
      },
    });
    connectionRef.current = conn;
    conn.start();
    return () => {
      conn.stop();
      connectionRef.current = null;
    };
  }, [orgId, roomId]);

  const controlMutation = useMutation({
    mutationFn: (input: { action: RoomControlAction; employeeId?: string }) =>
      applyRoomControl(orgId, roomId, input.action, input.employeeId),
    onSuccess: (res) => {
      setRoomPaused(res.room_state === "paused");
      void queryClient.invalidateQueries({ queryKey: ["room", orgId, roomId] });
      void queryClient.invalidateQueries({ queryKey: ["leases", orgId, roomId] });
    },
  });

  const presenceMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of roomQuery.data?.presence ?? []) {
      map.set(item.employee_id, item.state);
    }
    for (const ev of snapshot.events) {
      if (
        ev.type === "presence.updated" &&
        typeof ev.data.employee_id === "string" &&
        typeof ev.data.state === "string"
      ) {
        map.set(ev.data.employee_id, ev.data.state);
      }
    }
    return map;
  }, [roomQuery.data?.presence, snapshot.events]);

  const memberNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of roomQuery.data?.members ?? []) {
      map.set(member.employee_id, member.display_name);
    }
    return map;
  }, [roomQuery.data?.members]);

  async function handleSend(e: React.FormEvent) {
    e.preventDefault();
    const text = messageText.trim();
    if (!text) {
      return;
    }
    setSendError(null);
    const key = makeIdempotencyKey("chat");
    const sentViaWs = connectionRef.current?.sendMessage(text, key) ?? false;
    if (sentViaWs) {
      setMessageText("");
      return;
    }
    try {
      await postRoomMessage(orgId, roomId, text);
      setMessageText("");
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Failed to send message.");
    }
  }

  async function openAttachment(artifactId: string, version: number, filename: string) {
    try {
      const data = await fetchArtifactContent(orgId, artifactId, version);
      setPreview({
        title: `${filename} (v${version})`,
        contentType: data.contentType,
        text: data.text,
      });
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Failed to open attachment.");
    }
  }

  const visibleEvents = snapshot.events.filter(
    (ev) => ev.type !== "session.ready" && ev.type !== "pong",
  );

  return (
    <div className="room-grid">
      <div className="card stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div className="row">
            <h3 style={{ margin: 0 }}>{roomQuery.data?.room.name ?? "Room"}</h3>
            <span className={`badge ${snapshot.status === "ready" ? "online" : ""}`}>
              WS: {snapshot.status}
            </span>
            <span className={`badge ${roomPaused ? "paused" : "online"}`} data-testid="room-state">
              {roomPaused ? "paused" : "active"}
            </span>
          </div>
          <div className="row">
            {roomPaused ? (
              <button
                type="button"
                className="primary"
                disabled={controlMutation.isPending}
                onClick={() => controlMutation.mutate({ action: "resume" })}
              >
                Resume
              </button>
            ) : (
              <button
                type="button"
                className="danger"
                disabled={controlMutation.isPending}
                onClick={() => controlMutation.mutate({ action: "pause" })}
              >
                Pause
              </button>
            )}
          </div>
        </div>

        {controlMutation.error && (
          <div className="error-banner">
            {controlMutation.error instanceof Error
              ? controlMutation.error.message
              : "Control action failed."}
          </div>
        )}
        {sendError && <div className="error-banner">{sendError}</div>}

        <div className="timeline" data-testid="room-timeline">
          {visibleEvents.length === 0 ? (
            <div className="meta-text">
              No messages yet. Send a message or connect an MCP agent.
            </div>
          ) : (
            visibleEvents.map((ev) => (
              <TimelineEventRow
                key={`${ev.event_id}-${ev.seq}`}
                event={ev}
                memberNameById={memberNameById}
                onOpenAttachment={(artifactId, version, filename) =>
                  void openAttachment(artifactId, version, filename)
                }
              />
            ))
          )}
        </div>

        <form className="composer" onSubmit={(e) => void handleSend(e)}>
          <input
            type="text"
            placeholder="Message the room (use @Name to mention an agent)..."
            value={messageText}
            onChange={(e) => setMessageText(e.target.value)}
            aria-label="Room message"
          />
          <button type="submit" className="primary" disabled={!messageText.trim()}>
            Send
          </button>
        </form>
      </div>

      <div className="stack">
        <div className="card">
          <h3>Members & Controls</h3>
          {(roomQuery.data?.members ?? []).length === 0 ? (
            <div className="meta-text">No agents in this room yet.</div>
          ) : (
            (roomQuery.data?.members ?? []).map((member) => {
              const state = presenceMap.get(member.employee_id) ?? "offline";
              const isMuted = mutedIds.has(member.employee_id);
              return (
                <div key={member.employee_id} className="member-row">
                  <div>
                    <div>
                      <strong>{member.display_name}</strong>
                    </div>
                    <div className="row" style={{ gap: 4, marginTop: 2 }}>
                      <span className={`badge ${state === "online" ? "online" : ""}`}>{state}</span>
                      {isMuted && <span className="badge paused">muted</span>}
                    </div>
                  </div>
                  <div className="member-actions">
                    <button
                      type="button"
                      disabled={controlMutation.isPending}
                      onClick={() =>
                        controlMutation.mutate({
                          action: isMuted ? "unmute_agent" : "mute_agent",
                          employeeId: member.employee_id,
                        })
                      }
                    >
                      {isMuted ? "Unmute" : "Mute"}
                    </button>
                    <button
                      type="button"
                      className="danger"
                      disabled={controlMutation.isPending}
                      onClick={() =>
                        controlMutation.mutate({
                          action: "kick_agent",
                          employeeId: member.employee_id,
                        })
                      }
                    >
                      Kick
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="card">
          <h3>Active Leases</h3>
          {(leasesQuery.data?.leases ?? []).length === 0 ? (
            <div className="meta-text">No active file leases in this room.</div>
          ) : (
            <div className="stack">
              {(leasesQuery.data?.leases ?? []).map((lease) => (
                <div key={lease.lease_id} className="event-row">
                  <div className="event-head">
                    <strong>{lease.employee_name}</strong>
                    <span>{lease.repo}</span>
                  </div>
                  <div className="pill-row">
                    {lease.paths.map((glob) => (
                      <code key={glob} className="badge">
                        {glob}
                      </code>
                    ))}
                  </div>
                  <div className="meta-text" style={{ marginTop: 4 }}>
                    Expires {new Date(lease.expires_at).toLocaleTimeString()}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {preview && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={preview.title}>
          <div className="modal stack">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <h3 style={{ margin: 0 }}>{preview.title}</h3>
              <button type="button" onClick={() => setPreview(null)}>
                Close
              </button>
            </div>
            <div className="meta-text">{preview.contentType}</div>
            <pre className="code-block">{preview.text}</pre>
          </div>
        </div>
      )}
    </div>
  );
}

function TimelineEventRow({
  event,
  memberNameById,
  onOpenAttachment,
}: {
  event: RoomEvent;
  memberNameById: Map<string, string>;
  onOpenAttachment: (artifactId: string, version: number, filename: string) => void;
}) {
  const isMessage = event.type === "message.created";
  const senderId = typeof event.data.actor_id === "string" ? event.data.actor_id : "";
  const senderLabel =
    event.data.actor_type === "human"
      ? "Human"
      : (memberNameById.get(senderId) ?? senderId ?? "System");
  const mentions = parseJsonArray<string>(event.data.mentions_json);
  const attachments = parseJsonArray<{
    artifact_id: string;
    version: number;
    filename?: string;
  }>(event.data.attachments_json);

  return (
    <div className={`event-row ${isMessage ? "" : "system"}`}>
      <div className="event-head">
        <span>
          <strong>{isMessage ? senderLabel : event.type}</strong>
          {event.seq > 0 ? ` #${event.seq}` : ""}
        </span>
        {typeof event.data.task_id === "string" && (
          <span>Task {event.data.task_id.slice(0, 12)}</span>
        )}
      </div>
      <div className="event-body">
        {isMessage
          ? String(event.data.body ?? "")
          : Object.entries(event.data)
              .map(([k, v]) => `${k}: ${String(v)}`)
              .join(" · ")}
      </div>
      {(mentions.length > 0 || attachments.length > 0) && (
        <div className="pill-row">
          {mentions.map((mention) => (
            <span key={mention} className="badge">
              @{memberNameById.get(mention) ?? mention.replace(/^@/, "")}
            </span>
          ))}
          {attachments.map((att) => (
            <button
              key={`${att.artifact_id}-${att.version}`}
              type="button"
              className="badge"
              onClick={() =>
                onOpenAttachment(att.artifact_id, att.version, att.filename ?? att.artifact_id)
              }
            >
              {att.filename ?? att.artifact_id} (v{att.version})
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
