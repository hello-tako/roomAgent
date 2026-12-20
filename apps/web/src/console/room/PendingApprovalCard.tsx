import { Check, Edit3, X } from "lucide-react";
import { useState } from "react";
import { Badge } from "../../shared/ui";
import { RoomMarkdown } from "../RoomMarkdown";
import { useRoomCopy } from "./room-i18n";
import { formatTimeShort, type PendingApprovalItem } from "./room-utils";

export function PendingApprovalCard({
  item,
  canModerate,
  onDecide,
}: {
  item: PendingApprovalItem;
  canModerate: boolean;
  onDecide: (
    id: string,
    action: "approve" | "reject",
    editedBody?: string,
  ) => Promise<boolean | void>;
}) {
  const { t } = useRoomCopy();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.body);
  const [busy, setBusy] = useState(false);

  const run = async (action: "approve" | "reject", body?: string) => {
    setBusy(true);
    try {
      const ok = await onDecide(item.id, action, body);
      if (ok !== false) setEditing(false);
    } catch {
      // Keep editor open when the request fails.
    } finally {
      setBusy(false);
    }
  };

  return (
    <article
      data-testid={`pending-approval-${item.id}`}
      aria-label={`${t("pendingApprovalBadge")}: ${item.actor_name}`}
      className="rounded-2xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)]/35 px-4 py-3 shadow-[var(--k-shadow-xs)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-semibold text-[var(--k-text)]">{item.actor_name}</span>
          <Badge tone="warning">{t("pendingApprovalBadge")}</Badge>
          {item.thread_id && <Badge>{t("threadTitle")}</Badge>}
        </div>
        <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">
          {formatTimeShort(item.created_at)}
        </span>
      </div>
      {item.thread_title && !editing && (
        <h4 className="mt-2 text-[14px] font-semibold text-[var(--k-text)]">{item.thread_title}</h4>
      )}
      {editing ? (
        <div className="mt-2 space-y-2">
          <label className="sr-only" htmlFor={`pending-body-${item.id}`}>
            {t("pendingEditLabel")}
          </label>
          <textarea
            id={`pending-body-${item.id}`}
            rows={3}
            maxLength={item.title_only ? 200 : 16000}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-2.5 text-[16px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] md:text-[13.5px]"
          />
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={busy || !draft.trim()}
              onClick={() => void run("approve", draft.trim())}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--k-accent)] px-2.5 py-1 text-[12px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-45"
            >
              <Check className="h-3 w-3" aria-hidden="true" />
              {t("saveAndPublish")}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setDraft(item.body);
              }}
              className="rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-1 text-[12px] text-[var(--k-text-secondary)]"
            >
              {t("cancel")}
            </button>
          </div>
        </div>
      ) : (
        <>
          {(!item.title_only || !item.thread_title) && (
            <div className="mt-1.5">
              <RoomMarkdown text={item.body} />
            </div>
          )}
          {canModerate && (
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => void run("approve")}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--k-accent)] px-2.5 py-1 text-[12px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)] disabled:opacity-45"
              >
                <Check className="h-3 w-3" aria-hidden="true" />
                {t("publish")}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setDraft(item.body);
                  setEditing(true);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1 text-[12px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent-border)] disabled:opacity-45"
              >
                <Edit3 className="h-3 w-3" aria-hidden="true" />
                {t("edit")}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void run("reject")}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-2.5 py-1 text-[12px] font-medium text-[var(--k-danger)] disabled:opacity-45"
              >
                <X className="h-3 w-3" aria-hidden="true" />
                {t("reject")}
              </button>
            </div>
          )}
        </>
      )}
    </article>
  );
}
