import { AlertTriangle, CheckCircle2, Info, Keyboard, X, XCircle } from "lucide-react";
import {
  Component,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { NavigateFunction } from "react-router-dom";

/**
 * View Transitions API wrapper for smooth cross-page transitions with clean fallback.
 */
export function navigateWithTransition(navigate: NavigateFunction, to: string): void {
  // Cross-host targets (landing → console) are full-page navigations.
  if (/^https?:\/\//.test(to)) {
    window.location.assign(to);
    return;
  }
  const doc = document as Document & {
    startViewTransition?: (cb: () => void) => void;
  };
  if (
    typeof doc.startViewTransition === "function" &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    doc.startViewTransition(() => {
      void navigate(to);
    });
  } else {
    void navigate(to);
  }
}

export function Badge({
  tone = "neutral",
  children,
}: {
  tone?: "neutral" | "accent" | "violet" | "success" | "warning" | "danger";
  children: ReactNode;
}) {
  const styles: Record<string, string> = {
    neutral: "border-[var(--k-border)] bg-[var(--k-hover)] text-[var(--k-text-secondary)]",
    accent: "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]",
    violet: "border-[var(--k-violet-border)] bg-[var(--k-violet-soft)] text-[var(--k-violet)]",
    success: "border-[#34d39944] bg-[var(--k-success-soft)] text-[var(--k-success)]",
    warning: "border-[#fbbf2444] bg-[var(--k-warning-soft)] text-[var(--k-warning)]",
    danger: "border-[#f8717144] bg-[var(--k-danger-soft)] text-[var(--k-danger)]",
  };
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-medium ${styles[tone]}`}
    >
      {children}
    </span>
  );
}

export interface ToastItem {
  id: string;
  tone: "success" | "error" | "info" | "warning";
  title: string;
  description?: string;
}

interface ToastContextValue {
  pushToast: (toast: Omit<ToastItem, "id">) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

/** Errors raised outside React (unhandled promise rejections) surface as a toast. */
const errorListeners = new Set<(message: string) => void>();
export function reportBackgroundError(error: unknown): void {
  const message =
    error instanceof Error && error.message ? error.message : "Something went wrong. Try again.";
  for (const l of errorListeners) l(message);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const pushToast = useCallback((toast: Omit<ToastItem, "id">) => {
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-3), { ...toast, id }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 3200);
  }, []);

  useEffect(() => {
    const listener = (message: string) => pushToast({ tone: "error", title: message });
    errorListeners.add(listener);
    return () => {
      errorListeners.delete(listener);
    };
  }, [pushToast]);

  const dismiss = (id: string) => setToasts((prev) => prev.filter((item) => item.id !== id));

  const value = useMemo(() => ({ pushToast }), [pushToast]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed right-3 bottom-[8.5rem] left-3 z-[90] flex flex-col gap-2 sm:top-[4.25rem] sm:right-4 sm:bottom-auto sm:left-auto sm:w-[360px]"
      >
        {toasts.map((t) => {
          const Icon =
            t.tone === "success"
              ? CheckCircle2
              : t.tone === "error"
                ? XCircle
                : t.tone === "warning"
                  ? AlertTriangle
                  : Info;
          const color =
            t.tone === "success"
              ? "text-[var(--k-success)]"
              : t.tone === "error"
                ? "text-[var(--k-danger)]"
                : t.tone === "warning"
                  ? "text-[var(--k-warning)]"
                  : "text-[var(--k-accent)]";

          return (
            <div
              key={t.id}
              className="pointer-events-auto flex items-start gap-2.5 rounded-[14px] border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-3.5 shadow-[var(--k-shadow-card)]"
            >
              <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${color}`} />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-semibold text-[var(--k-text)]">{t.title}</div>
                {t.description && (
                  <div className="mt-0.5 text-[12px] text-[var(--k-text-muted)]">
                    {t.description}
                  </div>
                )}
              </div>
              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => dismiss(t.id)}
                className="rounded p-0.5 text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used within ToastProvider");
  return ctx;
}

export function Modal({
  open,
  onClose,
  title,
  subtitle,
  maxWidth = "max-w-lg",
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  maxWidth?: string;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-[80] flex items-center justify-center p-4"
    >
      <div
        className="fixed inset-0 bg-black/70 backdrop-blur-xs"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        className={`relative z-10 w-full ${maxWidth} max-h-[90vh] overflow-y-auto rounded-[20px] border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-6 shadow-[var(--k-shadow-modal)]`}
      >
        <div className="mb-4 flex items-start justify-between gap-4">
          <div>
            <h2 className="m-0 text-[18px] font-semibold tracking-tight text-[var(--k-text)]">
              {title}
            </h2>
            {subtitle && (
              <p className="mt-1 mb-0 text-[13px] text-[var(--k-text-muted)]">{subtitle}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="rounded-lg p-1.5 text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-[18px] border border-dashed border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-6 py-12 text-center">
      <svg
        width="56"
        height="56"
        viewBox="0 0 56 56"
        fill="none"
        aria-hidden="true"
        className="mb-4 opacity-85"
      >
        <rect
          x="6"
          y="6"
          width="44"
          height="44"
          rx="14"
          stroke="var(--k-border-strong)"
          strokeDasharray="4 4"
        />
        <circle cx="28" cy="28" r="10" stroke="var(--k-accent)" strokeWidth="1.5" />
        <circle cx="28" cy="28" r="3" fill="var(--k-violet)" />
      </svg>
      <div className="text-[15px] font-semibold text-[var(--k-text)]">{title}</div>
      <p className="mt-1 max-w-sm text-[13px] text-[var(--k-text-muted)]">{description}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function SkeletonRows({ rows = 4 }: { rows?: number }) {
  return (
    <div className="space-y-2.5" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="k-skeleton h-12 w-full" />
      ))}
    </div>
  );
}

export function KeyboardShortcutsModal({
  open,
  onClose,
  title,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
}) {
  const rows = [
    ["⌘K / Ctrl+K", "Open command palette"],
    ["?", "Show keyboard shortcuts"],
    ["G then R", "Go to active room"],
    ["G then T", "Go to Tasks"],
    ["G then P", "Go to Pull requests"],
    ["C", "Create a new task"],
    ["Esc", "Close active modal or drawer"],
  ];

  return (
    <Modal open={open} onClose={onClose} title={title} maxWidth="max-w-md">
      <div className="space-y-2">
        {rows.map(([keyCombo, desc]) => (
          <div
            key={keyCombo}
            className="flex items-center justify-between rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3.5 py-2.5 text-[13px]"
          >
            <span className="flex items-center gap-2 text-[var(--k-text-secondary)]">
              <Keyboard className="h-3.5 w-3.5 text-[var(--k-accent)]" />
              {desc}
            </span>
            <kbd className="rounded-md border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--k-text)]">
              {keyCombo}
            </kbd>
          </div>
        ))}
      </div>
    </Modal>
  );
}

interface BoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  state: BoundaryState = { hasError: false, message: "" };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { hasError: true, message: error.message || "Unexpected rendering error." };
  }

  componentDidCatch(): void {
    // Handled cleanly in fallback UI without noisy console output.
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen items-center justify-center bg-[var(--k-bg)] p-6">
          <div className="max-w-md rounded-[20px] border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-6 text-center">
            <AlertTriangle className="mx-auto h-8 w-8 text-[var(--k-warning)]" />
            <h1 className="mt-3 text-[18px] font-semibold text-[var(--k-text)]">
              Something went wrong
            </h1>
            <p className="mt-1 text-[13px] text-[var(--k-text-muted)]">{this.state.message}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-4 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)]"
            >
              Reload Kumiro
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
