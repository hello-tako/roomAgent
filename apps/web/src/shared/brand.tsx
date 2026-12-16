import { tokens } from "../../../../packages/brand/src/tokens";

export function KumiroLogoMark({ size = 28 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <rect width="64" height="64" rx="16" fill={tokens.indigo} />
      <path
        d="M19 46V18m25 0L27 32l17 14"
        fill="none"
        stroke={tokens.cream}
        strokeWidth="6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="49" cy="15" r="5" fill={tokens.coral} />
    </svg>
  );
}

export function KumiroWordmark({ size = 28 }: { size?: number }) {
  return (
    <span className="inline-flex items-center gap-2.5">
      <KumiroLogoMark size={size} />
      <span className="font-[family-name:var(--k-font-display)] text-[17px] font-bold tracking-[-0.04em] text-[var(--k-text)]">
        Kumiro
      </span>
    </span>
  );
}
