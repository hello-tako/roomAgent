import { useId } from "react";

export function KumiroLogoMark({ size = 28 }: { size?: number }) {
  const id = useId();
  const bgId = `kumiro-bg-${id}`;
  const accentId = `kumiro-acc-${id}`;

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
        <linearGradient id={bgId} x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#141928" />
          <stop offset="100%" stopColor="#090b11" />
        </linearGradient>
        <linearGradient
          id={accentId}
          x1="12"
          y1="10"
          x2="52"
          y2="54"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#2de2c4" />
          <stop offset="100%" stopColor="#8b7bff" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="16" fill={`url(#${bgId})`} />
      <rect
        x="1.5"
        y="1.5"
        width="61"
        height="61"
        rx="14.5"
        stroke="rgba(255,255,255,0.14)"
        strokeWidth="1.5"
      />
      {/* Geometric interlocking K + live node dot */}
      <rect x="15" y="14" width="9" height="36" rx="4.5" fill={`url(#${accentId})`} />
      <path
        d="M45 14L27 32L46 50"
        stroke={`url(#${accentId})`}
        strokeWidth="8.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="46.5" cy="17.5" r="4" fill="#2de2c4" />
    </svg>
  );
}

export function KumiroWordmark({ size = 28 }: { size?: number }) {
  return (
    <span className="inline-flex items-center gap-2.5">
      <KumiroLogoMark size={size} />
      <span className="text-[16px] font-semibold tracking-[-0.03em] text-[var(--k-text)]">
        Kumiro
      </span>
    </span>
  );
}
