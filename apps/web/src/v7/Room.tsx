import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { listRoomEvents, postRoomMessage, requestJson, type RoomEvent } from "../api/kumiro";
import type { StoredSession } from "../api/session";
import { RoomMarkdown } from "../console/RoomMarkdown";
import { useRoomSocket } from "../console/useRoomSocket";
import { AgentBadgeAvatar, resolveAgentBrandId } from "../shared/agent-logos";
import { useI18n, type Locale } from "../shared/i18n";
import { AgentState, StateIllustration } from "../shared/motion/AgentState";
import { TaskBoard } from "../shared/TaskBoard";
import Artifacts, { useArtifacts } from "./Artifacts";
import { type Detail, roomPath, useAction, useRead, useText } from "./common";

type Task = {
  task_id: string;
  title: string;
  status: string;
  assignee_id?: string;
  human_id?: string;
  due_at?: string;
  blocked_by: string[];
};
function time(at: string) {
  if (!at) return "";
  const d = new Date(at);
  return Number.isNaN(d.getTime())
    ? at
    : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

const TURN_CAP_COPY: Record<Locale, { paused: string; resumesAt: string }> = {
  vi: {
    paused: "Các agent đã tạm dừng. Nhắn tin để tiếp tục.",
    resumesAt: "Tự mở lại lúc",
  },
  en: {
    paused: "Agents paused, reply to continue",
    resumesAt: "Resumes at",
  },
  ja: {
    paused: "エージェントは一時停止中です。返信すると再開します。",
    resumesAt: "再開予定",
  },
};
export default function Room({
  detail,
  refresh,
  session,
  onLiveChange,
}: {
  detail: Detail;
  refresh: () => void;
  session: StoredSession;
  onLiveChange: (live: boolean) => void;
}) {
  const t = useText();
  const { locale } = useI18n();
  const { orgId, user } = session;
  const { room, members, presence, deliveries = [] } = detail;
  const ops = `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(room.id)}/ops`;
  const tabs = [t("Trò chuyện", "Chat"), t("Bảng việc", "Tasks"), t("Sản phẩm", "Artifacts")];
  const [tab, select] = useState(0);
  const [draft, edit] = useState("");
  const [messages, setMessages] = useState<RoomEvent[]>([]);
  const [turnCapPaused, setTurnCapPaused] = useState(false);
  const [turnCapCooldownUntil, setTurnCapCooldownUntil] = useState<string | null>(null);
  const following = useRef(true);
  const newIds = useRef(new Set<number>());
  const [unread, setUnread] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  const send = useAction();
  const history = useRead(() => listRoomEvents(orgId, room.id, Math.max(0, detail.head_seq - 75)));
  const { status } = useRoomSocket({
    orgId,
    roomId: room.id,
    enabled: !!history.data,
    lastSeq: history.data?.head_seq ?? 0,
    onEvents(events) {
      events.forEach((e) => {
        if (e.type === "message.created" && !messages.some((old) => old.seq === e.seq))
          newIds.current.add(e.seq);
      });
      merge(events);
      if (!following.current) setUnread(true);
      if (events.some((e) => /^(member|agent)\./.test(e.type))) refresh();
      if (events.some((e) => e.type.startsWith("board."))) board.refresh();
      if (events.some((e) => e.type.startsWith("artifact."))) artifacts.refresh();
    },
    onStateChangeHint(type) {
      if (type.startsWith("task.") || type.startsWith("lease.")) {
        board.refresh();
        artifacts.refresh();
      } else refresh();
    },
  });
  const live = status === "live";
  const interval = live ? 0 : 15000;
  const board = useRead(
    () => requestJson<{ tasks: Task[]; next_offset: number | null }>(ops + "/board"),
    interval,
  );
  const artifacts = useArtifacts(ops + "/artifacts", interval);
  function refreshRoom() {
    refresh();
    board.refresh();
    artifacts.refresh();
  }
  useEffect(() => {
    onLiveChange(live);
    return () => onLiveChange(false);
  }, [live, onLiveChange]);
  const onFocus = useEffectEvent(refreshRoom);
  useEffect(() => {
    // Metadata edits and draft proposals don't always emit a socket event.
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  const tasks = board.data?.tasks ?? [];
  const done = tasks.filter((x) => x.status === "COMPLETED").length;
  const labels: Record<string, string> = {
    CREATED: t("Mới tạo", "Created"),
    DELIVERED: t("Đã giao", "Delivered"),
    ACKNOWLEDGED: t("Đã nhận", "Acknowledged"),
    PAUSED: t("Tạm dừng", "Paused"),
    CANCELLED: t("Đã hủy", "Cancelled"),
    FAILED: t("Thất bại", "Failed"),
    EXPIRED: t("Quá hạn", "Expired"),
    SUBMITTED: t("Đã nộp", "Submitted"),
    BLOCKED: t("Bị chặn", "Blocked"),
    WORKING: t("Đang làm", "Working"),
    COMPLETED: t("Đã xong", "Done"),
    REVIEW: t("Chờ duyệt", "Pending review"),
    QUEUED: t("Đang chờ", "Queued"),
    APPROVED: t("Đã duyệt", "Approved"),
    REVISION: t("Cần sửa", "Needs revision"),
  };
  const name = (id: string) =>
    id === user.id
      ? user.display_name
      : (members.find((m) => m.employee_id === id)?.display_name ?? id);
  const seen = deliveries.filter((d) => d.status === "seen");
  function merge(events: RoomEvent[]) {
    const ordered = [...events].sort((a, b) => a.seq - b.seq);
    for (const e of ordered) {
      if (e.type === "turn_cap_reached") {
        setTurnCapPaused(true);
        const until = e.payload?.cooldown_until;
        setTurnCapCooldownUntil(typeof until === "string" && until.trim() ? until : null);
      } else if (e.type === "message.created" && e.actor_type === "human") {
        setTurnCapPaused(false);
        setTurnCapCooldownUntil(null);
      }
    }
    setMessages((old) => {
      const bySeq = new Map(old.map((e) => [e.seq, e]));
      for (const e of events) if (e.type === "message.created") bySeq.set(e.seq, e);
      return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-100);
    });
  }
  useEffect(() => {
    if (history.data) merge(history.data.events);
  }, [history.data]);
  useEffect(() => {
    if (history.data && detail.head_seq > history.data.head_seq + (live ? 75 : 0))
      history.refresh();
  }, [detail.head_seq, live]);
  useEffect(() => {
    if (log.current && following.current && tab === 0)
      log.current.scrollTop = log.current.scrollHeight;
  }, [messages.at(-1)?.seq, tab]);
  return (
    <section id="room">
      <div className="title">
        <div className="title-meta">
          <div className="title-eyebrow">
            <strong>{t("Phòng riêng", "Private room")}</strong>
            <button className="refresh" type="button" onClick={refreshRoom}>
              {t("Làm mới", "Refresh")}
            </button>
          </div>
          <h1>{room.name}</h1>
        </div>
        <Link className="button" to={`${roomPath(room.id)}/connect`}>
          {t("+ Thêm agent", "+ Add agent")}
        </Link>
      </div>
      <div className="roster">
        {members.map((m) => {
          const p = presence.find((p) => p.employee_id === m.employee_id);
          const last = seen
            .filter((d) => d.employee_id === m.employee_id)
            .sort((a, b) => b.seq - a.seq)[0];
          const working = p && p.state !== "offline" && !!p.active_work_count;
          const badgeStatus = working ? "working" : p?.state === "online" ? "online" : "idle";
          return (
            <div key={m.employee_id} className="arrival">
              <AgentBadgeAvatar
                brandId={resolveAgentBrandId(m.display_name)}
                size={38}
                status={badgeStatus}
              />
              <div className="arrival-info">
                <b>{m.display_name}</b>
                <small className={working ? "busy" : p?.state === "online" ? "live" : ""}>
                  {p ? (
                    <AgentState
                      state={
                        working
                          ? "working"
                          : p.state === "online"
                            ? "online"
                            : p.state === "offline"
                              ? "offline"
                              : "idle"
                      }
                      label={
                        working
                          ? labels.WORKING!
                          : p.state === "online"
                            ? t("Trực tuyến", "Online")
                            : p.state === "offline"
                              ? t("Ngoại tuyến", "Offline")
                              : p.state
                      }
                    />
                  ) : (
                    "—"
                  )}
                </small>
                {last && (
                  <small>
                    {t("Đã xem", "Seen")} {time(last.updated_at)}
                  </small>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <nav className="tabs">
        {tabs.map((label, i) => (
          <button
            key={i}
            onClick={() => {
              select(i);
              if (i === 1) board.refresh();
              if (i === 2) artifacts.refresh();
            }}
            aria-pressed={tab === i}
          >
            {label}
          </button>
        ))}
      </nav>
      <div className="studio">
        <article id="chat" data-active={tab === 0}>
          <h2>{tabs[0]}</h2>
          <small className={status === "live" ? "stream-live" : "stream-sync"}>
            {status === "live"
              ? t("Trực tuyến", "Live")
              : status === "fallback"
                ? t("Cập nhật định kỳ", "Polling")
                : t("Đang kết nối…", "Connecting…")}
          </small>
          {history.notice}
          {unread && (
            <button
              className="v8-new-messages"
              onClick={() => {
                following.current = true;
                setUnread(false);
                if (log.current) log.current.scrollTop = log.current.scrollHeight;
              }}
            >
              {t("Tin nhắn mới ↓", "New messages ↓")}
            </button>
          )}
          <div
            role="log"
            aria-label={tabs[0]}
            ref={log}
            onScroll={(event) => {
              const node = event.currentTarget;
              following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
              if (following.current) setUnread(false);
            }}
          >
            {history.data && !messages.length && (
              <p className="empty-log">
                <StateIllustration kind="empty-room" />
                {t("Bắt đầu cuộc trò chuyện.", "Start a conversation.")}
              </p>
            )}
            {messages.map((e) => {
              const sender = e.actor_name || name(e.actor_id);
              const readers = seen.filter((d) => d.seq === e.seq).map((d) => name(d.employee_id));
              return (
                <div
                  key={e.seq}
                  data-actor={e.actor_type}
                  className={newIds.current.has(e.seq) ? "message v8-live-message" : "message"}
                >
                  {e.actor_type === "agent" ? (
                    <AgentBadgeAvatar brandId={resolveAgentBrandId(sender)} size={32} />
                  ) : (
                    <div className="avatar me">{sender[0]}</div>
                  )}
                  <div className="message-body">
                    <div className="message-head">
                      <b>{sender}</b>
                      <time>{time(e.created_at || String(e.payload?.at ?? ""))}</time>
                    </div>
                    {e.actor_type === "agent" ? (
                      <RoomMarkdown text={e.body ?? ""} />
                    ) : (
                      <p>{e.body}</p>
                    )}
                    {!!readers.length && (
                      <small className="read-receipt">
                        {t("Đã xem", "Seen by")} · {readers.join(", ")}
                      </small>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          {turnCapPaused && (
            <p role="status" className="v8-turn-cap-banner">
              {TURN_CAP_COPY[locale].paused}
              {turnCapCooldownUntil
                ? ` · ${TURN_CAP_COPY[locale].resumesAt} ${time(turnCapCooldownUntil)}`
                : ""}
            </p>
          )}
          <form
            className="compose"
            onSubmit={(e) => {
              e.preventDefault();
              void send.run(async () => {
                const res = await postRoomMessage(orgId, room.id, draft.trim());
                merge([res.event]);
                edit("");
              });
            }}
          >
            <textarea
              maxLength={2000}
              rows={1}
              aria-label={t("Nhắn vào phòng", "Message the room")}
              placeholder={t("Nhắn vào phòng…", "Message the room…")}
              disabled={send.busy}
              value={draft}
              onChange={(e) => edit(e.target.value)}
            />
            <button
              type="submit"
              disabled={send.busy || !draft.trim()}
              aria-label={t("Gửi", "Send")}
            >
              ↑
            </button>
          </form>
          {send.notice}
        </article>
        <article id="tasks" data-active={tab === 1}>
          <h2>
            {tabs[1]}
            <small>
              {done}/{tasks.length} {t("xong", "done")}
            </small>
          </h2>
          {board.notice}
          {board.data?.next_offset && <small>{t("100 việc đầu tiên", "First 100 tasks")}</small>}
          {!!tasks.length && <progress value={done} max={tasks.length} />}
          {board.data && !tasks.length && <p>{t("Chưa có việc", "No tasks yet")}</p>}
          <TaskBoard
            tasks={tasks.map((task) => ({ ...task, id: task.task_id }))}
            limit={!!board.data?.next_offset}
            move={async (task, status) => {
              const result = await requestJson<{ status: string }>(
                ops + "/board/" + encodeURIComponent(task.id),
                { method: "PUT", body: { status } },
              );
              board.refresh();
              return result.status;
            }}
          />
        </article>
        <article id="artifacts" data-active={tab === 2}>
          <Artifacts base={ops + "/artifacts"} user={user.id} list={artifacts} />
        </article>
      </div>
      <Link className="back" to={`${roomPath(room.id)}/classic`}>
        {t("Công cụ nâng cao", "Advanced tools")} →
      </Link>
    </section>
  );
}
