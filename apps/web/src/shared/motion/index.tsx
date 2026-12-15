import { LazyMotion, domAnimation, m, MotionConfig } from "motion/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { motionVariants, useReducedMotion } from "./tokens";
import "./motion.css";

export function MotionProvider({ children }: { children: ReactNode }) {
  return (
    <MotionConfig reducedMotion="user">
      <LazyMotion features={domAnimation}>{children}</LazyMotion>
    </MotionConfig>
  );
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
  return (
    <m.div
      className={className}
      initial="hidden"
      animate="visible"
      variants={motionVariants(reduced)[panel ? "slidePanel" : "fadeUp"]}
    >
      {children}
    </m.div>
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
