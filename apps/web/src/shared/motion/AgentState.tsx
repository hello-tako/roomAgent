import {
  Activity,
  AudioLines,
  CircleAlert,
  CircleCheck,
  CircleDot,
  Ellipsis,
  Inbox,
  Layers,
  Orbit,
  Workflow,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { AnimationItem } from "lottie-web";
import { useMotionActivity } from "./index";
import { useReducedMotion } from "./tokens";

const icons = {
  idle: CircleDot,
  listening: AudioLines,
  thinking: Orbit,
  typing: Ellipsis,
  working: Activity,
  done: CircleCheck,
  error: CircleAlert,
  loading: Layers,
  "empty-room": Inbox,
  "onboarding-connect": Workflow,
};
export type AgentMotionState = keyof typeof icons;
export type ConsoleMotionState = "online" | "idle" | "working" | "done" | "error" | "offline";
const assets = import.meta.glob("./assets/*.json", { import: "default" });
let runtime: Promise<typeof import("lottie-web")> | undefined;

function StateArt({
  state,
  reducedMotionOverride,
}: {
  state: AgentMotionState;
  reducedMotionOverride?: boolean;
}) {
  const { ref, active, reduced } = useMotionActivity();
  const effectiveReduced = Boolean(reducedMotionOverride) || reduced;
  const instance = useRef<AnimationItem | null>(null);
  const [ready, setReady] = useState(false);
  const played = useRef(new Set<string>());
  const Icon = icons[state];
  useEffect(() => {
    if (!active || effectiveReduced || !ref.current) {
      instance.current?.pause();
      return;
    }
    let cancelled = false;
    const loader = assets[`./assets/${state}.json`];
    if (!loader) return;
    void Promise.all([(runtime ??= import("lottie-web/build/player/lottie_light")), loader()])
      .then(([module, data]) => {
        if (cancelled || !ref.current) return;
        const animation = module.default.loadAnimation({
          container: ref.current,
          renderer: "svg",
          loop: false,
          autoplay: !played.current.has(state),
          animationData: structuredClone(data),
        });
        animation.addEventListener("DOMLoaded", () => {
          if (played.current.has(state)) animation.goToAndStop(animation.totalFrames - 1, true);
          played.current.add(state);
          if (!cancelled) setReady(true);
        });
        instance.current = animation;
      })
      .catch(() => {
        /* The static icon remains available if either lazy import fails. */
      });
    return () => {
      cancelled = true;
      instance.current?.destroy();
      instance.current = null;
      setReady(false);
    };
  }, [active, effectiveReduced, state, ref]);
  return (
    <span
      aria-hidden="true"
      data-reduced-motion={effectiveReduced ? "true" : "false"}
      className="v8-state-art"
      style={{ position: "relative" }}
    >
      <span className="v8-static-state" style={{ visibility: ready ? "hidden" : "visible" }}>
        <Icon size={20} />
      </span>
      <span
        ref={ref}
        style={{
          position: "absolute",
          inset: 0,
          background: "transparent",
        }}
      />
    </span>
  );
}
export function AgentState({
  state,
  label,
  reducedMotion,
}: {
  state: ConsoleMotionState;
  label: string;
  reducedMotion?: boolean;
}) {
  const systemReduced = useReducedMotion();
  const effectiveReduced = Boolean(reducedMotion) || systemReduced;
  return (
    <span className="v8-state" data-reduced-motion={effectiveReduced ? "true" : "false"}>
      {state === "offline" ? (
        <span aria-hidden="true" className="v8-static-state" style={{ flex: "none" }}>
          <CircleDot size={20} />
        </span>
      ) : (
        <StateArt
          state={state === "online" ? "idle" : state}
          reducedMotionOverride={reducedMotion}
        />
      )}
      <span>{label}</span>
    </span>
  );
}
export function DemoAgentState({ state }: { state: AgentMotionState }) {
  return (
    <span className="v8-state">
      <StateArt state={state} />
      <span>{state}</span>
    </span>
  );
}
export function StateIllustration({
  kind,
}: {
  kind: "loading" | "empty-room" | "onboarding-connect";
}) {
  return <StateArt state={kind} />;
}
