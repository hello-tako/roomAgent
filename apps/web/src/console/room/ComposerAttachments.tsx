import { AtSign, Code2, FileText, Paperclip, Send, X } from "lucide-react";
import { useRoomCopy } from "./room-i18n";
import { formatFileSize, type PendingAttachment } from "./room-utils";

export function ComposerAttachments({
  attachments,
  disabled,
  onRemove,
}: {
  attachments: readonly PendingAttachment[];
  disabled?: boolean;
  onRemove: (id: string) => void;
}) {
  const { t } = useRoomCopy();
  if (attachments.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5" data-testid="composer-attachments">
      {attachments.map((att) => (
        <div
          key={att.id}
          data-failed={att.failed ? "true" : undefined}
          className={`inline-flex max-w-full items-center gap-1.5 rounded-xl border bg-[var(--k-bg-elevated)] px-2 py-1 text-[11.5px] text-[var(--k-text)] ${
            att.failed ? "border-[var(--k-danger-border)]" : "border-[var(--k-border)]"
          }`}
        >
          {att.previewUrl ? (
            <img
              src={att.previewUrl}
              alt={att.file.name}
              className="h-5 w-5 shrink-0 rounded object-cover"
            />
          ) : (
            <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--k-text-muted)]" />
          )}
          <span className="max-w-[160px] truncate">{att.file.name}</span>
          <span className="font-mono text-[10px] text-[var(--k-text-muted)]">
            {formatFileSize(att.file.size)}
          </span>
          <button
            type="button"
            disabled={disabled}
            aria-label={`${t("removeAttachment")} ${att.file.name}`}
            onClick={() => onRemove(att.id)}
            className="rounded p-0.5 text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)] disabled:opacity-45"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}
    </div>
  );
}

export function ComposerToolbar({
  isPaused,
  sending,
  canCancelUpload,
  canSend,
  mentionOpen,
  broadcastCount,
  onAttachClick,
  onToggleMention,
  onInsertCode,
  onCancelUpload,
}: {
  isPaused: boolean;
  sending: boolean;
  canCancelUpload: boolean;
  canSend: boolean;
  mentionOpen: boolean;
  broadcastCount: number | null;
  onAttachClick: () => void;
  onToggleMention: () => void;
  onInsertCode: () => void;
  onCancelUpload: () => void;
}) {
  const { t } = useRoomCopy();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--k-border-subtle)] pt-1.5">
      <div className="flex items-center gap-1">
        <button
          type="button"
          disabled={isPaused || sending}
          data-testid="composer-attach-btn"
          aria-label={t("attachFile")}
          title={t("attachFile")}
          onClick={onAttachClick}
          className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[var(--k-text-muted)] transition-colors hover:bg-[var(--k-hover)] hover:text-[var(--k-text)] disabled:opacity-45"
        >
          <Paperclip className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          disabled={isPaused || sending}
          data-testid="composer-mention-trigger"
          aria-label={t("mentionSomeone")}
          aria-expanded={mentionOpen}
          title={t("mentionSomeone")}
          onClick={onToggleMention}
          className={`inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors disabled:opacity-45 ${
            mentionOpen
              ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
              : "text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
          }`}
        >
          <AtSign className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          disabled={isPaused || sending}
          data-testid="composer-code-btn"
          aria-label={t("insertCode")}
          title={t("insertCode")}
          onClick={onInsertCode}
          className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[var(--k-text-muted)] transition-colors hover:bg-[var(--k-hover)] hover:text-[var(--k-text)] disabled:opacity-45"
        >
          <Code2 className="h-3.5 w-3.5" />
        </button>

        {broadcastCount !== null && (
          <span
            data-testid="composer-broadcast-hint"
            className="ml-1.5 text-[11px] font-medium text-[var(--k-accent)]"
          >
            {t("willNotifyPrefix")} {broadcastCount}{" "}
            {broadcastCount === 1 ? t("agentSingular") : t("agentPlural")}
          </span>
        )}
      </div>

      <div className="flex items-center gap-1.5">
        {canCancelUpload && (
          <button
            type="button"
            data-testid="composer-cancel-upload-btn"
            aria-label={t("cancelUpload")}
            onClick={onCancelUpload}
            className="inline-flex h-8 items-center gap-1 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2.5 text-[12px] font-medium text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
          >
            <X className="h-3.5 w-3.5" />
            <span>{t("cancel")}</span>
          </button>
        )}
        <button
          type="submit"
          data-testid="composer-send-btn"
          disabled={isPaused || sending || !canSend}
          className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3 text-[12px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-45"
        >
          <Send className="h-3.5 w-3.5" />
          <span>{t("send")}</span>
        </button>
      </div>
    </div>
  );
}
