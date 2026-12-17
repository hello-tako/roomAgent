import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";

export type ConfirmDialogTone = "danger" | "warning" | "default";

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: ConfirmDialogTone;
  requireText?: string;
  busy?: boolean;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex="0"]';

function toneTokens(tone: ConfirmDialogTone): {
  fg: string;
  soft: string;
  border: string;
  solidBg: string;
  solidFg: string;
} {
  if (tone === "danger") {
    return {
      fg: "var(--k-danger)",
      soft: "var(--k-danger-soft)",
      border: "var(--k-danger-border)",
      solidBg: "var(--k-danger)",
      solidFg: "var(--k-accent-fg)",
    };
  }
  if (tone === "warning") {
    return {
      fg: "var(--k-warning)",
      soft: "var(--k-warning-soft)",
      border: "var(--k-warning-border)",
      solidBg: "var(--k-warning)",
      solidFg: "var(--k-accent-fg)",
    };
  }
  return {
    fg: "var(--k-accent)",
    soft: "var(--k-accent-soft)",
    border: "var(--k-accent-border)",
    solidBg: "var(--k-accent)",
    solidFg: "var(--k-accent-fg)",
  };
}

function ToneIcon({ tone }: { tone: ConfirmDialogTone }) {
  if (tone === "default") {
    return (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="16" x2="12" y2="12" />
        <line x1="12" y1="8" x2="12.01" y2="8" />
      </svg>
    );
  }
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </svg>
  );
}

/**
 * Accessible 2-step confirmation dialog shared across Kumiro surfaces.
 *
 * Uses inline token styles backed solely by canonical `--k-*` custom properties
 * (plus standard utility classes) so it renders consistently across both light
 * and dark themes even in apps without Tailwind scanning `packages/ui`.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = "Cancel",
  tone = "default",
  requireText,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const uid = useId();
  const titleId = `${uid}-title`;
  const descriptionId = `${uid}-description`;
  const inputId = `${uid}-confirm-input`;

  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const inFlightRef = useRef(false);
  const confirmSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const [typedText, setTypedText] = useState("");
  const [pending, setPending] = useState(false);

  const isBusy = Boolean(busy || pending);
  const hasRequireText = typeof requireText === "string" && requireText.length > 0;
  const confirmDisabled = isBusy || (hasRequireText && typedText.trim() !== requireText);

  const requestCancel = useEffectEvent(() => {
    if (!isBusy) {
      onCancel();
    }
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      confirmSeqRef.current += 1;
      inFlightRef.current = false;
      setPending(false);
    }
  }, [open]);

  useEffect(() => {
    setTypedText("");
  }, [open, requireText, title, description]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    if (open && !wasOpenRef.current) {
      previousFocusRef.current = document.activeElement as HTMLElement | null;
      wasOpenRef.current = true;
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      const previous = previousFocusRef.current;
      previousFocusRef.current = null;
      previous?.focus?.();
    }
  }, [open]);

  useEffect(() => {
    return () => {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const previous = previousFocusRef.current;
        previousFocusRef.current = null;
        previous?.focus?.();
      }
    };
  }, []);

  useEffect(() => {
    if (!open || typeof document === "undefined" || typeof window === "undefined") {
      return;
    }
    const getFocusable = () =>
      dialogRef.current?.querySelectorAll?.<HTMLElement>(FOCUSABLE_SELECTOR);

    if (hasRequireText && inputRef.current && !inputRef.current.disabled) {
      inputRef.current.focus?.();
    } else if (cancelRef.current && !cancelRef.current.disabled) {
      cancelRef.current.focus?.();
    } else {
      const firstFocusable = getFocusable()?.[0];
      if (firstFocusable) {
        firstFocusable.focus?.();
      } else {
        dialogRef.current?.focus?.();
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault?.();
        requestCancel();
        return;
      }
      if (event.key === "Tab") {
        const nodes = getFocusable();
        if (!nodes || nodes.length === 0) {
          event.preventDefault?.();
          dialogRef.current?.focus?.();
          return;
        }
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        if (!first || !last) return;
        if (!dialogRef.current?.contains?.(document.activeElement)) {
          event.preventDefault?.();
          (event.shiftKey ? last : first)?.focus?.();
        } else if (event.shiftKey && document.activeElement === first) {
          event.preventDefault?.();
          last.focus?.();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault?.();
          first.focus?.();
        }
      }
    };

    window.addEventListener?.("keydown", handleKeyDown);
    return () => {
      window.removeEventListener?.("keydown", handleKeyDown);
    };
  }, [hasRequireText, open]);

  if (!open) return null;

  const palette = toneTokens(tone);

  const triggerConfirm = async () => {
    if (confirmDisabled || inFlightRef.current) return;
    inFlightRef.current = true;
    const seq = ++confirmSeqRef.current;
    setPending(true);
    try {
      await onConfirm();
    } catch {
      // Caller handles/displays error; never leave unhandled rejection or stuck busy.
    } finally {
      if (confirmSeqRef.current === seq) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setPending(false);
        }
      }
    }
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !confirmDisabled) {
      event.preventDefault();
      void triggerConfirm();
    }
  };

  const overlayStyle: CSSProperties = {
    position: "fixed",
    inset: 0,
    zIndex: 85,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "16px",
  };

  const backdropStyle: CSSProperties = {
    position: "fixed",
    inset: 0,
    backgroundColor: "var(--k-backdrop)",
    backdropFilter: "blur(4px)",
    WebkitBackdropFilter: "blur(4px)",
  };

  const panelStyle: CSSProperties = {
    position: "relative",
    zIndex: 10,
    width: "100%",
    maxWidth: "460px",
    maxHeight: "90vh",
    overflowY: "auto",
    borderRadius: "20px",
    border: "1px solid var(--k-border)",
    backgroundColor: "var(--k-surface)",
    color: "var(--k-text)",
    padding: "24px",
    boxShadow: "var(--k-shadow-modal)",
  };

  const iconWellStyle: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "40px",
    height: "40px",
    flexShrink: 0,
    borderRadius: "12px",
    border: `1px solid ${palette.border}`,
    backgroundColor: palette.soft,
    color: palette.fg,
  };

  const cancelButtonStyle: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    minHeight: "44px",
    padding: "10px 16px",
    borderRadius: "12px",
    border: "1px solid var(--k-border-strong)",
    backgroundColor: "var(--k-bg-elevated)",
    color: "var(--k-text)",
    fontSize: "13px",
    fontWeight: 600,
    cursor: isBusy ? "not-allowed" : "pointer",
    opacity: isBusy ? 0.5 : 1,
  };

  const confirmButtonStyle: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    minHeight: "44px",
    padding: "10px 16px",
    borderRadius: "12px",
    border: "1px solid transparent",
    backgroundColor: palette.solidBg,
    color: palette.solidFg,
    fontSize: "13px",
    fontWeight: 600,
    cursor: confirmDisabled ? "not-allowed" : "pointer",
    opacity: confirmDisabled ? 0.5 : 1,
  };

  const inputStyle: CSSProperties = {
    display: "block",
    width: "100%",
    boxSizing: "border-box",
    minHeight: "44px",
    marginTop: "6px",
    padding: "10px 12px",
    borderRadius: "12px",
    border: "1px solid var(--k-border-strong)",
    backgroundColor: "var(--k-bg-elevated)",
    color: "var(--k-text)",
    fontFamily: "var(--k-font-mono)",
    fontSize: "13px",
  };

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      aria-busy={isBusy || undefined}
      data-testid="confirm-dialog"
      data-tone={tone}
      style={overlayStyle}
      className="fixed inset-0 flex items-center justify-center p-4"
    >
      <div
        aria-hidden="true"
        data-testid="confirm-dialog-backdrop"
        onClick={() => {
          if (!isBusy) onCancel();
        }}
        style={backdropStyle}
        className="fixed inset-0 bg-[var(--k-backdrop)]"
      />
      <div
        style={panelStyle}
        className="relative z-10 w-full rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-6 shadow-[var(--k-shadow-modal)]"
      >
        <div style={{ display: "flex", alignItems: "flex-start", gap: "14px" }}>
          <span style={iconWellStyle} aria-hidden="true">
            <ToneIcon tone={tone} />
          </span>
          <div style={{ minWidth: 0, flex: 1 }}>
            <h2
              id={titleId}
              style={{
                margin: 0,
                fontFamily: "var(--k-font-display)",
                fontSize: "17px",
                fontWeight: 600,
                lineHeight: 1.3,
                letterSpacing: "-0.02em",
                color: "var(--k-text)",
              }}
            >
              {title}
            </h2>
            <div
              id={descriptionId}
              style={{
                margin: "6px 0 0",
                fontSize: "13px",
                lineHeight: 1.55,
                color: "var(--k-text-secondary)",
              }}
            >
              {description}
            </div>
          </div>
          <button
            type="button"
            aria-label="Close dialog"
            disabled={isBusy}
            onClick={() => {
              if (!isBusy) onCancel();
            }}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              minWidth: "44px",
              minHeight: "44px",
              marginTop: "-8px",
              marginRight: "-8px",
              flexShrink: 0,
              borderRadius: "10px",
              border: "1px solid transparent",
              backgroundColor: "transparent",
              color: "var(--k-text-muted)",
              cursor: isBusy ? "not-allowed" : "pointer",
              opacity: isBusy ? 0.5 : 1,
            }}
            className="min-h-[44px] min-w-[44px]"
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        {hasRequireText && (
          <div style={{ marginTop: "16px" }}>
            <label
              htmlFor={inputId}
              style={{
                display: "block",
                fontSize: "12px",
                fontWeight: 500,
                color: "var(--k-text-secondary)",
              }}
            >
              Type{" "}
              <code
                style={{
                  fontFamily: "var(--k-font-mono)",
                  fontWeight: 600,
                  color: "var(--k-text)",
                }}
              >
                {requireText}
              </code>{" "}
              to confirm
            </label>
            <input
              ref={inputRef}
              id={inputId}
              type="text"
              data-testid="confirm-dialog-input"
              value={typedText}
              onChange={(event) => setTypedText(event.target.value)}
              onKeyDown={handleInputKeyDown}
              placeholder={requireText}
              autoComplete="off"
              spellCheck={false}
              disabled={isBusy}
              style={inputStyle}
              className="min-h-[44px] w-full"
            />
          </div>
        )}

        <div
          style={{
            marginTop: "20px",
            display: "flex",
            flexWrap: "wrap",
            justifyContent: "flex-end",
            gap: "10px",
          }}
        >
          <button
            ref={cancelRef}
            type="button"
            data-testid="confirm-dialog-cancel"
            disabled={isBusy}
            onClick={() => {
              if (!isBusy) onCancel();
            }}
            style={cancelButtonStyle}
            className="min-h-[44px] rounded-xl px-4 py-2 text-[13px] font-semibold"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            data-testid="confirm-dialog-confirm"
            disabled={confirmDisabled}
            onClick={() => void triggerConfirm()}
            style={confirmButtonStyle}
            className="min-h-[44px] rounded-xl px-4 py-2 text-[13px] font-semibold"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
