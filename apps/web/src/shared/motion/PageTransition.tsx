import { m } from "motion/react";
import { useEffect, useRef, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { duration, easing, useReducedMotion } from "./tokens";

export function PageTransition({
  children,
  focus = true,
}: {
  children: ReactNode;
  focus?: boolean;
}) {
  const location = useLocation();
  const ref = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  useEffect(() => {
    if (!focus) return;
    const target = location.hash
      ? document.getElementById(decodeURIComponent(location.hash.slice(1)))
      : ref.current?.querySelector<HTMLElement>("h1");
    if (!target) return;
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    if (location.hash) target.scrollIntoView({ block: "start", behavior: "instant" });
  }, [location.pathname, location.hash, focus]);
  return (
    <m.div
      ref={ref}
      className="v8-page"
      key={location.pathname}
      initial={{ opacity: 0.8, y: reduced ? 0 : 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: reduced ? duration.fast : duration.page, ease: easing.enter }}
    >
      {children}
    </m.div>
  );
}
