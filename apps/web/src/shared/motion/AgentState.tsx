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

const ANIMATED_STATES = new Set<AgentMotionState>([
  "listening",
  "thinking",
  "typing",
  "working",
  "loading",
  "onboarding-connect",
]);

function StateArt({
  state,
  reducedMotionOverride,
}: {
  state: AgentMotionState;
  reducedMotionOverride?: boolean;
}) {
  const reduced = useReducedMotion();
  const effectiveReduced = Boolean(reducedMotionOverride) || reduced;
  const Icon = icons[state];
  const animateRing = !effectiveReduced && ANIMATED_STATES.has(state);

  return (
    <span
      aria-hidden="true"
      data-reduced-motion={effectiveReduced ? "true" : "false"}
      data-agent-state={state}
      className="v8-state-art"
    >
      {animateRing && (
        <svg viewBox="0 0 24 24" fill="none" className="v8-state-ring" aria-hidden="true">
          <circle
            cx="12"
            cy="12"
            r="10"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeDasharray="16 48"
            strokeLinecap="round"
          />
        </svg>
      )}
      <span className="v8-static-state">
        <Icon size={20} />
      </span>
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
