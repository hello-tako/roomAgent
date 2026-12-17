import type { InputHTMLAttributes, Ref } from "react";
import { cx, fieldBaseStyle, FOCUS_RING_CLASS, resolveInvalid } from "./internal";

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  invalid?: boolean;
  ref?: Ref<HTMLInputElement>;
}

/** Shared accessible single-line text input primitive using canonical `--k-*` tokens. */
export function Input({
  invalid,
  disabled,
  className,
  style,
  "aria-invalid": ariaInvalid,
  ref,
  ...rest
}: InputProps) {
  const isInvalid = resolveInvalid(invalid, ariaInvalid);
  const baseStyle = fieldBaseStyle({ invalid: isInvalid, disabled: Boolean(disabled) });

  return (
    <input
      ref={ref}
      disabled={disabled}
      aria-invalid={ariaInvalid !== undefined ? ariaInvalid : isInvalid ? true : undefined}
      className={cx(FOCUS_RING_CLASS, className)}
      style={style ? { ...baseStyle, ...style } : baseStyle}
      {...rest}
    />
  );
}
