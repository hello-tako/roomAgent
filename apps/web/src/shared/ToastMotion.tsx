import { useEffect, useState, type ReactNode } from "react";
import { Reveal } from "./motion";
export function ToastMotion({ children, expire }: { children: ReactNode; expire: () => void }) {
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (paused) return;
    const timer = window.setTimeout(expire, 3200);
    return () => clearTimeout(timer);
  }, [paused, expire]);
  return (
    <div
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setPaused(false);
      }}
    >
      <Reveal>{children}</Reveal>
    </div>
  );
}
