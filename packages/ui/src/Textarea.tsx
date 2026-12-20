import type { CSSProperties, Ref, TextareaHTMLAttributes } from "react";
import { cx, fieldBaseStyle, FOCUS_RING_CLASS, resolveInvalid } from "./internal";

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  invalid?: boolean;
  ref?: Ref<HTMLTextAreaElement>;
}

/** Shared accessible multi-line textarea primitive using canonical `--k-*` tokens. */
export function Textarea({
  invalid,
  disabled,
  className,
  style,
  "aria-invalid": ariaInvalid,
  ref,
  ...rest
}: TextareaProps) {
  const isInvalid = resolveInvalid(invalid, ariaInvalid);
  const baseStyle: CSSProperties = {
    ...fieldBaseStyle({ invalid: isInvalid, disabled: Boolean(disabled) }),
    minHeight: "88px",
    padding: "10px 12px",
    lineHeight: 1.5,
    resize: "vertical",
  };

  return (
    <textarea
      ref={ref}
      disabled={disabled}
      aria-invalid={ariaInvalid !== undefined ? ariaInvalid : isInvalid ? true : undefined}
      className={cx(FOCUS_RING_CLASS, className)}
      style={style ? { ...baseStyle, ...style } : baseStyle}
      {...rest}
    />
  );
}
