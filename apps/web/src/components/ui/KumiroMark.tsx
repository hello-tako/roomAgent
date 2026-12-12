import { KUMIRO_MARK as K } from "./brand-marks";

/** Kumiro "breakout K" mark (B3), shared by every console surface. */
export function BrandMark({ size = 26, title = "Kumiro" }: { size?: number; title?: string }) {
  return (
    <svg width={size} height={size} viewBox={K.viewBox} role="img" aria-label={title}>
      <rect width="1360" height="1360" rx="300" fill={K.bg} />
      <g transform={K.transform} fill={K.fg}>
        <path d={K.d} />
      </g>
      <circle cx={K.dotCx} cy={K.dotCy} r={K.dotR} fill={K.dot} />
    </svg>
  );
}
