import { BRAND_MARKS, type BrandMarkId } from "./brand-marks";

/**
 * Renders an official third-party mark exactly as published (no recolor):
 * colored marks keep their brand color, monochrome marks use currentColor.
 */
export function BrandGlyph({
  id,
  size = 16,
  className = "",
}: {
  id: BrandMarkId;
  size?: number;
  className?: string;
}) {
  const mark = BRAND_MARKS[id];
  return (
    <svg
      width={size}
      height={size}
      viewBox={mark.viewBox}
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      <path d={mark.d} fill={mark.color ?? "currentColor"} />
    </svg>
  );
}
