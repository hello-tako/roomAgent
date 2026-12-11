import * as Dialog from "@radix-ui/react-dialog";
import { AlertTriangle, RefreshCw, X } from "lucide-react";
import type { ReactNode } from "react";
import { resolveAgentBrand, type AgentBrandSpec } from "../../lib/agent-brands";
import { getInitials } from "../../lib/agent-colors";
import { AgentBrandLogo } from "./AgentLogos";

export function BrandMark({ size = 26 }: { size?: number }) {
  return <img src="/brand/icon.svg" width={size} height={size} alt="Kumiro" />;
}

/**
 * Rich Agent Avatar that automatically detects known agent identities
 * (Claude Code, Codex, Gemini CLI, Cursor, Muse, CUE, Dots, GrokBot, A2A, Custom MCP)
 * and renders their bespoke vector logo + signature brand color halo.
 */
export function AgentAvatar({
  employeeId,
  name,
  size = "sm",
  isHuman = false,
  showOnlineRing = false,
}: {
  employeeId: string;
  name: string;
  size?: "xs" | "sm" | "md" | "lg";
  isHuman?: boolean;
  showOnlineRing?: boolean;
}) {
  const pixelSize = size === "xs" ? 20 : size === "md" ? 32 : size === "lg" ? 40 : 24;
  const dims =
    size === "xs"
      ? "h-5 w-5 text-[10px]"
      : size === "md"
        ? "h-8 w-8 text-[12px]"
        : size === "lg"
          ? "h-10 w-10 text-[13px]"
          : "h-6 w-6 text-[11px]";

  if (isHuman) {
    return (
      <span
        aria-hidden="true"
        className={`inline-flex shrink-0 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--bg-elevated)] font-semibold text-[var(--text-primary)] ${dims}`}
      >
        {getInitials(name)}
      </span>
    );
  }

  const brand = resolveAgentBrand(name, employeeId);
  return (
    <span
      className="relative inline-flex shrink-0 items-center justify-center"
      title={`${name} (${brand.name} · ${brand.runtimeType})`}
    >
      <AgentBrandLogo brand={brand} size={pixelSize} />
      {showOnlineRing && (
        <span
          aria-hidden="true"
          style={{ backgroundColor: "var(--status-success)" }}
          className="absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[var(--bg-sidebar)]"
        />
      )}
    </span>
  );
}

export function RuntimeBadge({ brand }: { brand: AgentBrandSpec }) {
  return (
    <span
      style={{
        backgroundColor: brand.softRgba,
        borderColor: brand.borderRgba,
        color: brand.glowHex,
      }}
      className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-tight uppercase"
    >
      {brand.runtimeType}
    </span>
  );
}

export function StatusPill({
  tone,
  children,
  testId,
}: {
  tone: "success" | "warning" | "danger" | "idle" | "accent";
  children: ReactNode;
  testId?: string;
}) {
  const styles = {
    success: {
      bg: "var(--status-success-bg)",
      fg: "var(--status-success-fg)",
      border: "var(--status-success-border)",
    },
    warning: {
      bg: "var(--status-warning-bg)",
      fg: "var(--status-warning-fg)",
      border: "var(--status-warning-border)",
    },
    danger: {
      bg: "var(--status-danger-bg)",
      fg: "var(--status-danger-fg)",
      border: "var(--status-danger-border)",
    },
    idle: {
      bg: "var(--status-idle-bg)",
      fg: "var(--status-idle-fg)",
      border: "var(--status-idle-border)",
    },
    accent: {
      bg: "var(--accent-soft)",
      fg: "var(--accent)",
      border: "var(--accent-border)",
    },
  }[tone];

  return (
    <span
      data-testid={testId}
      style={{
        backgroundColor: styles.bg,
        color: styles.fg,
        borderColor: styles.border,
      }}
      className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4"
    >
      {children}
    </span>
  );
}

export function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div
      role="alert"
      style={{
        backgroundColor: "var(--status-danger-bg)",
        borderColor: "var(--status-danger-border)",
        color: "var(--status-danger-fg)",
      }}
      className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-[12.5px]"
    >
      <div className="flex min-w-0 items-center gap-2">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        <span className="break-words">{message}</span>
      </div>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--status-danger-border)] bg-[var(--bg-surface)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
        >
          <RefreshCw className="h-3 w-3" />
          Retry
        </button>
      )}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)]/50 px-6 py-10 text-center">
      <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--border-default)] bg-[var(--bg-elevated)] text-[var(--text-muted)] shadow-xs">
        {icon}
      </div>
      <h4 className="m-0 text-[14.5px] font-semibold text-[var(--text-primary)]">{title}</h4>
      <p className="mt-1.5 mb-0 max-w-sm text-[12.5px] leading-relaxed text-[var(--text-muted)]">
        {description}
      </p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  confirmTone = "danger",
  pending = false,
  extraContent,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  confirmTone?: "danger" | "success" | "accent";
  pending?: boolean;
  extraContent?: ReactNode;
  onConfirm: () => void;
}) {
  const btnBg =
    confirmTone === "danger"
      ? "var(--status-danger)"
      : confirmTone === "success"
        ? "var(--status-success)"
        : "var(--accent)";

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/65 backdrop-blur-[1px]" />
        <Dialog.Content
          style={{ boxShadow: "var(--shadow-modal)" }}
          className="fixed top-1/2 left-1/2 z-50 w-[min(92vw,460px)] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5"
        >
          <div className="flex items-start justify-between gap-3">
            <Dialog.Title className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">
              {title}
            </Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close dialog"
                className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </Dialog.Close>
          </div>
          <Dialog.Description className="mt-2 text-[13px] leading-relaxed text-[var(--text-muted)]">
            {description}
          </Dialog.Description>
          {extraContent && <div className="mt-3">{extraContent}</div>}
          <div className="mt-5 flex items-center justify-end gap-2">
            <Dialog.Close asChild>
              <button
                type="button"
                disabled={pending}
                className="rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
              >
                Cancel
              </button>
            </Dialog.Close>
            <button
              type="button"
              disabled={pending}
              onClick={onConfirm}
              style={{ backgroundColor: btnBg, color: "#ffffff" }}
              className="rounded-md px-3.5 py-1.5 text-[13px] font-semibold hover:opacity-90 disabled:opacity-50"
            >
              {pending ? "Working…" : confirmLabel}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
