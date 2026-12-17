import type { CSSProperties, Ref, SelectHTMLAttributes } from "react";
import { cx, fieldBaseStyle, FOCUS_RING_CLASS, resolveInvalid } from "./internal";

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  invalid?: boolean;
  ref?: Ref<HTMLSelectElement>;
}

/** Shared accessible native select primitive using canonical `--k-*` tokens. */
export function Select({
  invalid,
  disabled,
  className,
  style,
  "aria-invalid": ariaInvalid,
  children,
  ref,
  ...rest
}: SelectProps) {
  const isInvalid = resolveInvalid(invalid, ariaInvalid);
  const baseStyle: CSSProperties = {
    ...fieldBaseStyle({ invalid: isInvalid, disabled: Boolean(disabled) }),
    cursor: disabled ? "not-allowed" : "pointer",
  };

  return (
    <select
      ref={ref}
      disabled={disabled}
      aria-invalid={ariaInvalid !== undefined ? ariaInvalid : isInvalid ? true : undefined}
      className={cx(FOCUS_RING_CLASS, className)}
      style={style ? { ...baseStyle, ...style } : baseStyle}
      {...rest}
    >
      {children}
    </select>
  );
}
