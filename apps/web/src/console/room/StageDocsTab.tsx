import { ExternalLink, FileText, Film, Plus, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { searchRoomMemory } from "../../api/v9";
import { listArtifactShares, type RichArtifactRecord } from "../../api/w3";
import { Badge } from "../../shared/ui";
import { isSafeHttpUrl } from "../RoomMarkdown";
import { useRoomCopy } from "./room-i18n";
import { formatFileSize, isFountainName, type NormalizedMemoryNote } from "./room-utils";

function safeShareHref(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.includes("\\")) return null;
  return /^\/(?![/\\])/.test(trimmed) || isSafeHttpUrl(trimmed) ? trimmed : null;
}

export function StageDocsTab({
  orgId,
  roomId,
  artifacts,
  artifactsDisabled,
  memoryNotes,
  memoryDisabled,
  onAddNote,
}: {
  orgId: string;
  roomId: string;
  artifacts: readonly RichArtifactRecord[];
  artifactsDisabled: boolean;
  memoryNotes: readonly NormalizedMemoryNote[];
  memoryDisabled: boolean;
  onAddNote: () => void;
}) {
  const { t } = useRoomCopy();
  const [shareLinks, setShareLinks] = useState<Record<string, string | null>>({});
  const [memoryQuery, setMemoryQuery] = useState("");
  const [selectedTag, setSelectedTag] = useState("all");
  const [searchedNotes, setSearchedNotes] = useState<NormalizedMemoryNote[] | null>(null);

  const roomIdRef = useRef(roomId);
  roomIdRef.current = roomId;

  useEffect(() => {
    setShareLinks({});
    setMemoryQuery("");
    setSelectedTag("all");
    setSearchedNotes(null);
  }, [roomId]);

  useEffect(() => {
    const q = memoryQuery.trim();
    const tag = selectedTag === "all" ? undefined : selectedTag;
    if (!q && !tag) {
      setSearchedNotes(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void searchRoomMemory(orgId, roomId, q, { tag, limit: 50 })
        .then((res) => {
          if (cancelled) return;
          setSearchedNotes(
            res.notes.map((n) => ({
              id: n.id,
              key: n.title || n.key,
              body: n.value,
              kind: n.kind ?? "fact",
              tags: n.tags ?? [],
              updated_at: n.updated_at ?? "",
            })),
          );
        })
        .catch(() => {
          if (!cancelled) setSearchedNotes(null);
        });
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout?.(timer);
    };
  }, [memoryQuery, orgId, roomId, selectedTag]);

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const note of memoryNotes) for (const tag of note.tags) set.add(tag);
    return [...set].sort();
  }, [memoryNotes]);

  const visibleNotes = useMemo(() => {
    if (searchedNotes !== null) return searchedNotes;
    const q = memoryQuery.trim().toLowerCase();
    return memoryNotes.filter((n) => {
      if (selectedTag !== "all" && !n.tags.includes(selectedTag)) return false;
      if (!q) return true;
      return n.key.toLowerCase().includes(q) || n.body.toLowerCase().includes(q);
    });
  }, [memoryNotes, memoryQuery, searchedNotes, selectedTag]);

  const loadShare = async (artifactId: string) => {
    const targetRoomId = roomId;
    try {
      const res = await listArtifactShares(orgId, targetRoomId, artifactId);
      if (roomIdRef.current !== targetRoomId) return;
      const active = res.items.find((s) => !s.revoked_at && (s.share_token || s.share_path));
      const href = active?.share_token
        ? `/s/${encodeURIComponent(active.share_token)}`
        : safeShareHref(active?.share_path);
      setShareLinks((prev) => ({ ...prev, [artifactId]: href }));
    } catch {
      if (roomIdRef.current !== targetRoomId) return;
      setShareLinks((prev) => ({ ...prev, [artifactId]: null }));
    }
  };

  return (
    <div className="space-y-4" data-testid="stage-panel-docs">
      <section className="space-y-2">
        <h3 className="m-0 text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
          {t("documentsHeading")}
        </h3>
        {artifactsDisabled ? (
          <p className="rounded-xl border border-dashed border-[var(--k-border)] p-3 text-[12px] text-[var(--k-text-muted)]">
            {t("docsUnavailable")}
          </p>
        ) : artifacts.length === 0 ? (
          <p className="rounded-xl border border-dashed border-[var(--k-border)] p-3 text-[12px] text-[var(--k-text-muted)]">
            {t("noDocuments")}
          </p>
        ) : (
          <div className="space-y-1.5">
            {artifacts.map((art) => {
              const shareHref = safeShareHref(shareLinks[art.id]);
              return (
                <div
                  key={art.id}
                  className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-2.5 shadow-[var(--k-shadow-xs)]"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--k-accent)]" />
                      <span className="truncate text-[12.5px] font-medium text-[var(--k-text)]">
                        {art.title}
                      </span>
                    </div>
                    <Badge tone="neutral">{art.kind}</Badge>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-[var(--k-text-muted)]">
                    <span>{art.byte_size ? formatFileSize(art.byte_size) : art.review_status}</span>
                    {shareHref ? (
                      <a
                        href={shareHref}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 font-mono text-[var(--k-accent)] hover:underline"
                      >
                        {shareHref}
                        <ExternalLink className="h-2.5 w-2.5" />
                      </a>
                    ) : shareLinks[art.id] === undefined ? (
                      <button
                        type="button"
                        onClick={() => void loadShare(art.id)}
                        className="font-medium text-[var(--k-accent)] hover:underline"
                      >
                        {t("openShareLink")}
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="space-y-2 border-t border-[var(--k-border-subtle)] pt-3">
        <div className="flex items-center justify-between">
          <h3 className="m-0 text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
            {t("memoryHeading")}
          </h3>
          <button
            type="button"
            data-testid="stage-add-note-btn"
            onClick={onAddNote}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent-border)]"
          >
            <Plus className="h-3 w-3" />
            {t("addNote")}
          </button>
        </div>
        {!memoryDisabled && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2.5 py-1.5">
              <Search className="h-3 w-3 shrink-0 text-[var(--k-text-muted)]" />
              <input
                type="search"
                value={memoryQuery}
                aria-label={t("searchMemoryPlaceholder")}
                placeholder={t("searchMemoryPlaceholder")}
                onChange={(e) => setMemoryQuery(e.target.value)}
                className="min-w-0 flex-1 bg-transparent text-[16px] text-[var(--k-text)] outline-none placeholder:text-[var(--k-text-muted)] md:text-[12.5px]"
              />
            </div>
            {allTags.length > 0 && (
              <div className="flex flex-wrap gap-1">
                <button
                  type="button"
                  onClick={() => setSelectedTag("all")}
                  className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                    selectedTag === "all"
                      ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                      : "bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)]"
                  }`}
                >
                  {t("allTags")}
                </button>
                {allTags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => setSelectedTag(tag)}
                    className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                      selectedTag === tag
                        ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                        : "bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)]"
                    }`}
                  >
                    #{tag}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {memoryDisabled ? (
          <p className="rounded-xl border border-dashed border-[var(--k-border)] p-3 text-[12px] text-[var(--k-text-muted)]">
            {t("memoryUnavailable")}
          </p>
        ) : visibleNotes.length === 0 ? (
          <p className="rounded-xl border border-dashed border-[var(--k-border)] p-3 text-[12px] text-[var(--k-text-muted)]">
            {t("noMemory")}
          </p>
        ) : (
          <div className="space-y-1.5">
            {visibleNotes.map((note) => (
              <div
                key={note.id}
                className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-2.5 shadow-[var(--k-shadow-xs)]"
              >
                <div className="font-mono text-[11px] font-semibold text-[var(--k-accent)]">
                  {note.key}
                </div>
                <p className="mt-1 mb-0 break-words text-[12px] leading-relaxed text-[var(--k-text-secondary)]">
                  {note.body}
                </p>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

export function StageMediaTab({ artifacts }: { artifacts: readonly RichArtifactRecord[] }) {
  const { t } = useRoomCopy();
  const items = useMemo(
    () =>
      artifacts.filter((a) => a.kind === "media" || a.kind === "canvas" || isFountainName(a.title)),
    [artifacts],
  );
  return (
    <div className="space-y-2.5" data-testid="stage-panel-media">
      <h3 className="m-0 inline-flex items-center gap-1.5 text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
        <Film className="h-3.5 w-3.5" />
        {t("mediaHeading")}
      </h3>
      {items.length === 0 ? (
        <p className="rounded-xl border border-dashed border-[var(--k-border)] p-4 text-[12px] text-[var(--k-text-muted)]">
          {t("noMediaAssets")}
        </p>
      ) : (
        items.map((item) => (
          <div
            key={item.id}
            className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-xs)]"
          >
            <div className="flex items-start justify-between gap-2">
              <span className="truncate text-[12.5px] font-semibold text-[var(--k-text)]">
                {item.title}
              </span>
              <Badge tone="neutral">{item.kind}</Badge>
            </div>
            <div className="mt-1 text-[11px] text-[var(--k-text-muted)]">
              {item.mime_type || item.review_status}
              {item.byte_size ? ` (${formatFileSize(item.byte_size)})` : ""}
            </div>
          </div>
        ))
      )}
    </div>
  );
}
