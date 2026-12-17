import { BrandMark } from "@ai-company/ui/BrandMark";

export function KumiroLogoMark({ size = 28 }: { size?: number }) {
  return <BrandMark size={size} decorative className="shrink-0" />;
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
