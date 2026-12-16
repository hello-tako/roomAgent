import { lazy, Suspense, useState } from "react";
import { useMotionActivity } from "../shared/motion";
import { HeroPoster } from "./HeroPoster";

const Hero3D = lazy(() => import("./Hero3D"));

export function HeroScene() {
  const { ref, active, reduced } = useMotionActivity();
  const [paused, setPaused] = useState(false);

  return (
    <div className="v8-hero-scene" ref={ref}>
      <HeroPoster />
      {active && !paused && !reduced && (
        <div className="v8-hero-canvas">
          <Suspense fallback={null}>
            <Hero3D />
          </Suspense>
        </div>
      )}
      {!reduced && (
        <button
          className="v8-hero-pause"
          type="button"
          aria-pressed={paused}
          onClick={() => setPaused((p) => !p)}
        >
          {paused ? "Resume hero" : "Pause hero"}
        </button>
      )}
    </div>
  );
}
