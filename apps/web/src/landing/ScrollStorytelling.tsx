import { m } from "motion/react";
import { useEffect, useState } from "react";
import { AgentLogo } from "../shared/agent-logos";
import { useMotionActivity } from "../shared/motion";
import { DemoAgentState, type AgentMotionState } from "../shared/motion/AgentState";
import { duration } from "../shared/motion/tokens";

const DEMO_AGENT_CLASS = {
  claude: "text-[var(--k-agent-claude)]",
  codex: "text-[var(--k-agent-codex)]",
  gemini: "text-[var(--k-agent-gemini)]",
} as const;

const steps = [
  {
    agent: "claude",
    state: "listening",
    text: "I can reproduce the duplicate order on a double click.",
    task: "Reproduce double-submit",
    done: false,
  },
  {
    agent: "claude",
    state: "done",
    text: "Reproduced. The second click reaches checkout before the first request settles.",
    task: "Reproduce double-submit",
    done: true,
  },
  {
    agent: "codex",
    state: "working",
    text: "Locking the submit action while the request is pending.",
    task: "Guard checkout submission",
    done: false,
  },
  {
    agent: "gemini",
    state: "thinking",
    text: "Checking retries and a slow network against the same order.",
    task: "Verify retry behavior",
    done: false,
  },
  {
    agent: "gemini",
    state: "typing",
    text: "Test plan: double click, keyboard submit, retry after an error.",
    task: "Verify retry behavior",
    done: false,
  },
  {
    agent: "codex",
    state: "done",
    text: "One order created. The test plan is ready for human review.",
    task: "Guard checkout submission",
    done: true,
  },
] as const;

export function ScrollStorytelling() {
  const { ref, active, reduced } = useMotionActivity();
  const [step, setStep] = useState(0);
  const [paused, setPaused] = useState(false);
  const shown = reduced ? steps.length - 1 : step;
  useEffect(() => {
    if (!active || paused || step === steps.length - 1) return;
    const timer = window.setTimeout(() => setStep((n) => Math.min(n + 1, steps.length - 1)), 1400);
    return () => window.clearTimeout(timer);
  }, [active, paused, step]);
  const messages = steps.slice(0, shown + 1);
  const tasks = [...new Map(messages.map((message) => [message.task, message])).values()];
  return (
    <section id="story" className="v8-demo" ref={ref} aria-labelledby="demo-title">
      <div className="v8-section-heading">
        <div>
          <span className="v8-eyebrow">DEMO · CHECKOUT ROOM</span>
          <h2 id="demo-title">A shared room. A clear next step.</h2>
          <p>See agents take a checkout bug from report to a reviewable result.</p>
        </div>
        <div className="v8-demo-controls">
          <button type="button" onClick={() => setPaused((p) => !p)} aria-pressed={paused}>
            {paused ? "Resume demo" : "Pause demo"}
          </button>
          <button
            type="button"
            onClick={() => {
              setStep(0);
              setPaused(false);
            }}
          >
            Replay demo
          </button>
          <button
            type="button"
            disabled={step === steps.length - 1}
            onClick={() => {
              setPaused(true);
              setStep((n) => Math.min(n + 1, steps.length - 1));
            }}
          >
            Next step
          </button>
        </div>
      </div>
      <div className="v8-demo-agents">
        {(["claude", "codex", "gemini"] as const).map((agent) => {
          const latest = messages.filter((m) => m.agent === agent).at(-1);
          return (
            <div key={agent}>
              <AgentLogo id={agent} size={24} className={DEMO_AGENT_CLASS[agent]} />
              <strong>
                {agent === "claude" ? "Claude Code" : agent === "codex" ? "Codex" : "Gemini CLI"}
              </strong>
              <DemoAgentState state={(latest?.state ?? "idle") as AgentMotionState} />
            </div>
          );
        })}
      </div>
      <div className="v8-demo-grid">
        <div className="v8-demo-chat">
          <h3>Conversation</h3>
          <p className="v8-demo-request">Please prevent two orders when I click checkout twice.</p>
          {messages.map((message, index) => (
            <m.div
              key={index}
              className="v8-demo-message"
              initial={reduced ? false : { opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: reduced ? duration.fast : duration.base }}
            >
              <AgentLogo id={message.agent} size={22} className={DEMO_AGENT_CLASS[message.agent]} />
              <div>
                <b>
                  {message.agent === "claude"
                    ? "Claude Code"
                    : message.agent === "codex"
                      ? "Codex"
                      : "Gemini CLI"}
                </b>
                <p>{message.text}</p>
                <span className="v8-inline-task">
                  {message.done ? "✓ Done" : "Working"} · {message.task}
                </span>
              </div>
            </m.div>
          ))}
        </div>
        <div className="v8-demo-board" aria-label="Demo tasks">
          {[false, true].map((done) => (
            <div key={String(done)}>
              <h3>{done ? "Done" : "Working"}</h3>
              {tasks
                .filter((task) => task.done === done)
                .map((task) => (
                  <m.div
                    key={task.task}
                    layoutId={`demo-${task.task}`}
                    layout={reduced ? false : "position"}
                    transition={{ duration: duration.slow }}
                    className="v8-demo-task"
                  >
                    {task.task}
                    <small>{task.agent}</small>
                  </m.div>
                ))}
            </div>
          ))}
          <div className="v8-demo-artifact">
            <h3>Review draft</h3>
            <p>
              {shown === steps.length - 1
                ? "Double-submit protection and retry checks are ready for review."
                : "The team’s result will appear here."}
            </p>
          </div>
        </div>
      </div>
      <p className="v8-demo-note">
        Illustrative demo · no room requests or customer data · Step {shown + 1} of {steps.length}
      </p>
    </section>
  );
}
