import type { CSSProperties, HTMLAttributes, ReactNode, Ref } from "react";
import { cx, FOCUS_RING_CLASS, TONE_PALETTES } from "./internal";

export type AlertBannerTone = "info" | "success" | "warning" | "danger";

export interface AlertBannerProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  tone?: AlertBannerTone;
  title?: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
  dismissLabel?: string;
  ref?: Ref<HTMLDivElement>;
}

function BannerIcon({ tone }: { tone: AlertBannerTone }) {
  const shared = {
    width: 18,
    height: 18,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
  };

  if (tone === "success") {
    return (
      <svg {...shared}>
        <circle cx="12" cy="12" r="10" />
        <path d="m9 12 2 2 4-4" />
      </svg>
    );
  }
  if (tone === "warning") {
    return (
      <svg {...shared}>
        <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
        <line x1="12" y1="9" x2="12" y2="13" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
    );
  }
  if (tone === "danger") {
    return (
      <svg {...shared}>
        <circle cx="12" cy="12" r="10" />
        <line x1="15" y1="9" x2="9" y2="15" />
        <line x1="9" y1="9" x2="15" y2="15" />
      </svg>
    );
  }
  return (
    <svg {...shared}>
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="16" x2="12" y2="12" />
      <line x1="12" y1="8" x2="12.01" y2="8" />
    </svg>
  );
}

/** Shared accessible inline status/alert banner primitive using canonical `--k-*` tokens. */
export function AlertBanner({
  tone = "info",
  title,
  action,
  onDismiss,
  dismissLabel = "Dismiss",
  role,
  "aria-live": ariaLive,
  className,
  style,
  children,
  ref,
  ...rest
}: AlertBannerProps) {
  const palette = TONE_PALETTES[tone];
  const resolvedRole = role ?? (tone === "danger" || tone === "warning" ? "alert" : "status");
  const resolvedLive = ariaLive ?? (resolvedRole === "alert" ? "assertive" : "polite");

  const baseStyle: CSSProperties = {
    display: "flex",
    alignItems: "flex-start",
    gap: "12px",
    boxSizing: "border-box",
    borderRadius: "var(--k-radius-md)",
    border: `1px solid ${palette.border}`,
    backgroundColor: palette.soft,
    color: "var(--k-text)",
    padding: "12px 16px",
  };

  return (
    <div
      ref={ref}
      role={resolvedRole}
      aria-live={resolvedLive}
      data-tone={tone}
      className={cx(className)}
      style={style ? { ...baseStyle, ...style } : baseStyle}
      {...rest}
    >
      <span
        style={{
          display: "inline-flex",
          flexShrink: 0,
          marginTop: "1px",
          color: palette.fg,
        }}
      >
        <BannerIcon tone={tone} />
      </span>
      <div style={{ minWidth: 0, flex: 1 }}>
        {title !== undefined && title !== null && (
          <div
            style={{
              fontFamily: "var(--k-font-sans)",
              fontSize: "13px",
              fontWeight: 600,
              lineHeight: 1.4,
              color: palette.fg,
            }}
          >
            {title}
          </div>
        )}
        {children !== undefined && children !== null && (
          <div
            style={{
              marginTop: title !== undefined && title !== null ? "2px" : 0,
              fontFamily: "var(--k-font-sans)",
              fontSize: "13px",
              lineHeight: 1.5,
              color: "var(--k-text-secondary)",
            }}
          >
            {children}
          </div>
        )}
        {action !== undefined && action !== null && (
          <div style={{ marginTop: "8px" }}>{action}</div>
        )}
      </div>
      {onDismiss && (
        <button
          type="button"
          aria-label={dismissLabel}
          onClick={onDismiss}
          className={FOCUS_RING_CLASS}
          style={{
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
            minWidth: "40px",
            minHeight: "40px",
            marginTop: "-8px",
            marginRight: "-8px",
            padding: 0,
            borderRadius: "var(--k-radius-sm)",
            border: "1px solid transparent",
            backgroundColor: "transparent",
            boxShadow: "none",
            color: palette.fg,
            cursor: "pointer",
          }}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      )}
    </div>
  );
}
