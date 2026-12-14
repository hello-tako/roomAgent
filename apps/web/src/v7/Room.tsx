import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { listRoomEvents, postRoomMessage, requestJson, type RoomEvent } from "../api/kumiro";
import type { StoredSession } from "../api/session";
import { RoomMarkdown } from "../console/RoomMarkdown";
import { useRoomSocket } from "../console/useRoomSocket";
import { type Detail, roomPath, useAction, useRead, useText } from "./common";
import Artifacts, { useArtifacts } from "./Artifacts";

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
  return at && new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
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
  const { orgId, user } = session;
  const { room, members, presence, deliveries = [] } = detail;
  const ops = `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(room.id)}/ops`;
  const tabs = [t("Trò chuyện", "Chat"), t("Bảng việc", "Tasks"), t("Sản phẩm", "Artifacts")];
  const [tab, select] = useState(0);
  const [draft, edit] = useState("");
  const [messages, setMessages] = useState<RoomEvent[]>([]);
  const log = useRef<HTMLDivElement>(null);
  const send = useAction();
  const history = useRead(() => listRoomEvents(orgId, room.id, Math.max(0, detail.head_seq - 75)));
  const { status } = useRoomSocket({
    orgId,
    roomId: room.id,
    enabled: !!history.data,
    lastSeq: history.data?.head_seq ?? 0,
    onEvents(events) {
      merge(events);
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
  const change = useAction();
  const moves: Record<string, string[]> = {
    QUEUED: ["DELIVERED"],
    DELIVERED: ["ACKNOWLEDGED"],
    ACKNOWLEDGED: ["WORKING"],
    WORKING: ["REVIEW"],
    REVIEW: ["APPROVED", "REVISION"],
    REVISION: ["WORKING"],
    APPROVED: ["COMPLETED"],
    PAUSED: ["QUEUED"],
  };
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
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [messages.at(-1)?.seq, tab]);
  return (
    <section id="room">
      <div className="title">
        <div>
          <strong>{t("Phòng riêng", "Private room")}</strong>
          <button className="refresh" type="button" onClick={refreshRoom}>
            {t("Làm mới", "Refresh")}
          </button>
          <h1>{room.name}</h1>
        </div>
        <Link className="button" to={`${roomPath(room.id)}/connect`}>
          {t("+ Thêm agent", "+ Add agent")}
        </Link>
      </div>
      <div className="roster">
        {members.map((m, i) => {
          const p = presence.find((p) => p.employee_id === m.employee_id);
          const last = seen
            .filter((d) => d.employee_id === m.employee_id)
            .sort((a, b) => b.seq - a.seq)[0];
          const working = p && p.state !== "offline" && !!p.active_work_count;
          return (
            <div key={m.employee_id} className="arrival">
              <div className={i % 2 ? "avatar wave" : "avatar"}>{m.display_name[0]}</div>
              <div>
                <b>{m.display_name}</b>
                <small className={working ? "busy" : p?.state === "online" ? "live" : ""}>
                  {working
                    ? labels.WORKING
                    : p?.state === "online"
                      ? t("Trực tuyến", "Online")
                      : p?.state === "offline"
                        ? t("Ngoại tuyến", "Offline")
                        : (p?.state ?? "—")}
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
          <small>
            {status === "live"
              ? t("Trực tuyến", "Live")
              : status === "fallback"
                ? t("Cập nhật định kỳ", "Polling")
                : t("Đang kết nối…", "Connecting…")}
          </small>
          {history.notice}
          <div role="log" aria-label={tabs[0]} ref={log}>
            {history.data && !messages.length && (
              <p>{t("Bắt đầu cuộc trò chuyện.", "Start a conversation.")}</p>
            )}
            {messages.map((e) => {
              const sender = e.actor_name || name(e.actor_id);
              const readers = seen.filter((d) => d.seq === e.seq).map((d) => name(d.employee_id));
              return (
                <div key={e.seq} className="message">
                  <div className={e.actor_type === "human" ? "avatar me" : "avatar"}>
                    {sender[0]}
                  </div>
                  <div>
                    <b>{sender}</b>
                    <time>{time(e.created_at || String(e.payload?.at ?? ""))}</time>
                    {e.actor_type === "agent" ? (
                      <RoomMarkdown text={e.body ?? ""} />
                    ) : (
                      <p>{e.body}</p>
                    )}
                    {!!readers.length && (
                      <small>
                        {t("Đã xem", "Seen by")} · {readers.join(", ")}
                      </small>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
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
          {change.notice}
          {board.data?.next_offset && <small>{t("100 việc đầu tiên", "First 100 tasks")}</small>}
          {!!tasks.length && <progress value={done} max={tasks.length} />}
          {board.data && !tasks.length && <p>{t("Chưa có việc", "No tasks yet")}</p>}
          {tasks.map((task) => (
            <div className="row" key={task.task_id}>
              <div>
                <b>{task.title}</b>
                <small>
                  {name(task.human_id || task.assignee_id || "—")}{" "}
                  {task.due_at && `· ${t("Hạn", "Due")} ${new Date(task.due_at).toLocaleString()}`}
                </small>
              </div>
              <small
                className={
                  task.status === "WORKING" ? "busy" : task.status === "COMPLETED" ? "live" : ""
                }
              >
                {task.blocked_by.length ? (
                  labels.BLOCKED
                ) : moves[task.status] ? (
                  <select
                    aria-label={task.title}
                    disabled={change.busy}
                    value={task.status}
                    onChange={(e) => {
                      const status = e.target.value;
                      void change.run(async () => {
                        await requestJson(`${ops}/board/${encodeURIComponent(task.task_id)}`, {
                          method: "PUT",
                          body: { status },
                        });
                        board.refresh();
                      });
                    }}
                  >
                    {[task.status, ...moves[task.status]!].map((s) => (
                      <option key={s} value={s}>
                        {labels[s]}
                      </option>
                    ))}
                  </select>
                ) : (
                  (labels[task.status] ?? task.status)
                )}
              </small>
            </div>
          ))}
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
