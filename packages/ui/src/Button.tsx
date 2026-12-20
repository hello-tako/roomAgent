import type { ButtonHTMLAttributes, CSSProperties, Ref } from "react";
import { cx, FOCUS_RING_CLASS } from "./internal";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "color"> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  fullWidth?: boolean;
  ref?: Ref<HTMLButtonElement>;
}

const VARIANT_STYLES: Record<ButtonVariant, CSSProperties> = {
  primary: {
    backgroundColor: "var(--k-accent)",
    color: "var(--k-accent-fg)",
    border: "1px solid transparent",
    boxShadow: "var(--k-shadow)",
  },
  secondary: {
    backgroundColor: "var(--k-surface)",
    color: "var(--k-text)",
    border: "1px solid var(--k-border-strong)",
    boxShadow: "var(--k-shadow-xs)",
  },
  ghost: {
    backgroundColor: "transparent",
    color: "var(--k-text-secondary)",
    border: "1px solid transparent",
    boxShadow: "none",
  },
  danger: {
    backgroundColor: "var(--k-danger)",
    color: "var(--k-accent-fg)",
    border: "1px solid transparent",
    boxShadow: "var(--k-shadow-xs)",
  },
};

const SIZE_STYLES: Record<ButtonSize, CSSProperties> = {
  sm: {
    minHeight: "40px",
    padding: "6px 12px",
    fontSize: "12px",
    borderRadius: "var(--k-radius-sm)",
  },
  md: {
    minHeight: "40px",
    padding: "8px 16px",
    fontSize: "13px",
    borderRadius: "var(--k-radius)",
  },
  lg: {
    minHeight: "44px",
    padding: "10px 20px",
    fontSize: "14px",
    borderRadius: "var(--k-radius)",
  },
};

/** Shared accessible button primitive using canonical `--k-*` tokens. */
export function Button({
  variant = "secondary",
  size = "md",
  loading = false,
  fullWidth = false,
  type = "button",
  disabled,
  className,
  style,
  children,
  ref,
  ...rest
}: ButtonProps) {
  const isDisabled = Boolean(disabled || loading);

  const baseStyle: CSSProperties = {
    display: fullWidth ? "flex" : "inline-flex",
    width: fullWidth ? "100%" : undefined,
    alignItems: "center",
    justifyContent: "center",
    gap: "8px",
    boxSizing: "border-box",
    fontFamily: "var(--k-font-sans)",
    fontWeight: 600,
    lineHeight: 1.25,
    whiteSpace: "nowrap",
    textDecoration: "none",
    cursor: isDisabled ? "not-allowed" : "pointer",
    opacity: isDisabled ? 0.55 : 1,
    transition:
      "background-color var(--k-motion-fast) var(--k-ease-out), border-color var(--k-motion-fast) var(--k-ease-out), color var(--k-motion-fast) var(--k-ease-out), opacity var(--k-motion-fast) var(--k-ease-out)",
    ...VARIANT_STYLES[variant],
    ...SIZE_STYLES[size],
  };

  return (
    <button
      ref={ref}
      type={type}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      data-variant={variant}
      data-size={size}
      className={cx(FOCUS_RING_CLASS, className)}
      style={style ? { ...baseStyle, ...style } : baseStyle}
      {...rest}
    >
      {loading && (
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          className="animate-spin"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" strokeOpacity="0.3" />
          <path d="M21 12a9 9 0 0 0-9-9" />
        </svg>
      )}
      {children}
    </button>
  );
}
