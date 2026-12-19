import type { ButtonHTMLAttributes, CSSProperties, Ref, ReactNode } from "react";
import { cx, FOCUS_RING_CLASS } from "./internal";

export type IconButtonTone = "neutral" | "accent" | "danger";
export type IconButtonSize = "sm" | "md" | "lg";

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  label: string;
  icon: ReactNode;
  tone?: IconButtonTone;
  size?: IconButtonSize;
  ref?: Ref<HTMLButtonElement>;
}

const TONE: Record<IconButtonTone, CSSProperties> = {
  neutral: { color: "var(--k-text-secondary)" },
  accent: { color: "var(--k-accent)" },
  danger: { color: "var(--k-danger)" },
};

const SIZE: Record<IconButtonSize, CSSProperties> = {
  sm: { width: "32px", height: "32px", borderRadius: "var(--k-radius-sm)" },
  md: { width: "40px", height: "40px", borderRadius: "var(--k-radius)" },
  lg: { width: "48px", height: "48px", borderRadius: "var(--k-radius-md)" },
};

/** Square action control with an explicit accessible name. */
export function IconButton({
  label,
  icon,
  tone = "neutral",
  size = "md",
  className,
  style,
  disabled,
  ref,
  type = "button",
  ...rest
}: IconButtonProps) {
  const baseStyle: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    padding: 0,
    border: "1px solid var(--k-border)",
    background: "var(--k-surface)",
    boxShadow: "var(--k-shadow-xs)",
    cursor: disabled ? "not-allowed" : "pointer",
    opacity: disabled ? 0.55 : 1,
    transition:
      "color var(--k-motion-fast) var(--k-ease-out), border-color var(--k-motion-fast) var(--k-ease-out), background-color var(--k-motion-fast) var(--k-ease-out)",
    ...SIZE[size],
    ...TONE[tone],
  };

  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled}
      aria-label={label}
      className={cx(FOCUS_RING_CLASS, className)}
      style={style ? { ...baseStyle, ...style } : baseStyle}
      {...rest}
    >
      {icon}
    </button>
  );
}
