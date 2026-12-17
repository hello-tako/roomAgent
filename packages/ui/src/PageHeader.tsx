import type { CSSProperties, HTMLAttributes, ReactNode, Ref } from "react";
import { cx } from "./internal";

export interface PageHeaderProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
  title: ReactNode;
  description?: ReactNode;
  eyebrow?: ReactNode;
  actions?: ReactNode;
  headingLevel?: 1 | 2 | 3;
  ref?: Ref<HTMLElement>;
}

const HEADING_FONT_SIZE: Record<1 | 2 | 3, string> = {
  1: "22px",
  2: "18px",
  3: "16px",
};

/** Shared page or section header primitive using canonical `--k-*` tokens. */
export function PageHeader({
  title,
  description,
  eyebrow,
  actions,
  headingLevel = 1,
  className,
  style,
  ref,
  ...rest
}: PageHeaderProps) {
  const HeadingTag = headingLevel === 1 ? "h1" : headingLevel === 2 ? "h2" : "h3";

  const baseStyle: CSSProperties = {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: "12px 20px",
    boxSizing: "border-box",
  };

  return (
    <header
      ref={ref}
      className={cx(className)}
      style={style ? { ...baseStyle, ...style } : baseStyle}
      {...rest}
    >
      <div style={{ minWidth: 0, flex: "1 1 240px" }}>
        {eyebrow !== undefined && eyebrow !== null && (
          <div
            style={{
              marginBottom: "6px",
              fontFamily: "var(--k-font-mono)",
              fontSize: "11px",
              fontWeight: 600,
              letterSpacing: "0.08em",
              textTransform: "uppercase",
              color: "var(--k-text-muted)",
            }}
          >
            {eyebrow}
          </div>
        )}
        <HeadingTag
          style={{
            margin: 0,
            fontFamily: "var(--k-font-display)",
            fontSize: HEADING_FONT_SIZE[headingLevel],
            fontWeight: 600,
            lineHeight: 1.25,
            letterSpacing: "-0.02em",
            color: "var(--k-text)",
          }}
        >
          {title}
        </HeadingTag>
        {description !== undefined && description !== null && (
          <p
            style={{
              margin: "6px 0 0",
              fontFamily: "var(--k-font-sans)",
              fontSize: "14px",
              lineHeight: 1.55,
              color: "var(--k-text-secondary)",
            }}
          >
            {description}
          </p>
        )}
      </div>
      {actions !== undefined && actions !== null && (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "8px",
            flexShrink: 0,
          }}
        >
          {actions}
        </div>
      )}
    </header>
  );
}
