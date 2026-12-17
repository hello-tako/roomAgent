import type { CSSProperties, HTMLAttributes, ReactNode, Ref } from "react";
import { cx } from "./internal";

export interface EmptyStateProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
  ref?: Ref<HTMLDivElement>;
}

function DefaultEmptyIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
      <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
    </svg>
  );
}

/** Shared empty-state placeholder primitive using canonical `--k-*` tokens. */
export function EmptyState({
  title,
  description,
  icon,
  action,
  className,
  style,
  ref,
  ...rest
}: EmptyStateProps) {
  const baseStyle: CSSProperties = {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    textAlign: "center",
    boxSizing: "border-box",
    borderRadius: "var(--k-radius-lg)",
    border: "1px dashed var(--k-border-strong)",
    backgroundColor: "var(--k-surface)",
    color: "var(--k-text)",
    padding: "40px 24px",
    boxShadow: "var(--k-shadow-xs)",
  };

  return (
    <div
      ref={ref}
      className={cx(className)}
      style={style ? { ...baseStyle, ...style } : baseStyle}
      {...rest}
    >
      <span
        aria-hidden="true"
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: "40px",
          height: "40px",
          marginBottom: "12px",
          borderRadius: "var(--k-radius)",
          border: "1px solid var(--k-border)",
          backgroundColor: "var(--k-bg-elevated)",
          color: "var(--k-accent)",
        }}
      >
        {icon ?? <DefaultEmptyIcon />}
      </span>
      <div
        style={{
          fontFamily: "var(--k-font-display)",
          fontSize: "15px",
          fontWeight: 600,
          letterSpacing: "-0.015em",
          color: "var(--k-text)",
        }}
      >
        {title}
      </div>
      {description !== undefined && description !== null && (
        <p
          style={{
            margin: "6px 0 0",
            maxWidth: "384px",
            fontFamily: "var(--k-font-sans)",
            fontSize: "13px",
            lineHeight: 1.55,
            color: "var(--k-text-muted)",
          }}
        >
          {description}
        </p>
      )}
      {action !== undefined && action !== null && <div style={{ marginTop: "16px" }}>{action}</div>}
    </div>
  );
}
