import { useSyncExternalStore } from "react";
import type { Variants } from "motion/react";

export const duration = { fast: 0.12, base: 0.2, slow: 0.32, page: 0.45 } as const;
export const easing = {
  enter: [0.22, 1, 0.36, 1],
  exit: [0.4, 0, 1, 1],
  move: [0.4, 0, 0.2, 1],
} as const;
export const spring = { type: "spring", stiffness: 420, damping: 40, mass: 1 } as const;
const query = "(prefers-reduced-motion: reduce)";
function subscribe(listener: () => void) {
  const media = window.matchMedia?.(query);
  media?.addEventListener("change", listener);
  return () => media?.removeEventListener("change", listener);
}
export function useReducedMotion() {
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia?.(query).matches ?? true,
    () => true,
  );
}
export function motionVariants(reduced: boolean) {
  const transition = { duration: reduced ? duration.fast : duration.base, ease: easing.enter };
  return {
    fadeUp: {
      hidden: { opacity: 0, y: reduced ? 0 : 8 },
      visible: { opacity: 1, y: 0, transition },
    },
    scaleIn: {
      hidden: { opacity: 0, scale: reduced ? 1 : 0.98 },
      visible: { opacity: 1, scale: 1, transition },
    },
    slidePanel: {
      hidden: { opacity: 0, x: reduced ? 0 : 24 },
      visible: {
        opacity: 1,
        x: 0,
        transition: { ...transition, duration: reduced ? duration.fast : duration.slow },
      },
    },
    stagger: { hidden: {}, visible: { transition: { staggerChildren: reduced ? 0 : 0.032 } } },
  } satisfies Record<string, Variants>;
}
