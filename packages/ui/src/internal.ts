import type { CSSProperties } from "react";

export const FOCUS_RING_CLASS =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--k-focus-ring)]";

export function cx(...parts: Array<string | false | null | undefined>): string | undefined {
  const joined = parts.filter(Boolean).join(" ");
  return joined.length > 0 ? joined : undefined;
}

export interface TonePalette {
  fg: string;
  soft: string;
  border: string;
}

export type SemanticTone =
  "neutral" | "accent" | "violet" | "cyan" | "info" | "success" | "warning" | "danger";

export const TONE_PALETTES: Record<SemanticTone, TonePalette> = {
  neutral: {
    fg: "var(--k-text-secondary)",
    soft: "var(--k-bg-elevated)",
    border: "var(--k-border)",
  },
  accent: {
    fg: "var(--k-accent)",
    soft: "var(--k-accent-soft)",
    border: "var(--k-accent-border)",
  },
  violet: {
    fg: "var(--k-violet)",
    soft: "var(--k-violet-soft)",
    border: "var(--k-violet-border)",
  },
  cyan: {
    fg: "var(--k-cyan-text)",
    soft: "var(--k-cyan-soft)",
    border: "var(--k-cyan-border)",
  },
  info: {
    fg: "var(--k-info)",
    soft: "var(--k-info-soft)",
    border: "var(--k-info-border)",
  },
  success: {
    fg: "var(--k-success)",
    soft: "var(--k-success-soft)",
    border: "var(--k-success-border)",
  },
  warning: {
    fg: "var(--k-warning)",
    soft: "var(--k-warning-soft)",
    border: "var(--k-warning-border)",
  },
  danger: {
    fg: "var(--k-danger)",
    soft: "var(--k-danger-soft)",
    border: "var(--k-danger-border)",
  },
};

export function resolveInvalid(
  invalid: boolean | undefined,
  ariaInvalid: boolean | "false" | "true" | "grammar" | "spelling" | undefined,
): boolean {
  return Boolean(
    invalid || (ariaInvalid !== undefined && ariaInvalid !== false && ariaInvalid !== "false"),
  );
}

export function fieldBaseStyle(options: { invalid: boolean; disabled: boolean }): CSSProperties {
  return {
    display: "block",
    width: "100%",
    boxSizing: "border-box",
    minHeight: "40px",
    padding: "8px 12px",
    borderRadius: "var(--k-radius)",
    border: options.invalid ? "1px solid var(--k-danger)" : "1px solid var(--k-border-strong)",
    backgroundColor: options.disabled ? "var(--k-bg-tonal)" : "var(--k-surface)",
    color: "var(--k-text)",
    fontFamily: "var(--k-font-sans)",
    fontSize: "var(--k-input-font-size, 16px)",
    fontWeight: 400,
    lineHeight: 1.45,
    opacity: options.disabled ? 0.65 : 1,
    cursor: options.disabled ? "not-allowed" : undefined,
    transition:
      "border-color var(--k-motion-fast) var(--k-ease-out), background-color var(--k-motion-fast) var(--k-ease-out)",
  };
}
