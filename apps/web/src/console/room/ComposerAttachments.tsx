import { FileText, X } from "lucide-react";
import { useRoomCopy } from "./room-i18n";
import { formatFileSize, type PendingAttachment } from "./room-utils";

export function ComposerAttachments({
  attachments,
  onRemove,
}: {
  attachments: readonly PendingAttachment[];
  onRemove: (id: string) => void;
}) {
  const { t } = useRoomCopy();
  if (attachments.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5" data-testid="composer-attachments">
      {attachments.map((att) => (
        <div
          key={att.id}
          className="inline-flex max-w-full items-center gap-1.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-1 text-[11.5px] text-[var(--k-text)]"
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
            aria-label={`${t("removeAttachment")} ${att.file.name}`}
            onClick={() => onRemove(att.id)}
            className="rounded p-0.5 text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}
    </div>
  );
}
