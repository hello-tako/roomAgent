import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  AgentMentionPopover,
  SlashCommandPopover,
  filterStructuredSlashCommands,
  type RoomMentionCandidate,
  type StructuredSlashCommand,
} from "../RoomComposerMenus";
import { ComposerAttachments, ComposerToolbar } from "./ComposerAttachments";
import { useRoomCopy } from "./room-i18n";
import {
  ATTACHMENT_ACCEPT_ATTR,
  validateAttachmentFile,
  type PendingAttachment,
} from "./room-utils";

export interface RoomComposerSendOptions {
  signal: AbortSignal;
  onAttachmentUploaded: (id: string, referenceText: string) => void;
  onAttachmentFailed: (id: string) => void;
}

export interface RoomComposerSendResult {
  ok: boolean;
  error?: string;
  aborted?: boolean;
}

export interface RoomComposerProps {
  isPaused: boolean;
  sending: boolean;
  operatorMode: boolean;
  roomAgentCount: number;
  onlineAgentCount: number;
  mentionRoster: readonly RoomMentionCandidate[];
  onSend: (
    body: string,
    attachments: PendingAttachment[],
    opts: RoomComposerSendOptions,
  ) => Promise<RoomComposerSendResult>;
  onOpenCreateTask: (prefillTitle?: string) => void;
  onOpenCreateNote: (prefillBody?: string) => void;
  onTyping: (isTyping: boolean) => void;
  onValidationError: (message: string) => void;
}

export function RoomComposer({
  isPaused,
  sending,
  operatorMode,
  roomAgentCount,
  onlineAgentCount,
  mentionRoster,
  onSend,
  onOpenCreateTask,
  onOpenCreateNote,
  onTyping,
  onValidationError,
}: RoomComposerProps) {
  const { t } = useRoomCopy();
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [manualMenu, setManualMenu] = useState<"slash" | "mention" | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewUrlsRef = useRef<Set<string>>(new Set());
  const attachmentsRef = useRef<PendingAttachment[]>(attachments);
  attachmentsRef.current = attachments;
  const uploadAbortRef = useRef<AbortController | null>(null);
  const dragDepthRef = useRef(0);

  useEffect(() => {
    const urls = previewUrlsRef.current;
    return () => {
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
      for (const url of urls) {
        URL.revokeObjectURL?.(url);
      }
      urls.clear();
    };
  }, []);

  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el || typeof el.scrollHeight !== "number" || !el.style) return;
    el.style.height = "auto";
    const maxPx = 144;
    if (el.scrollHeight > 0) {
      el.style.height = `${Math.min(maxPx, el.scrollHeight)}px`;
    }
  }, []);

  useEffect(() => {
    syncTextareaHeight();
  }, [draft, syncTextareaHeight]);

  const addFiles = useCallback(
    (incoming: FileList | File[]) => {
      const list = Array.from(incoming);
      if (list.length === 0) return;
      const accepted: PendingAttachment[] = [];
      let latestErr: string | null = null;
      for (const file of list) {
        const problem = validateAttachmentFile(file);
        if (problem === "empty") {
          latestErr = t("fileEmpty");
          continue;
        }
        if (problem === "too_large") {
          latestErr = t("fileTooLarge");
          continue;
        }
        if (problem === "unsupported_type") {
          latestErr = t("fileTypeUnsupported");
          continue;
        }
        let previewUrl: string | null = null;
        if (
          file.type.startsWith("image/") &&
          typeof URL !== "undefined" &&
          typeof URL.createObjectURL === "function"
        ) {
          previewUrl = URL.createObjectURL(file);
          previewUrlsRef.current.add(previewUrl);
        }
        accepted.push({
          id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          file,
          previewUrl,
        });
      }
      if (latestErr) {
        setFileError(latestErr);
        onValidationError(latestErr);
      } else {
        setFileError(null);
      }
      if (accepted.length > 0) {
        const remaining = Math.max(0, 8 - attachmentsRef.current.length);
        const kept = accepted.slice(0, remaining);
        for (const dropped of accepted.slice(remaining)) {
          if (dropped.previewUrl) {
            URL.revokeObjectURL?.(dropped.previewUrl);
            previewUrlsRef.current.delete(dropped.previewUrl);
          }
        }
        if (kept.length > 0) {
          const next = [...attachmentsRef.current, ...kept].slice(0, 8);
          attachmentsRef.current = next;
          setAttachments(next);
        }
      }
    },
    [onValidationError, t],
  );

  const removeAttachment = (id: string) => {
    const target = attachmentsRef.current.find((item) => item.id === id);
    if (target?.previewUrl) {
      URL.revokeObjectURL?.(target.previewUrl);
      previewUrlsRef.current.delete(target.previewUrl);
    }
    const next = attachmentsRef.current.filter((item) => item.id !== id);
    attachmentsRef.current = next;
    setAttachments(next);
    setFileError(null);
  };

  const fullMentionRoster = useMemo<RoomMentionCandidate[]>(() => {
    const broadcasts: RoomMentionCandidate[] = [
      {
        id: "broadcast_here",
        displayName: "here",
        role: t("broadcastHereRole"),
        presence: `${onlineAgentCount}`,
        avatarStatus: "online",
        inRoom: true,
        kind: "broadcast",
        notifyCount: onlineAgentCount,
      },
      {
        id: "broadcast_all",
        displayName: "all",
        role: t("broadcastAllRole"),
        presence: `${roomAgentCount}`,
        avatarStatus: "online",
        inRoom: true,
        kind: "broadcast",
        notifyCount: roomAgentCount,
      },
    ];
    return [...mentionRoster, ...broadcasts];
  }, [mentionRoster, onlineAgentCount, roomAgentCount, t]);

  const autoSlash = draft.startsWith("/") && !draft.includes(" ");
  const mentionMatch = /(?:^|\s)@([A-Za-z0-9._-]{0,24})$/.exec(draft);
  const autoMention = Boolean(mentionMatch);

  const slashOpen = manualMenu === "slash" || (autoSlash && dismissedKey !== `slash:${draft}`);
  const mentionOpen =
    !slashOpen &&
    (manualMenu === "mention" || (autoMention && dismissedKey !== `mention:${draft}`));

  const slashMatches = useMemo<StructuredSlashCommand[]>(() => {
    if (!slashOpen) return [];
    const query = autoSlash ? (draft.split(/\s/)[0] ?? "/") : "/";
    return filterStructuredSlashCommands(query).map((cmd) => ({
      ...cmd,
      description: cmd.id === "task" ? t("slashTaskDesc") : t("slashNoteDesc"),
    }));
  }, [autoSlash, draft, slashOpen, t]);

  const mentionMatches = useMemo<RoomMentionCandidate[]>(() => {
    if (!mentionOpen) return [];
    const query = (mentionMatch?.[1] ?? "").toLowerCase();
    return fullMentionRoster
      .filter(
        (m) =>
          !query ||
          m.displayName.toLowerCase().replace(/\s+/g, "-").includes(query) ||
          m.displayName.toLowerCase().includes(query) ||
          m.role.toLowerCase().includes(query),
      )
      .slice(0, 8);
  }, [fullMentionRoster, mentionMatch, mentionOpen]);

  const activeMenuKind: "slash" | "mention" | null =
    slashMatches.length > 0 ? "slash" : mentionMatches.length > 0 ? "mention" : null;
  const activeMenuCount =
    activeMenuKind === "slash"
      ? slashMatches.length
      : activeMenuKind === "mention"
        ? mentionMatches.length
        : 0;
  const boundedIndex = activeMenuCount > 0 ? activeIndex % activeMenuCount : 0;

  const closeMenu = useCallback(() => {
    setManualMenu(null);
    if (autoSlash) setDismissedKey(`slash:${draft}`);
    else if (autoMention) setDismissedKey(`mention:${draft}`);
  }, [autoMention, autoSlash, draft]);

  const applySlash = useCallback(
    (item: StructuredSlashCommand) => {
      setManualMenu(null);
      setDismissedKey(null);
      setActiveIndex(0);
      setDraft("");
      onTyping(false);
      if (item.id === "task") {
        onOpenCreateTask();
      } else if (item.id === "note") {
        onOpenCreateNote();
      }
    },
    [onOpenCreateNote, onOpenCreateTask, onTyping],
  );

  const insertMention = useCallback((displayName: string) => {
    const handle = displayName.replace(/^@/, "").replace(/\s+/g, "-");
    setManualMenu(null);
    setDismissedKey(null);
    setActiveIndex(0);
    setDraft((prev) => {
      if (/(?:^|\s)@[A-Za-z0-9._-]*$/.test(prev)) {
        return prev.replace(/@[A-Za-z0-9._-]*$/, `@${handle} `);
      }
      const sep = prev && !prev.endsWith(" ") && !prev.endsWith("\n") ? " " : "";
      return `${prev}${sep}@${handle} `;
    });
    textareaRef.current?.focus?.();
  }, []);

  const insertCodeBlock = () => {
    setDraft((prev) => {
      const prefix = prev && !prev.endsWith("\n") ? "\n" : "";
      return `${prev}${prefix}\`\`\`\n\n\`\`\``;
    });
    textareaRef.current?.focus?.();
  };

  const handleSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (isPaused || sending) return;
    const trimmed = draft.trim();
    if (!trimmed && attachments.length === 0) return;

    if (trimmed === "/task") {
      setDraft("");
      onTyping(false);
      onOpenCreateTask();
      return;
    }
    if (trimmed.startsWith("/task ") && attachments.length === 0) {
      const title = trimmed.slice(6).trim();
      setDraft("");
      onTyping(false);
      onOpenCreateTask(title);
      return;
    }
    if (trimmed === "/note") {
      setDraft("");
      onTyping(false);
      onOpenCreateNote();
      return;
    }
    if (trimmed.startsWith("/note ") && attachments.length === 0) {
      const body = trimmed.slice(6).trim();
      setDraft("");
      onTyping(false);
      onOpenCreateNote(body);
      return;
    }

    onTyping(false);
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setFileError(null);
    const snapshot = attachmentsRef.current;
    const result = await onSend(trimmed, snapshot, {
      signal: controller.signal,
      onAttachmentUploaded: (id, referenceText) => {
        attachmentsRef.current = attachmentsRef.current.map((item) =>
          item.id === id ? { ...item, uploadedReference: referenceText, failed: false } : item,
        );
        setAttachments(attachmentsRef.current);
      },
      onAttachmentFailed: (id) => {
        attachmentsRef.current = attachmentsRef.current.map((item) =>
          item.id === id ? { ...item, failed: true } : item,
        );
        setAttachments(attachmentsRef.current);
      },
    });
    if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
    if (result.ok) {
      for (const att of snapshot) {
        if (att.previewUrl) {
          URL.revokeObjectURL?.(att.previewUrl);
          previewUrlsRef.current.delete(att.previewUrl);
        }
      }
      setDraft("");
      attachmentsRef.current = [];
      setAttachments([]);
      setFileError(null);
      textareaRef.current?.focus?.();
    } else if (controller.signal.aborted || result.aborted) {
      return;
    } else if (result.error) {
      setFileError(result.error);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (activeMenuKind && activeMenuCount > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((idx) => (idx + 1) % activeMenuCount);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((idx) => (idx - 1 + activeMenuCount) % activeMenuCount);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeMenu();
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey && !e.nativeEvent?.isComposing) || e.key === "Tab") {
        e.preventDefault();
        if (activeMenuKind === "slash") {
          const picked = slashMatches[boundedIndex];
          if (picked) applySlash(picked);
        } else {
          const picked = mentionMatches[boundedIndex];
          if (picked) insertMention(picked.displayName);
        }
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent?.isComposing) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) {
      addFiles(e.target.files);
    }
    if (e.target) {
      e.target.value = "";
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    if (isPaused || sending) return;
    if (e.dataTransfer?.files) {
      addFiles(e.dataTransfer.files);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = e.clipboardData?.files;
    if (files && files.length > 0) {
      addFiles(files);
    }
  };

  const hasAll = /(?:^|\s)@all(?:\s|$)/i.test(draft);
  const hasHere = !hasAll && /(?:^|\s)@here(?:\s|$)/i.test(draft);
  const broadcastCount = hasAll ? roomAgentCount : hasHere ? onlineAgentCount : null;

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      className="relative border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)]/90 px-3 pt-2.5 pb-[env(safe-area-inset-bottom)] sm:px-4"
    >
      <div className={`pb-2.5 ${operatorMode ? "mx-auto max-w-5xl" : "mx-auto max-w-3xl"}`}>
        {slashMatches.length > 0 && (
          <SlashCommandPopover
            items={slashMatches}
            activeIndex={boundedIndex}
            heading={t("slashHeader")}
            onHighlight={setActiveIndex}
            onSelect={applySlash}
            onClose={closeMenu}
          />
        )}

        {mentionMatches.length > 0 && (
          <AgentMentionPopover
            items={mentionMatches}
            activeIndex={boundedIndex}
            heading={t("mentionHeader")}
            onHighlight={setActiveIndex}
            onSelect={(cand) => insertMention(cand.displayName)}
            onClose={closeMenu}
          />
        )}

        <div
          onDragEnter={(e) => {
            e.preventDefault();
            if (isPaused || sending) return;
            dragDepthRef.current += 1;
            setDragging(true);
          }}
          onDragOver={(e) => {
            e.preventDefault();
            if (!isPaused && !sending && !dragging) setDragging(true);
          }}
          onDragLeave={() => {
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
            if (dragDepthRef.current === 0) setDragging(false);
          }}
          onDrop={handleDrop}
          className={`flex flex-col gap-2 rounded-2xl border bg-[var(--k-surface)] p-2.5 shadow-[var(--k-shadow-xs)] transition-colors focus-within:border-[var(--k-accent)] ${
            dragging
              ? "border-[var(--k-accent)] bg-[var(--k-accent-soft)]/30"
              : "border-[var(--k-border-strong)]"
          }`}
        >
          <ComposerAttachments
            attachments={attachments}
            disabled={sending}
            onRemove={removeAttachment}
          />

          {dragging && (
            <div className="rounded-lg border border-dashed border-[var(--k-accent-border)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--k-accent)]">
              {t("dropFilesHint")}
            </div>
          )}

          <textarea
            ref={textareaRef}
            rows={1}
            aria-label={t("composerLabel")}
            aria-controls={
              activeMenuKind === "slash"
                ? "room-slash-listbox"
                : activeMenuKind === "mention"
                  ? "room-mention-listbox"
                  : undefined
            }
            aria-activedescendant={
              activeMenuKind === "slash" && slashMatches[boundedIndex]
                ? `slash-opt-${slashMatches[boundedIndex].id}`
                : activeMenuKind === "mention" && mentionMatches[boundedIndex]
                  ? `mention-opt-${mentionMatches[boundedIndex].id}`
                  : undefined
            }
            value={draft}
            disabled={isPaused || sending}
            onChange={(e) => {
              const next = e.target.value;
              setDraft(next);
              setActiveIndex(0);
              setDismissedKey(null);
              if (manualMenu) setManualMenu(null);
              onTyping(next.trim().length > 0);
            }}
            onBlur={() => onTyping(false)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={isPaused ? t("composerPausedPlaceholder") : t("composerPlaceholder")}
            className="max-h-36 min-h-[1.75rem] w-full resize-none bg-transparent text-[16px] leading-snug text-[var(--k-text)] outline-none placeholder:text-[var(--k-text-muted)] disabled:opacity-50 md:text-[14px]"
          />

          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={ATTACHMENT_ACCEPT_ATTR}
            data-testid="composer-file-input"
            aria-label={t("attachFile")}
            onChange={handleFileChange}
            className="hidden"
          />

          <ComposerToolbar
            isPaused={isPaused}
            sending={sending}
            canCancelUpload={sending && attachments.some((a) => !a.uploadedReference)}
            canSend={Boolean(draft.trim() || attachments.length > 0)}
            mentionOpen={mentionMatches.length > 0}
            broadcastCount={broadcastCount}
            onAttachClick={() => fileInputRef.current?.click?.()}
            onToggleMention={() => {
              if (mentionMatches.length > 0) {
                closeMenu();
              } else {
                setActiveIndex(0);
                setDismissedKey(null);
                setManualMenu("mention");
              }
              textareaRef.current?.focus?.();
            }}
            onInsertCode={insertCodeBlock}
            onCancelUpload={() => uploadAbortRef.current?.abort()}
          />
        </div>

        {fileError && (
          <p
            role="alert"
            data-testid="composer-file-error"
            className="mt-1.5 text-[11.5px] font-medium text-[var(--k-danger)]"
          >
            {fileError}
          </p>
        )}
      </div>
    </form>
  );
}
