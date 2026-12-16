import { useId } from "react";
import { tokens } from "../../../../packages/brand/src/tokens";

export function KumiroLogoMark({ size = 28 }: { size?: number }) {
  const uid = useId().replace(/:/g, "");
  const bgId = `km-bg-${uid}`;
  const glowId = `km-glow-${uid}`;
  const wingId = `km-wing-${uid}`;
  const coreId = `km-core-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <defs>
        <linearGradient id={bgId} x1="6" y1="4" x2="58" y2="60" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={tokens.cobaltBright} />
          <stop offset="52%" stopColor={tokens.cobalt} />
          <stop offset="100%" stopColor={tokens.cobaltDeep} />
        </linearGradient>
        <radialGradient id={glowId} cx="76%" cy="18%" r="60%">
          <stop offset="0%" stopColor={tokens.cyanIce} stopOpacity="0.34" />
          <stop offset="100%" stopColor={tokens.cobalt} stopOpacity="0" />
        </radialGradient>
        <linearGradient id={wingId} x1="51" y1="15" x2="29" y2="33" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={tokens.cyanGlow} />
          <stop offset="100%" stopColor={tokens.cyanIce} />
        </linearGradient>
        <linearGradient id={coreId} x1="24" y1="27" x2="34" y2="37" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={tokens.cyanIce} />
          <stop offset="100%" stopColor={tokens.cyanPrism} />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="16" fill={`url(#${bgId})`} />
      <rect width="64" height="64" rx="16" fill={`url(#${glowId})`} />
      <rect
        x="0.75"
        y="0.75"
        width="62.5"
        height="62.5"
        rx="15.25"
        stroke={tokens.white}
        strokeOpacity="0.2"
        strokeWidth="1.5"
      />
      <rect x="13" y="15" width="8" height="34" rx="2.5" fill={tokens.white} />
      <path
        d="M41 15H49.1C50.1 15 50.6 15.4 49.9 16.1L34 32L29 27L41 15Z"
        fill={`url(#${wingId})`}
      />
      <path d="M29 37L34 32L49.9 47.9C50.6 48.6 50.1 49 49.1 49H41L29 37Z" fill={tokens.white} />
      <path
        d="M29 37L34 32L37.5 35.5L32.5 40.5L29 37Z"
        fill={tokens["indigo-200"]}
        fillOpacity="0.52"
      />
      <path d="M24 32L29 27L34 32L29 37L24 32Z" fill={`url(#${coreId})`} />
      <path d="M26.6 32L29 29.6L31.4 32L29 34.4L26.6 32Z" fill={tokens.white} />
    </svg>
  );
}

export function KumiroWordmarkVector({
  height = 22,
  className,
}: {
  height?: number;
  className?: string;
}) {
  const width = Math.round((height / 64) * 190);
  return (
    <svg
      width={width}
      height={height}
      viewBox="0 0 190 64"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        fill="currentColor"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M2 14H8.6V30.2L22.6 14H31L17.4 29.8L32.2 50H23.6L12.6 34.4L8.6 38.8V50H2V14ZM38 24H44.4V38.6C44.4 42.8 46.8 45 50.6 45C54.6 45 57.6 42.4 57.6 37.4V24H64V50H57.8V46.2C56 49 52.8 50.8 48.6 50.8C42.2 50.8 38 46.6 38 39.4V24ZM72 24H78.2V27.6C79.8 24.8 82.8 23.2 86.4 23.2C90.4 23.2 93.4 25 94.8 28.2C96.8 24.9 100.1 23.2 104 23.2C110 23.2 113.8 27.2 113.8 33.8V50H107.6V35C107.6 31.1 105.4 28.9 102 28.9C98.5 28.9 96 31.3 96 35.4V50H89.8V35C89.8 31.1 87.6 28.9 84.3 28.9C80.8 28.9 78.2 31.3 78.2 35.4V50H72V24ZM122 24H128.4V50H122V24ZM136.5 24H142.7V28.4C144.3 25 147.4 23.4 151.6 23.4C152.7 23.4 153.7 23.5 154.5 23.8V30.1C153.5 29.8 152.4 29.7 151.1 29.7C146 29.7 142.9 32.5 142.9 37.8V50H136.5V24ZM172.2 23.2C180.4 23.2 186.4 29.1 186.4 37C186.4 44.9 180.4 50.8 172.2 50.8C164 50.8 158 44.9 158 37C158 29.1 164 23.2 172.2 23.2ZM172.2 28.9C167.6 28.9 164.4 32.3 164.4 37C164.4 41.7 167.6 45.1 172.2 45.1C176.8 45.1 180 41.7 180 37C180 32.3 176.8 28.9 172.2 28.9Z"
      />
      <path d="M125.2 12.2L129 16L125.2 19.8L121.4 16L125.2 12.2Z" fill="var(--k-accent)" />
    </svg>
  );
}

export function KumiroWordmark({ size = 28 }: { size?: number }) {
  return (
    <span className="inline-flex items-center gap-2.5 text-[var(--k-text)]">
      <KumiroLogoMark size={size} />
      <KumiroWordmarkVector height={Math.round(size * 0.96)} />
      <span className="sr-only">Kumiro</span>
    </span>
  );
}
