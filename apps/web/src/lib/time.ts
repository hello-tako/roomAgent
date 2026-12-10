export function formatRelativeTime(
  isoOrMs: string | number | undefined,
  nowMs = Date.now(),
): string {
  if (isoOrMs === undefined || isoOrMs === null || isoOrMs === "") {
    return "";
  }
  const ts = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (Number.isNaN(ts)) {
    return "";
  }
  const diffSec = Math.floor((nowMs - ts) / 1000);
  if (diffSec < 10) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} min ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(ts).toLocaleDateString();
}

export function formatAbsoluteTime(isoOrMs: string | number | undefined): string {
  if (isoOrMs === undefined || isoOrMs === null || isoOrMs === "") {
    return "";
  }
  const ts = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (Number.isNaN(ts)) {
    return "";
  }
  return new Date(ts).toLocaleString();
}
