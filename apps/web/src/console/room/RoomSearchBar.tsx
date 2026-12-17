import { Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { searchRoomMessages, type RoomMessageSearchHit } from "../../api/room-chat";
import { useRoomCopy } from "./room-i18n";

export function RoomSearchBar({
  orgId,
  roomId,
  open,
  focusNonce,
  operatorMode,
  outsideHit,
  onClearOutsideHit,
  onSelectHit,
  onClose,
}: {
  orgId: string;
  roomId: string;
  open: boolean;
  focusNonce: number;
  operatorMode: boolean;
  outsideHit: RoomMessageSearchHit | null;
  onClearOutsideHit: () => void;
  onSelectHit: (hit: RoomMessageSearchHit) => void;
  onClose: () => void;
}) {
  const { t } = useRoomCopy();
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<RoomMessageSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) inputRef.current?.focus?.();
  }, [focusNonce, open]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setHits([]);
      setDone(false);
      setError(false);
      onClearOutsideHit();
      return;
    }
    const q = query.trim();
    if (!q) {
      setHits([]);
      setDone(false);
      setError(false);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    setError(false);
    const timer = window.setTimeout(() => {
      void searchRoomMessages(orgId, roomId, q, 20)
        .then((res) => {
          if (cancelled) return;
          setHits(res.items ?? []);
          setError(false);
          setDone(true);
        })
        .catch(() => {
          if (cancelled) return;
          setHits([]);
          setError(true);
          setDone(true);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout?.(timer);
    };
  }, [onClearOutsideHit, open, orgId, query, roomId]);

  if (!open) return null;

  return (
    <div
      data-testid="room-search-bar"
      className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-2 sm:px-4"
    >
      <div className={`mx-auto ${operatorMode ? "max-w-5xl" : "max-w-3xl"}`}>
        <div className="flex items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5">
          <Search className="h-3.5 w-3.5 shrink-0 text-[var(--k-text-muted)]" />
          <input
            ref={inputRef}
            type="search"
            data-testid="room-search-input"
            value={query}
            aria-label={t("searchMessages")}
            placeholder={t("searchPlaceholder")}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
            }}
            className="min-w-0 flex-1 bg-transparent text-[16px] text-[var(--k-text)] outline-none placeholder:text-[var(--k-text-muted)] md:text-[13px]"
          />
          <button
            type="button"
            aria-label={t("closeSearch")}
            onClick={onClose}
            className="rounded p-0.5 text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {searching && (
          <p className="mt-1.5 mb-0 text-[11.5px] text-[var(--k-text-muted)]">{t("searching")}</p>
        )}
        {!searching && error && (
          <p
            role="alert"
            data-testid="room-search-error"
            className="mt-1.5 mb-0 text-[11.5px] font-medium text-[var(--k-danger)]"
          >
            {t("searchFailed")}
          </p>
        )}
        {!searching && !error && done && hits.length === 0 && (
          <p className="mt-1.5 mb-0 text-[11.5px] text-[var(--k-text-muted)]">
            {t("searchNoResults")}
          </p>
        )}
        {!searching && hits.length > 0 && (
          <ul
            data-testid="room-search-results"
            className="mt-2 max-h-48 space-y-1 overflow-y-auto p-0"
          >
            {hits.map((hit, idx) => (
              <li key={`${hit.seq}-${idx}`} className="list-none">
                <button
                  type="button"
                  onClick={() => onSelectHit(hit)}
                  className="flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-1.5 text-left text-[12px] text-[var(--k-text-secondary)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]"
                >
                  <span className="min-w-0 flex-1 truncate">{hit.snippet || hit.body}</span>
                  <span className="shrink-0 font-mono text-[10px] text-[var(--k-text-muted)]">
                    #{hit.seq}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {outsideHit && (
          <div className="mt-2 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)]/60 px-3 py-2 text-[12px] text-[var(--k-text)]">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">{t("searchOutsideWindow")}</span>
              <button
                type="button"
                aria-label={t("dismiss")}
                onClick={onClearOutsideHit}
                className="text-[11px] text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
            <p className="mt-1 mb-0 break-words text-[var(--k-text-secondary)]">
              {outsideHit.body}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
