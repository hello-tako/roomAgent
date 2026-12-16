import { LazyMotion, MotionConfig } from "motion/react";
import type { ReactNode } from "react";

const loadDomAnimation = () => import("./dom-features").then((mod) => mod.domAnimation);

/**
 * Lazy-loaded motion feature boundary for rich interactive modules (ScrollStorytelling, TaskBoard).
 * Keeps `motion/react` and `domAnimation` completely off the initial landing/console critical path.
 */
export function MotionLazyBoundary({ children }: { children: ReactNode }) {
  return (
    <MotionConfig reducedMotion="user">
      <LazyMotion features={loadDomAnimation}>{children}</LazyMotion>
    </MotionConfig>
  );
}
