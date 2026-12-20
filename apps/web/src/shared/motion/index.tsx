import { useEffect, useRef, useState, type ReactNode } from "react";
import { useReducedMotion } from "./tokens";
import "./motion.css";

/**
 * Zero-JS-overhead root motion provider.
 * Heavy `motion/react` features are lazy-loaded via `MotionLazyBoundary` (`domAnimation`)
 * only by rich motion modules (ScrollStorytelling, TaskBoard).
 */
export function MotionProvider({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

export function Reveal({
  children,
  className,
  panel = false,
}: {
  children: ReactNode;
  className?: string;
  panel?: boolean;
}) {
  const reduced = useReducedMotion();
  const baseClass = panel ? "v8-reveal v8-reveal-panel" : "v8-reveal";
  return (
    <div
      data-reduced-motion={reduced ? "true" : "false"}
      className={className ? `${baseClass} ${className}` : baseClass}
    >
      {children}
    </div>
  );
}

export function useMotionActivity() {
  const ref = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const [visible, setVisible] = useState(false);
  const [foreground, setForeground] = useState(
    () => typeof document !== "undefined" && !document.hidden,
  );
  useEffect(() => {
    const target = ref.current;
    if (!target || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => setVisible(entry?.isIntersecting ?? false),
      {
        threshold: 0.05,
      },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const update = () => setForeground(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return { ref, active: visible && foreground && !reduced, reduced };
}
