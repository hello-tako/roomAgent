import { AlertTriangle, CheckCircle2, Info, Keyboard, X, XCircle } from "lucide-react";
import {
  Component,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { NavigateFunction } from "react-router-dom";
import { reportBackgroundError, subscribeBackgroundErrors } from "./error-bus";
import { ToastMotion } from "./ToastMotion";
import { Reveal } from "./motion";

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
  tone?: "neutral" | "accent" | "violet" | "cyan" | "success" | "warning" | "danger";
  children: ReactNode;
}) {
  const styles: Record<string, string> = {
    neutral: "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)]",
    accent: "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]",
    violet: "border-[var(--k-violet-border)] bg-[var(--k-violet-soft)] text-[var(--k-violet)]",
    cyan: "border-[var(--k-cyan-border)] bg-[var(--k-cyan-soft)] text-[var(--k-cyan-text)]",
    success: "border-[var(--k-success-border)] bg-[var(--k-success-soft)] text-[var(--k-success)]",
    warning: "border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] text-[var(--k-warning)]",
    danger: "border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] text-[var(--k-danger)]",
  };
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-medium shadow-[var(--k-shadow-xs)] ${styles[tone]}`}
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
export { reportBackgroundError };

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const pushToast = useCallback((toast: Omit<ToastItem, "id">) => {
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-3), { ...toast, id }]);
  }, []);

  useEffect(() => {
    return subscribeBackgroundErrors((message) => pushToast({ tone: "error", title: message }));
  }, [pushToast]);

  const dismiss = (id: string) => setToasts((prev) => prev.filter((item) => item.id !== id));

  const value = useMemo(() => ({ pushToast }), [pushToast]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed right-3 bottom-[4.75rem] left-3 z-[90] flex flex-col gap-2 sm:top-[4rem] sm:right-4 sm:bottom-auto sm:left-auto sm:w-[368px]"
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
          const railColor =
            t.tone === "success"
              ? "bg-[var(--k-success)]"
              : t.tone === "error"
                ? "bg-[var(--k-danger)]"
                : t.tone === "warning"
                  ? "bg-[var(--k-warning)]"
                  : "bg-[var(--k-accent)]";

          return (
            <ToastMotion key={t.id} expire={() => dismiss(t.id)}>
              <div className="pointer-events-auto relative flex items-start gap-2.5 overflow-hidden rounded-[14px] border border-[var(--k-border)] bg-[var(--k-surface)] py-3.5 pr-3.5 pl-4 shadow-[var(--k-shadow-float)]">
                <span aria-hidden="true" className={`absolute inset-y-0 left-0 w-1 ${railColor}`} />
                <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${color}`} />
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-semibold text-[var(--k-text)]">{t.title}</div>
                  {t.description && (
                    <div className="mt-0.5 text-[12px] leading-relaxed text-[var(--k-text-muted)]">
                      {t.description}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  aria-label="Dismiss notification"
                  onClick={() => dismiss(t.id)}
                  className="rounded-lg p-1 text-[var(--k-text-muted)] transition-colors hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </ToastMotion>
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
  const modalRef = useRef<HTMLDivElement>(null);
  const close = useEffectEvent(onClose);
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const focusable = () =>
      modalRef.current?.querySelectorAll?.<HTMLElement>(
        'button, input, textarea, select, a[href], [tabindex="0"]',
      );
    const autoTarget = modalRef.current?.querySelector?.<HTMLElement>(
      "[autofocus], [data-autofocus], input:not([disabled]), textarea:not([disabled])",
    );
    (autoTarget ?? focusable()?.[0])?.focus?.();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
      if (e.key === "Tab") {
        const nodes = focusable();
        const first = nodes?.[0],
          last = nodes?.[nodes.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      previous?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      ref={modalRef}
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-[80] flex items-center justify-center p-4"
    >
      <div
        className="fixed inset-0 bg-[var(--k-backdrop)] backdrop-blur-xs"
        onClick={onClose}
        aria-hidden="true"
      />
      <Reveal
        className={`relative z-10 w-full ${maxWidth} max-h-[90vh] overflow-y-auto rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-6 shadow-[var(--k-shadow-modal)]`}
      >
        <div className="mb-4 flex items-start justify-between gap-4 border-b border-[var(--k-border-subtle)] pb-3.5">
          <div className="min-w-0">
            <h2 className="m-0 text-[17px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
              {title}
            </h2>
            {subtitle && (
              <p className="mt-1 mb-0 text-[13px] leading-relaxed text-[var(--k-text-muted)]">
                {subtitle}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="shrink-0 rounded-lg border border-transparent p-1.5 text-[var(--k-text-muted)] transition-colors hover:border-[var(--k-border)] hover:bg-[var(--k-bg-elevated)] hover:text-[var(--k-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        {children}
      </Reveal>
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
    <div className="k-grid-bg flex flex-col items-center justify-center rounded-[18px] border border-dashed border-[var(--k-border-strong)] bg-[var(--k-surface)] px-6 py-12 text-center shadow-[var(--k-shadow-xs)]">
      <span
        aria-hidden="true"
        className="mb-3 inline-flex h-10 w-10 items-center justify-center rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-accent)]"
      >
        <svg
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
          <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
        </svg>
      </span>
      <div className="text-[15px] font-semibold tracking-[-0.015em] text-[var(--k-text)]">
        {title}
      </div>
      <p className="mt-1 max-w-sm text-[13px] leading-relaxed text-[var(--k-text-muted)]">
        {description}
      </p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function SkeletonRows({ rows = 4 }: { rows?: number }) {
  return (
    <div className="space-y-2.5" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }).map((_, i) => (
        <div
          key={i}
          className="k-skeleton h-12 w-full rounded-[12px] border border-[var(--k-border-subtle)]"
        />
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
    ["Alt+Shift+T", "Toggle Dark / Light theme"],
    ["Alt+Shift+O", "Toggle Room Focus / Operator mode"],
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
            <kbd className="rounded-md border border-[var(--k-border)] bg-[var(--k-surface)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)]">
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
  name: string;
  message: string;
}

const BOUNDARY_TEXT = {
  en: {
    title: "Kumiro hit an error",
    hint: "Your workspace and sign-in are safe. If you use the browser's Translate feature, turn it off for this site; Kumiro has English, Tiếng Việt and 日本語 built in.",
    reload: "Reload",
    home: "Open console home",
  },
  vi: {
    title: "Kumiro gặp lỗi",
    hint: "Workspace và phiên đăng nhập của bạn vẫn an toàn. Nếu bạn đang dùng tính năng Dịch của trình duyệt, hãy tắt nó cho trang này; Kumiro đã có sẵn Tiếng Việt.",
    reload: "Tải lại",
    home: "Về trang console",
  },
  ja: {
    title: "Kumiro でエラーが発生しました",
    hint: "ワークスペースとサインインは保持されています。ブラウザの翻訳機能を使っている場合はこのサイトでオフにしてください（日本語に対応しています）。",
    reload: "再読み込み",
    home: "コンソールへ",
  },
} as const;

function boundaryLocale(): keyof typeof BOUNDARY_TEXT {
  try {
    const saved = window.localStorage.getItem("kumiro_locale");
    if (saved === "vi" || saved === "ja" || saved === "en") return saved;
    const base = (navigator.language || "en").toLowerCase().split("-")[0];
    return base === "vi" || base === "ja" ? base : "en";
  } catch {
    return "en";
  }
}

export class ErrorBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  state: BoundaryState = { hasError: false, name: "", message: "" };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    const err = error instanceof Error ? error : new Error(String(error));
    const code = (err as Error & { code?: unknown }).code;
    return {
      hasError: true,
      name: typeof code === "string" && code ? code : err.name || "Error",
      message: err.message || "Unexpected rendering error.",
    };
  }

  componentDidCatch(error: unknown): void {
    console.error("Kumiro render error", error);
  }

  render() {
    if (this.state.hasError) {
      const text = BOUNDARY_TEXT[boundaryLocale()];
      const inConsole =
        typeof window !== "undefined" && window.location.pathname.startsWith("/app");
      return (
        <div
          translate="no"
          className="notranslate flex min-h-screen items-center justify-center bg-[var(--k-bg)] p-6"
        >
          <div
            role="alert"
            data-testid="error-boundary"
            className="w-full max-w-md rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-6 text-center shadow-[var(--k-shadow-card)]"
          >
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)]">
              <AlertTriangle className="h-6 w-6 text-[var(--k-warning)]" />
            </div>
            <h1 className="mt-3.5 text-[18px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
              {text.title}
            </h1>
            <p className="mt-2 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3 py-2 font-mono text-[12px] break-words text-[var(--k-danger)]">
              {this.state.name}: {this.state.message}
            </p>
            <p className="mt-3 text-[13px] leading-relaxed text-[var(--k-text-muted)]">
              {text.hint}
            </p>
            <div className="mt-5 flex flex-wrap justify-center gap-2">
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)]"
              >
                {text.reload}
              </button>
              {inConsole && (
                <a
                  href="/app/rooms"
                  className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent-border)]"
                >
                  {text.home}
                </a>
              )}
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
