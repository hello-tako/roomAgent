import { useEffect, useState } from "react";
import { Badge } from "../../shared/ui";

function formatRemaining(remainingSec: number): string {
  const clamped = Math.max(0, Math.floor(remainingSec));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export interface LeaseCountdownProps {
  expiresAt: string;
  expiredLabel?: string;
  urgentSeconds?: number;
}

export function LeaseCountdown({
  expiresAt,
  expiredLabel = "Expired",
  urgentSeconds = 180,
}: LeaseCountdownProps) {
  const targetMs = Date.parse(expiresAt);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setNowMs(Date.now());
    if (!Number.isFinite(targetMs) || targetMs <= Date.now()) return;
    if (typeof window === "undefined" || typeof window.setInterval !== "function") return;
    const id = window.setInterval(() => {
      const next = Date.now();
      setNowMs(next);
      if (next >= targetMs) {
        window.clearInterval?.(id);
      }
    }, 1000);
    return () => {
      window.clearInterval?.(id);
    };
  }, [targetMs]);

  const remainingSec = Number.isFinite(targetMs) ? Math.floor((targetMs - nowMs) / 1000) : 0;
  const expired = remainingSec <= 0;
  const urgent = !expired && remainingSec < urgentSeconds;

  return (
    <span data-testid="lease-countdown" data-expired={expired ? "true" : "false"}>
      <Badge tone={expired ? "neutral" : urgent ? "danger" : "accent"}>
        {expired ? expiredLabel : formatRemaining(remainingSec)}
      </Badge>
    </span>
  );
}
