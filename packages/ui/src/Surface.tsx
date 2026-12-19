import type { CSSProperties, HTMLAttributes, Ref } from "react";
import { cx } from "./internal";

export type SurfaceVariant = "default" | "raised" | "glass" | "tonal";

export interface SurfaceProps extends HTMLAttributes<HTMLDivElement> {
  variant?: SurfaceVariant;
  interactive?: boolean;
  ref?: Ref<HTMLDivElement>;
}

const VARIANTS: Record<SurfaceVariant, CSSProperties> = {
  default: {
    background: "var(--k-surface)",
    border: "1px solid var(--k-border)",
    boxShadow: "var(--k-shadow-card)",
  },
  raised: {
    background: "var(--k-surface)",
    border: "1px solid var(--k-border)",
    boxShadow: "var(--k-shadow-float)",
  },
  glass: {
    background: "var(--k-surface-glass)",
    border: "1px solid var(--k-border)",
    boxShadow: "var(--k-shadow-card)",
    backdropFilter: "blur(16px)",
    WebkitBackdropFilter: "blur(16px)",
  },
  tonal: {
    background: "var(--k-bg-elevated)",
    border: "1px solid var(--k-border-subtle)",
    boxShadow: "none",
  },
};

/** Shared surface primitive for landing, console and admin. */
export function Surface({
  variant = "default",
  interactive = false,
  className,
  style,
  ref,
  ...rest
}: SurfaceProps) {
  const baseStyle: CSSProperties = {
    boxSizing: "border-box",
    borderRadius: "var(--k-radius-lg)",
    color: "var(--k-text)",
    transition: interactive
      ? "border-color var(--k-motion-fast) var(--k-ease-out), background-color var(--k-motion-fast) var(--k-ease-out), transform var(--k-motion-fast) var(--k-ease-out)"
      : undefined,
    ...VARIANTS[variant],
  };

  return (
    <div
      ref={ref}
      data-surface={variant}
      data-interactive={interactive || undefined}
      className={cx(className)}
      style={style ? { ...baseStyle, ...style } : baseStyle}
      {...rest}
    />
  );
}
