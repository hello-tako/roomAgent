import type { CSSProperties, HTMLAttributes, Ref } from "react";
import { cx } from "./internal";

export interface SkeletonProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  width?: CSSProperties["width"];
  height?: CSSProperties["height"];
  radius?: "sm" | "md" | "lg" | "pill";
  ref?: Ref<HTMLSpanElement>;
}

const RADIUS: Record<NonNullable<SkeletonProps["radius"]>, string> = {
  sm: "var(--k-radius-sm)",
  md: "var(--k-radius)",
  lg: "var(--k-radius-lg)",
  pill: "var(--k-radius-pill)",
};

/** A content placeholder that inherits the current light or dark theme. */
export function Skeleton({
  width = "100%",
  height = "12px",
  radius = "md",
  className,
  style,
  ref,
  ...rest
}: SkeletonProps) {
  const baseStyle: CSSProperties = {
    display: "block",
    width,
    height,
    borderRadius: RADIUS[radius],
    background:
      "linear-gradient(100deg, var(--k-bg-elevated) 30%, var(--k-hover) 50%, var(--k-bg-elevated) 70%)",
    backgroundSize: "200% 100%",
    animation: "k-skeleton-shimmer 1.4s ease-in-out infinite",
  };

  return (
    <span
      ref={ref}
      aria-hidden="true"
      className={cx(className)}
      style={style ? { ...baseStyle, ...style } : baseStyle}
      {...rest}
    />
  );
}

export function SkeletonRows({
  count = 4,
  gap = "var(--k-space)",
  label,
}: {
  count?: number;
  gap?: string;
  label?: string;
}) {
  return (
    <div aria-busy="true" aria-label={label} style={{ display: "grid", gap }}>
      {Array.from({ length: Math.max(0, count) }, (_, index) => (
        <Skeleton key={index} height={index % 3 === 0 ? "44px" : "12px"} />
      ))}
    </div>
  );
}
