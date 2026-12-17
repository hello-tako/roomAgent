import type { CSSProperties, HTMLAttributes, Ref } from "react";
import { cx, TONE_PALETTES, type SemanticTone } from "./internal";

export type BadgeTone = SemanticTone;

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
  ref?: Ref<HTMLSpanElement>;
}

/** Shared status badge primitive using canonical `--k-*` tokens. */
export function Badge({ tone = "neutral", className, style, children, ref, ...rest }: BadgeProps) {
  const palette = TONE_PALETTES[tone];
  const baseStyle: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    boxSizing: "border-box",
    borderRadius: "var(--k-radius-pill)",
    border: `1px solid ${palette.border}`,
    backgroundColor: palette.soft,
    color: palette.fg,
    padding: "2px 10px",
    fontFamily: "var(--k-font-mono)",
    fontSize: "11px",
    fontWeight: 500,
    lineHeight: 1.5,
    whiteSpace: "nowrap",
    boxShadow: "var(--k-shadow-xs)",
  };

  return (
    <span
      ref={ref}
      data-tone={tone}
      className={cx(className)}
      style={style ? { ...baseStyle, ...style } : baseStyle}
      {...rest}
    >
      {children}
    </span>
  );
}
