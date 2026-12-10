import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { createContext, useCallback, useContext, useState, type ReactNode } from "react";

export type ToastTone = "success" | "error" | "info";

export interface ToastItem {
  id: string;
  tone: ToastTone;
  title: string;
  description?: string;
}

interface ToastContextValue {
  pushToast: (toast: Omit<ToastItem, "id">) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const dismiss = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushToast = useCallback(
    (toast: Omit<ToastItem, "id">) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [...prev.slice(-3), { ...toast, id }]);
      window.setTimeout(() => {
        dismiss(id);
      }, 4500);
    },
    [dismiss],
  );

  return (
    <ToastContext.Provider value={{ pushToast }}>
      {children}
      <div
        aria-live="polite"
        aria-label="Notifications"
        className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-full max-w-sm flex-col gap-2"
      >
        {toasts.map((item) => {
          const Icon =
            item.tone === "success" ? CheckCircle2 : item.tone === "error" ? AlertCircle : Info;
          const borderColor =
            item.tone === "success"
              ? "var(--status-success-border)"
              : item.tone === "error"
                ? "var(--status-danger-border)"
                : "var(--border-default)";
          const iconColor =
            item.tone === "success"
              ? "var(--status-success-fg)"
              : item.tone === "error"
                ? "var(--status-danger-fg)"
                : "var(--accent)";

          return (
            <div
              key={item.id}
              role="status"
              data-testid={`toast-${item.tone}`}
              style={{ borderColor, boxShadow: "var(--shadow-dropdown)" }}
              className="pointer-events-auto flex items-start gap-2.5 rounded-lg border bg-[var(--bg-surface)] px-3.5 py-2.5 text-[13px]"
            >
              <Icon className="mt-0.5 h-4 w-4 shrink-0" style={{ color: iconColor }} />
              <div className="min-w-0 flex-1">
                <div className="font-medium text-[var(--text-primary)]">{item.title}</div>
                {item.description && (
                  <div className="mt-0.5 text-[12px] text-[var(--text-muted)]">
                    {item.description}
                  </div>
                )}
              </div>
              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => dismiss(item.id)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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
  if (!ctx) {
    throw new Error("useToast must be used inside ToastProvider");
  }
  return ctx;
}
