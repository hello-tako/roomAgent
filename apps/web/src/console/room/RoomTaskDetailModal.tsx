import { Send, Trash2 } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import {
  createTask,
  errorText,
  getTask,
  sendTaskCommand,
  type RoomDetailResponse,
  type TaskDetailResponse,
} from "../../api/kumiro";
import {
  createTaskComment,
  deleteTaskComment,
  listTaskComments,
  type TaskComment,
} from "../../api/room-chat";
import { Badge, Modal, useToast } from "../../shared/ui";
import { RoomMarkdown } from "../RoomMarkdown";
import { createRoomMemoryNote } from "./room-api";
import { useRoomCopy, type RoomCopyKey } from "./room-i18n";
import { formatDateShort, formatTimeShort, type RoomBoardTask } from "./room-utils";

const STATUS_ACTIONS: Array<{ command: string; labelKey: RoomCopyKey }> = [
  { command: "start", labelKey: "taskActionStart" },
  { command: "submit", labelKey: "taskActionSubmit" },
  { command: "complete", labelKey: "taskActionComplete" },
  { command: "cancel", labelKey: "taskActionCancel" },
];

export function taskStateTone(
  state: string,
): "success" | "danger" | "warning" | "violet" | "neutral" {
  if (state === "COMPLETED" || state === "APPROVED") return "success";
  if (state === "FAILED" || state === "BLOCKED" || state === "CANCELLED") return "danger";
  if (state === "REVIEW" || state === "REVISION" || state === "AWAITING_APPROVAL") return "warning";
  return "violet";
}

export interface RoomTaskDetailModalProps {
  orgId: string;
  task: RoomBoardTask | null;
  currentUserId: string;
  memberNames: Map<string, string>;
  incomingComment: TaskComment | null;
  onClose: () => void;
  onTaskUpdated: () => void;
}

export function RoomTaskDetailModal({
  orgId,
  task,
  currentUserId,
  memberNames,
  incomingComment,
  onClose,
  onTaskUpdated,
}: RoomTaskDetailModalProps) {
  const { t } = useRoomCopy();
  const { pushToast } = useToast();
  const [detail, setDetail] = useState<TaskDetailResponse | null>(null);
  const [comments, setComments] = useState<TaskComment[]>([]);
  const [loadingComments, setLoadingComments] = useState(false);
  const [commentDraft, setCommentDraft] = useState("");
  const [posting, setPosting] = useState(false);
  const [cmdBusy, setCmdBusy] = useState<string | null>(null);

  const taskId = task?.id ?? null;

  useEffect(() => {
    setDetail(null);
    setComments([]);
    setCommentDraft("");
    if (!taskId) {
      setLoadingComments(false);
      return;
    }
    let cancelled = false;
    setLoadingComments(true);
    void Promise.all([
      getTask(orgId, taskId).catch(() => null),
      listTaskComments(orgId, taskId).catch(() => ({
        items: [] as TaskComment[],
        next_cursor: null,
      })),
    ]).then(([taskRes, commentRes]) => {
      if (cancelled) return;
      setDetail(taskRes);
      setComments(commentRes.items ?? []);
      setLoadingComments(false);
    });
    return () => {
      cancelled = true;
    };
  }, [orgId, taskId]);

  useEffect(() => {
    if (!incomingComment || !task || incomingComment.task_id !== task.id) return;
    setComments((prev) =>
      prev.some((c) => c.id === incomingComment.id) ? prev : [...prev, incomingComment],
    );
  }, [incomingComment, task]);

  if (!task) return null;

  const activeState = detail?.task.state ?? task.state;
  const assigneeId = detail?.task.assignee_id ?? task.assignee_id;
  const assigneeName = assigneeId ? memberNames.get(assigneeId) || assigneeId : t("unassigned");

  const handleCommand = async (command: string) => {
    setCmdBusy(command);
    try {
      await sendTaskCommand(orgId, task.id, command, assigneeId);
      const refreshed = await getTask(orgId, task.id).catch(() => null);
      if (refreshed) setDetail(refreshed);
      pushToast({ tone: "success", title: t("taskUpdated") });
      onTaskUpdated();
    } catch (err: unknown) {
      pushToast({ tone: "error", title: errorText(err, t("sendFailed")) });
    } finally {
      setCmdBusy(null);
    }
  };

  const handlePostComment = async (e: FormEvent) => {
    e.preventDefault();
    const body = commentDraft.trim();
    if (!body || posting) return;
    setPosting(true);
    try {
      const res = await createTaskComment(orgId, task.id, body);
      setComments((prev) =>
        prev.some((c) => c.id === res.comment.id) ? prev : [...prev, res.comment],
      );
      setCommentDraft("");
    } catch (err: unknown) {
      pushToast({ tone: "error", title: errorText(err, t("sendFailed")) });
    } finally {
      setPosting(false);
    }
  };

  const handleDeleteComment = async (commentId: string) => {
    try {
      await deleteTaskComment(orgId, task.id, commentId);
      setComments((prev) => prev.filter((c) => c.id !== commentId));
    } catch (err: unknown) {
      pushToast({ tone: "error", title: errorText(err, t("sendFailed")) });
    }
  };

  return (
    <Modal open={Boolean(task)} onClose={onClose} title={task.title} maxWidth="max-w-lg">
      <div className="space-y-4" data-testid="task-detail-modal">
        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          <Badge tone={taskStateTone(activeState)}>{activeState}</Badge>
          <span className="text-[var(--k-text-secondary)]">
            {t("taskAssigneeLabel")}:{" "}
            <strong className="text-[var(--k-text)]">{assigneeName}</strong>
          </span>
          {task.due_at && (
            <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
              {t("duePrefix")} {formatDateShort(task.due_at)}
            </span>
          )}
        </div>

        {detail?.task.objective && (
          <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 text-[13px] text-[var(--k-text-secondary)]">
            <RoomMarkdown text={detail.task.objective} />
          </div>
        )}

        <div>
          <div className="mb-1.5 text-[11px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
            {t("taskStatusActions")}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {STATUS_ACTIONS.map((act) => (
              <button
                key={act.command}
                type="button"
                disabled={cmdBusy !== null}
                onClick={() => void handleCommand(act.command)}
                className="rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2.5 py-1 text-[12px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent-border)] hover:text-[var(--k-accent)] disabled:opacity-45"
              >
                {t(act.labelKey)}
              </button>
            ))}
          </div>
        </div>

        <div className="border-t border-[var(--k-border-subtle)] pt-3">
          <h3 className="m-0 mb-2 text-[12.5px] font-semibold text-[var(--k-text)]">
            {t("taskComments")} ({comments.length})
          </h3>
          {loadingComments ? (
            <p className="text-[12px] text-[var(--k-text-muted)]">{t("loadingEarlier")}</p>
          ) : comments.length === 0 ? (
            <p className="text-[12px] text-[var(--k-text-muted)]">{t("noComments")}</p>
          ) : (
            <div className="max-h-52 space-y-2 overflow-y-auto pr-1">
              {comments.map((comment) => {
                const author =
                  comment.actor_name ?? (memberNames.get(comment.actor_id) || comment.actor_id);
                const canDelete = Boolean(
                  currentUserId &&
                  comment.actor_type === "human" &&
                  comment.actor_id === currentUserId,
                );
                return (
                  <div
                    key={comment.id}
                    className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)]/70 px-3 py-2"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11.5px]">
                      <span className="font-semibold text-[var(--k-text)]">{author}</span>
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono text-[10px] text-[var(--k-text-muted)]">
                          {formatTimeShort(comment.created_at)}
                        </span>
                        {canDelete && (
                          <button
                            type="button"
                            aria-label={t("deleteComment")}
                            onClick={() => void handleDeleteComment(comment.id)}
                            className="rounded p-0.5 text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-danger)]"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    </div>
                    <p className="mt-1 mb-0 break-words whitespace-pre-wrap text-[12.5px] text-[var(--k-text-secondary)]">
                      {comment.body}
                    </p>
                  </div>
                );
              })}
            </div>
          )}

          <form
            onSubmit={(e) => void handlePostComment(e)}
            className="mt-2.5 flex items-center gap-2"
          >
            <input
              type="text"
              value={commentDraft}
              disabled={posting}
              aria-label={t("commentPlaceholder")}
              data-testid="task-comment-input"
              placeholder={t("commentPlaceholder")}
              onChange={(e) => setCommentDraft(e.target.value)}
              className="min-w-0 flex-1 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[16px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] md:text-[13px]"
            />
            <button
              type="submit"
              data-testid="task-comment-submit"
              disabled={!commentDraft.trim() || posting}
              className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-[var(--k-accent)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)] disabled:opacity-45"
            >
              <Send className="h-3 w-3" />
              {t("postComment")}
            </button>
          </form>
        </div>
      </div>
    </Modal>
  );
}

export function CreateTaskModal({
  open,
  orgId,
  roomId,
  initialTitle = "",
  members,
  onClose,
  onCreated,
}: {
  open: boolean;
  orgId: string;
  roomId: string;
  initialTitle?: string;
  members: RoomDetailResponse["members"];
  onClose: () => void;
  onCreated: () => void;
}) {
  const { t } = useRoomCopy();
  const { pushToast } = useToast();
  const [title, setTitle] = useState(initialTitle);
  const [objective, setObjective] = useState("");
  const [assigneeId, setAssigneeId] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setTitle(initialTitle);
      setObjective("");
      setAssigneeId("");
    }
  }, [initialTitle, open]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const clean = title.trim();
    if (!clean || busy) return;
    setBusy(true);
    try {
      await createTask(orgId, {
        title: clean,
        objective: objective.trim() || clean,
        roomId,
        assigneeId: assigneeId || null,
      });
      pushToast({ tone: "success", title: t("taskCreated") });
      onCreated();
      onClose();
    } catch (err: unknown) {
      pushToast({ tone: "error", title: errorText(err, t("sendFailed")) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={t("createTask")}>
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="space-y-3"
        data-testid="create-task-modal"
      >
        <div>
          <label className="mb-1 block text-[12px] font-medium text-[var(--k-text-secondary)]">
            {t("taskTitleLabel")}
          </label>
          <input
            type="text"
            required
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("taskTitlePlaceholder")}
            className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[16px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] md:text-[13.5px]"
          />
        </div>
        <div>
          <label className="mb-1 block text-[12px] font-medium text-[var(--k-text-secondary)]">
            {t("taskObjectiveLabel")}
          </label>
          <textarea
            rows={3}
            value={objective}
            onChange={(e) => setObjective(e.target.value)}
            placeholder={t("taskObjectivePlaceholder")}
            className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[16px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] md:text-[13.5px]"
          />
        </div>
        <div>
          <label className="mb-1 block text-[12px] font-medium text-[var(--k-text-secondary)]">
            {t("taskAssigneeLabel")}
          </label>
          <select
            value={assigneeId}
            onChange={(e) => setAssigneeId(e.target.value)}
            className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
          >
            <option value="">{t("unassigned")}</option>
            {members.map((m) => (
              <option key={m.employee_id} value={m.employee_id}>
                {m.display_name}
              </option>
            ))}
          </select>
        </div>
        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[12.5px] font-medium text-[var(--k-text)]"
          >
            {t("cancel")}
          </button>
          <button
            type="submit"
            disabled={!title.trim() || busy}
            className="rounded-xl bg-[var(--k-accent)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)] disabled:opacity-45"
          >
            {busy ? t("creating") : t("createTask")}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function CreateNoteModal({
  open,
  orgId,
  roomId,
  initialBody = "",
  onClose,
  onSaved,
}: {
  open: boolean;
  orgId: string;
  roomId: string;
  initialBody?: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useRoomCopy();
  const { pushToast } = useToast();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState(initialBody);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setTitle("");
      setBody(initialBody);
    }
  }, [initialBody, open]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const cleanBody = body.trim();
    if (!cleanBody || busy) return;
    const cleanTitle = title.trim() || cleanBody.slice(0, 60);
    setBusy(true);
    try {
      await createRoomMemoryNote(orgId, roomId, cleanTitle, cleanBody);
      pushToast({ tone: "success", title: t("noteSaved") });
      onSaved();
      onClose();
    } catch (err: unknown) {
      pushToast({ tone: "error", title: errorText(err, t("memoryUnavailable")) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={t("addNote")}>
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="space-y-3"
        data-testid="create-note-modal"
      >
        <div>
          <label className="mb-1 block text-[12px] font-medium text-[var(--k-text-secondary)]">
            {t("noteTitleLabel")}
          </label>
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("noteTitlePlaceholder")}
            className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[16px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] md:text-[13.5px]"
          />
        </div>
        <div>
          <label className="mb-1 block text-[12px] font-medium text-[var(--k-text-secondary)]">
            {t("noteBodyLabel")}
          </label>
          <textarea
            rows={4}
            required
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder={t("noteBodyPlaceholder")}
            className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[16px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] md:text-[13.5px]"
          />
        </div>
        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[12.5px] font-medium text-[var(--k-text)]"
          >
            {t("cancel")}
          </button>
          <button
            type="submit"
            disabled={!body.trim() || busy}
            className="rounded-xl bg-[var(--k-accent)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)] disabled:opacity-45"
          >
            {busy ? t("saving") : t("saveNote")}
          </button>
        </div>
      </form>
    </Modal>
  );
}
