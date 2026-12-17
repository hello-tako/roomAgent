import type { CSSProperties, HTMLAttributes, Ref } from "react";
import { cx } from "./internal";

export type CardVariant = "default" | "elevated" | "outlined" | "subtle";
export type CardPadding = "none" | "sm" | "md" | "lg";

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  variant?: CardVariant;
  padding?: CardPadding;
  ref?: Ref<HTMLDivElement>;
}

const VARIANT_STYLES: Record<CardVariant, CSSProperties> = {
  default: {
    backgroundColor: "var(--k-surface)",
    border: "1px solid var(--k-border)",
    boxShadow: "var(--k-shadow-card)",
  },
  elevated: {
    backgroundColor: "var(--k-surface)",
    border: "1px solid var(--k-border)",
    boxShadow: "var(--k-shadow-float)",
  },
  outlined: {
    backgroundColor: "var(--k-surface)",
    border: "1px solid var(--k-border-strong)",
    boxShadow: "var(--k-shadow-xs)",
  },
  subtle: {
    backgroundColor: "var(--k-bg-elevated)",
    border: "1px solid var(--k-border-subtle)",
    boxShadow: "none",
  },
};

const PADDING_VALUES: Record<CardPadding, string> = {
  none: "0",
  sm: "12px",
  md: "16px",
  lg: "24px",
};

/** Shared surface container primitive using canonical `--k-*` tokens. */
export function Card({
  variant = "default",
  padding = "md",
  className,
  style,
  children,
  ref,
  ...rest
}: CardProps) {
  const baseStyle: CSSProperties = {
    boxSizing: "border-box",
    borderRadius: "var(--k-radius-lg)",
    color: "var(--k-text)",
    padding: PADDING_VALUES[padding],
    ...VARIANT_STYLES[variant],
  };

  return (
    <div
      ref={ref}
      data-variant={variant}
      className={cx(className)}
      style={style ? { ...baseStyle, ...style } : baseStyle}
      {...rest}
    >
      {children}
    </div>
  );
}
