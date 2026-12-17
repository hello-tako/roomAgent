import { AlertBanner } from "@ai-company/ui/AlertBanner";
import { MessageSquare, Send, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { isFeatureDisabledError } from "../../api/errors";
import { errorText, type RoomEvent } from "../../api/kumiro";
import {
  createThread,
  getThread,
  replyThread,
  type MessageThreadRecord,
  type ThreadMessageRecord,
} from "../../api/w3";
import { useToast } from "../../shared/ui";
import { RoomMarkdown } from "../RoomMarkdown";
import { useRoomCopy } from "./room-i18n";
import { buildSyntheticThread, formatTimeShort } from "./room-utils";

export interface IncomingThreadReply {
  threadId: string;
  rootSeq: number | null;
  message: Record<string, unknown>;
}

export interface RoomThreadPanelProps {
  orgId: string;
  roomId: string;
  rootEvent: RoomEvent | null;
  existingThread: MessageThreadRecord | null;
  compact: boolean;
  isPaused: boolean;
  memberNames: Map<string, string>;
  incomingReply: IncomingThreadReply | null;
  onClose: () => void;
  onThreadUpdated: (thread: MessageThreadRecord) => void;
}

function toThreadMessage(
  raw: Record<string, unknown>,
  threadId: string,
): ThreadMessageRecord | null {
  const id = typeof raw.id === "string" && raw.id ? raw.id : "";
  const body = typeof raw.body === "string" ? raw.body : "";
  if (!id && !body) return null;
  return {
    id: id || `tmp_${Date.now()}`,
    thread_id: threadId,
    org_id: typeof raw.org_id === "string" ? raw.org_id : "",
    room_id: typeof raw.room_id === "string" ? raw.room_id : "",
    author_type:
      raw.author_type === "employee" || raw.author_type === "agent" ? "employee" : "human",
    author_id: typeof raw.author_id === "string" ? raw.author_id : "",
    body,
    linked_task_id: typeof raw.linked_task_id === "string" ? raw.linked_task_id : null,
    created_at: typeof raw.created_at === "string" ? raw.created_at : new Date().toISOString(),
  };
}

export function RoomThreadPanel({
  orgId,
  roomId,
  rootEvent,
  existingThread,
  compact,
  isPaused,
  memberNames,
  incomingReply,
  onClose,
  onThreadUpdated,
}: RoomThreadPanelProps) {
  const { t } = useRoomCopy();
  const { pushToast } = useToast();
  const [thread, setThread] = useState<MessageThreadRecord | null>(existingThread);
  const [messages, setMessages] = useState<ThreadMessageRecord[]>(existingThread?.messages ?? []);
  const [loading, setLoading] = useState(false);
  const [disabled, setDisabled] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const tRef = useRef(t);
  tRef.current = t;
  const onThreadUpdatedRef = useRef(onThreadUpdated);
  onThreadUpdatedRef.current = onThreadUpdated;
  const activeThreadIdRef = useRef<string | null>(existingThread?.id ?? null);
  activeThreadIdRef.current = thread?.id ?? null;

  useEffect(() => {
    if (!rootEvent) return;
    const onKeyDown = (ev: KeyboardEvent | globalThis.KeyboardEvent) => {
      if (ev.key === "Escape") onClose();
    };
    window.addEventListener?.("keydown", onKeyDown as EventListener);
    return () => window.removeEventListener?.("keydown", onKeyDown as EventListener);
  }, [onClose, rootEvent]);

  useEffect(() => {
    setDraft("");
    setDisabled(false);
  }, [orgId, roomId, rootEvent?.id]);

  useEffect(() => {
    if (!rootEvent) {
      setThread(null);
      setMessages([]);
      setLoading(false);
      return;
    }
    if (!existingThread) {
      setThread(null);
      setMessages([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const sameThread = activeThreadIdRef.current === existingThread.id;
    setThread(existingThread);
    if (!sameThread) setMessages(existingThread.messages ?? []);
    setLoading(true);
    void getThread(orgId, roomId, existingThread.id)
      .then((loaded) => {
        if (cancelled) return;
        const resolvedId = loaded.id || existingThread.id;
        if (loaded.id) setThread(loaded);
        setMessages((prev) => {
          const loadedMsgs = loaded.messages ?? [];
          const seen = new Set(loadedMsgs.map((m) => m.id));
          return [
            ...loadedMsgs,
            ...prev.filter((m) => m.thread_id === resolvedId && !seen.has(m.id)),
          ];
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (isFeatureDisabledError(err)) {
          setDisabled(true);
        } else {
          pushToast({ tone: "error", title: errorText(err, tRef.current("sendFailed")) });
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [existingThread?.id, orgId, pushToast, roomId, rootEvent?.id]);

  useEffect(() => {
    if (!incomingReply || !rootEvent) return;
    const matchesThread = thread && incomingReply.threadId === thread.id;
    const matchesRoot =
      !thread && incomingReply.rootSeq !== null && incomingReply.rootSeq === rootEvent.seq;
    if (!matchesThread && !matchesRoot) return;
    const msg = toThreadMessage(incomingReply.message, incomingReply.threadId);
    if (!msg) return;
    setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
    if (matchesRoot) {
      const synthetic = buildSyntheticThread({
        id: incomingReply.threadId,
        orgId,
        roomId,
        rootEventSeq: rootEvent.seq,
        title: rootEvent.body ?? "",
        messageCount: 1,
        authorType: msg.author_type,
        authorId: msg.author_id,
        timestamp: msg.created_at,
        messages: [msg],
      });
      activeThreadIdRef.current = synthetic.id;
      setThread(synthetic);
      onThreadUpdatedRef.current(synthetic);
    }
    endRef.current?.scrollIntoView?.({ behavior: "smooth" });
  }, [incomingReply, orgId, roomId, rootEvent, thread]);

  if (!rootEvent) return null;

  const rootAuthor =
    rootEvent.actor_name ?? (memberNames.get(rootEvent.actor_id) || rootEvent.actor_id);

  const handleSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    const body = draft.trim();
    if (!body || sending || isPaused || disabled) return;
    setSending(true);
    try {
      if (thread) {
        const res = await replyThread(orgId, roomId, thread.id, { body });
        const nextThread: MessageThreadRecord = res.thread ?? {
          ...thread,
          message_count: thread.message_count + 1,
          messages: [...messages, res.message],
        };
        setThread(nextThread);
        setMessages((prev) =>
          prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
        );
        onThreadUpdated(nextThread);
      } else {
        const title =
          (rootEvent.body ?? `Message ${rootEvent.seq}`).trim().slice(0, 120) || t("threadTitle");
        const created = await createThread(orgId, roomId, {
          title,
          root_event_seq: rootEvent.seq > 0 ? rootEvent.seq : null,
          body,
        });
        activeThreadIdRef.current = created.id;
        setThread(created);
        setMessages(created.messages ?? []);
        onThreadUpdated(created);
      }
      setDraft("");
      endRef.current?.scrollIntoView?.({ behavior: "smooth" });
    } catch (err: unknown) {
      if (isFeatureDisabledError(err)) {
        setDisabled(true);
      } else {
        pushToast({ tone: "error", title: errorText(err, t("sendFailed")) });
      }
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent?.isComposing) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  return (
    <div
      data-testid="room-thread-panel"
      role="dialog"
      aria-modal="true"
      aria-label={t("threadTitle")}
      className="fixed inset-0 z-50 flex"
    >
      <div
        aria-hidden="true"
        data-testid="room-thread-backdrop"
        onClick={onClose}
        className="fixed inset-0 bg-[var(--k-backdrop)]"
      />
      <aside
        className={
          compact
            ? "fixed inset-x-0 bottom-0 z-10 flex max-h-[82dvh] flex-col rounded-t-2xl border-t border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-modal)]"
            : "fixed top-0 right-0 bottom-0 z-10 flex w-full max-w-[380px] flex-col border-l border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-modal)]"
        }
      >
        <div className="flex items-center justify-between gap-2 border-b border-[var(--k-border)] px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <MessageSquare className="h-4 w-4 shrink-0 text-[var(--k-accent)]" />
            <h2 className="m-0 truncate text-[14px] font-semibold text-[var(--k-text)]">
              {t("threadTitle")}
            </h2>
          </div>
          <button
            type="button"
            aria-label={t("closeThread")}
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3">
          <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3">
            <div className="flex items-center justify-between gap-2 text-[12px]">
              <span className="font-semibold text-[var(--k-text)]">{rootAuthor}</span>
              <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">
                {formatTimeShort(rootEvent.created_at)}
              </span>
            </div>
            {rootEvent.body && (
              <div className="mt-1.5">
                <RoomMarkdown text={rootEvent.body} />
              </div>
            )}
          </div>

          {disabled ? (
            <AlertBanner tone="info" title={t("threadsUnavailable")} />
          ) : loading ? (
            <p className="text-[12.5px] text-[var(--k-text-muted)]">{t("loadingEarlier")}</p>
          ) : messages.length === 0 ? (
            <p className="rounded-xl border border-dashed border-[var(--k-border)] p-4 text-center text-[12.5px] text-[var(--k-text-muted)]">
              {t("noRepliesYet")}
            </p>
          ) : (
            <div className="space-y-2">
              {messages.map((msg) => {
                const author = memberNames.get(msg.author_id) || msg.author_id;
                return (
                  <div
                    key={msg.id}
                    className="rounded-xl border border-[var(--k-border-subtle)] bg-[var(--k-surface)] px-3 py-2.5"
                  >
                    <div className="flex items-center justify-between gap-2 text-[12px]">
                      <span className="font-semibold text-[var(--k-text)]">{author}</span>
                      <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">
                        {formatTimeShort(msg.created_at)}
                      </span>
                    </div>
                    <div className="mt-1">
                      <RoomMarkdown text={msg.body} />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          <div ref={endRef} />
        </div>

        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
        >
          <div className="flex items-end gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-2">
            <textarea
              rows={2}
              value={draft}
              disabled={isPaused || sending || disabled}
              aria-label={t("replyPlaceholder")}
              placeholder={t("replyPlaceholder")}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              className="max-h-28 min-h-[2rem] w-full resize-none bg-transparent text-[16px] text-[var(--k-text)] outline-none placeholder:text-[var(--k-text-muted)] disabled:opacity-50 md:text-[14px]"
            />
            <button
              type="submit"
              data-testid="thread-send-btn"
              disabled={!draft.trim() || isPaused || sending || disabled}
              aria-label={t("sendReply")}
              className="inline-flex h-8 shrink-0 items-center justify-center rounded-lg bg-[var(--k-accent)] px-2.5 text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)] disabled:opacity-45"
            >
              <Send className="h-3.5 w-3.5" />
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
}
