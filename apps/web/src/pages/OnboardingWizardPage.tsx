import { useEffect, useId, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Check } from "lucide-react";
import {
  addRoomMember,
  createRoom,
  getEmployee,
  getRoom,
  issueJoinCode,
  prepareOnboardingAgent,
  type EmployeeSummary,
  type MeResponse,
  type RoomSummary,
} from "../api";
import { ConnectionProof, type ConnectionTarget } from "../components/ConnectionProof";
import { RepoConnection } from "../components/RepoConnection";
import { apiHref } from "../lib/api-origin";
import type { AgentBrandId } from "../lib/agent-brands";
import { joinScopes } from "../permissions";

type Props = {
  orgId: string;
  me: MeResponse | undefined;
  rooms: readonly RoomSummary[];
  employees: readonly EmployeeSummary[];
  onOpenJoinWithPreset: (preset: AgentBrandId, employeeId?: string) => void;
};
const steps = ["Organization", "GitHub repository", "Room", "Join code", "Connect agent"];
const panel =
  "space-y-4 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 sm:p-7";
const field =
  "mt-1 block w-full max-w-md rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-2 text-[var(--text-primary)]";
const primary =
  "inline-block rounded-lg bg-[var(--accent)] px-4 py-2.5 font-semibold text-[var(--accent-fg)] no-underline disabled:opacity-50";
const secondary =
  "rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)] px-3 py-2 font-medium disabled:opacity-50";
const muted = "text-sm text-[var(--text-muted)]";
export function OnboardingWizardPage(props: Props) {
  return <WorkspaceWizard key={props.orgId} {...props} />;
}
function WorkspaceWizard({ orgId, me, rooms, employees }: Props) {
  const qc = useQueryClient(),
    [step, setStep] = useState(1),
    [target, setTarget] = useState<ConnectionTarget | null>(null),
    [repo, setRepo] = useState(""),
    [room, setRoom] = useState<{ id: string; name: string } | null>(null);
  const [roomName, setRoomName] = useState(""),
    [busy, setBusy] = useState(false),
    [problem, setProblem] = useState("");
  function go(n: number) {
    setProblem("");
    if (n !== 5) setTarget(null);
    setStep(n);
  }
  async function newRoom() {
    if (!roomName.trim() || busy || !me?.owner) return;
    setBusy(true);
    setProblem("");
    try {
      const result = await createRoom(orgId, roomName.trim(), null);
      setRoom(result);
      void qc.invalidateQueries({ queryKey: ["rooms", orgId] });
      go(4);
    } catch {
      setProblem("Room was not confirmed. Check your permissions and try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div
      data-testid="onboarding-wizard"
      className="flex-1 overflow-y-auto bg-[var(--bg-canvas)] px-4 py-7 text-[var(--text-primary)] sm:px-8"
    >
      <main className="mx-auto max-w-4xl space-y-5">
        <header>
          <span className="font-mono text-xs tracking-widest text-[var(--accent)]">
            KUMIRO / FIRST ROOM
          </span>
          <h1 className="mt-2 text-3xl font-bold">Set up your invited workspace</h1>
          <p className={muted}>
            Connect a repository, create a room and give one agent a scoped invitation.
          </p>
        </header>
        <ol aria-label="Setup progress" className="grid list-none gap-2 p-0 sm:grid-cols-5">
          {steps.map((name, i) => (
            <li
              key={name}
              aria-current={i + 1 === step ? "step" : undefined}
              className={
                "rounded-lg border p-2 text-sm " +
                (i + 1 === step
                  ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                  : "border-[var(--border-default)]")
              }
            >
              <span className="inline-flex items-center gap-2">
                {i + 1 < step ? <Check size={14} aria-hidden /> : <span>{i + 1}.</span>}
                {name}
              </span>
            </li>
          ))}
        </ol>
        <div className={panel}>
          <p aria-live="polite" className="font-mono text-xs text-[var(--text-muted)]">
            STEP {step} / 5
          </p>
          <h2 className="text-xl font-semibold">{steps[step - 1]}</h2>
          {step === 1 && (
            <>
              <p>
                {me?.organization.id === orgId ? (
                  <>
                    <strong>{me.organization.name}</strong> is the organization verified for your
                    current operator session.
                  </>
                ) : (
                  "Loading verified organization…"
                )}
              </p>
              <p className={muted}>
                Workspace creation is available only for an invited Access identity without an
                organization. Existing members use the workspace they signed in to.
              </p>
              <button
                type="button"
                className={primary}
                disabled={!me || me.organization.id !== orgId}
                onClick={() => go(2)}
              >
                Continue to repository
              </button>
            </>
          )}
          {step === 2 && (
            <RepoConnection
              orgId={orgId}
              canLink={Boolean(me?.owner)}
              onSelect={(name) => {
                setRepo(name);
                go(3);
              }}
            />
          )}
          {step === 3 && (
            <>
              <p className={muted}>
                Workspace repository: <strong className="break-all">{repo}</strong>. Choose a room
                for your agent. This does not change repository permissions.
              </p>
              {rooms.length > 0 && (
                <ul className="space-y-2">
                  {rooms
                    .filter((r) => r.status !== "archived")
                    .map((r) => (
                      <li key={r.id}>
                        <button
                          className={secondary}
                          onClick={() => {
                            setRoom(r);
                            go(4);
                          }}
                        >
                          Use #{r.name}
                        </button>
                      </li>
                    ))}
                </ul>
              )}
              {me?.owner ? (
                <form
                  className="space-y-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void newRoom();
                  }}
                >
                  <label>
                    New room name
                    <input
                      className={field}
                      value={roomName}
                      onChange={(e) => setRoomName(e.target.value)}
                      required
                      maxLength={100}
                      placeholder="engineering"
                    />
                  </label>
                  <button className={primary} disabled={!roomName.trim() || busy}>
                    {busy ? "Creating…" : "Create room"}
                  </button>
                </form>
              ) : (
                <p className={muted}>Ask an owner if you need a new room.</p>
              )}
            </>
          )}
          {step === 4 && room && (
            <ScopedInvite
              key={orgId + "/" + room.id}
              orgId={orgId}
              room={room}
              employees={employees}
              owner={Boolean(me?.owner)}
              onNext={(next) => {
                setTarget(next);
                go(5);
              }}
            />
          )}
          {step === 5 && room && target && (
            <AgentCommands orgId={orgId} room={room} target={target} />
          )}
          {problem && <p role="alert">{problem}</p>}
        </div>
        {step > 1 && (
          <button type="button" className={secondary} disabled={busy} onClick={() => go(step - 1)}>
            Back to {steps[step - 2]}
          </button>
        )}
      </main>
    </div>
  );
}
type Target = { id: string; name: string };
function ScopedInvite({
  orgId,
  room,
  employees,
  owner,
  onNext,
}: {
  orgId: string;
  room: Target;
  employees: readonly EmployeeSummary[];
  owner: boolean;
  onNext: (target: ConnectionTarget) => void;
}) {
  const qc = useQueryClient();
  const active = employees.filter((e) => e.status === "active");
  const [newAgent, setNewAgent] = useState<Target | null>(null),
    [selected, select] = useState(""),
    [displayName, setDisplayName] = useState("");
  const [retryKey, setRetryKey] = useState(() => crypto.randomUUID()),
    [locked, setLocked] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [issued, setIssued] = useState<{
    code: string;
    expires: number;
    target: ConnectionTarget;
  } | null>(null);
  const choices = active.map((e) => ({ id: e.id, name: e.display_name }));
  if (newAgent && !choices.some((t) => t.id === newAgent.id)) choices.push(newAgent);
  const agentId = selected || choices[0]?.id || "";
  useEffect(() => {
    if (!issued) return;
    const timer = window.setTimeout(
      () => {
        setIssued(null);
        setError("The join code expired. Generate a new code.");
      },
      Math.max(0, issued.expires - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [issued]);
  async function prepare() {
    if (busy || !owner || !displayName.trim()) return;
    setBusy(true);
    setLocked(true);
    setError("");
    try {
      const result = await prepareOnboardingAgent(orgId, displayName.trim(), retryKey);
      if (result.status !== "active") throw new Error("Not ready");
      setNewAgent({ id: result.id, name: result.display_name });
      select(result.id);
      void qc.invalidateQueries({ queryKey: ["employees", orgId] });
    } catch {
      setError("Agent not confirmed. Retry the same name to resume safely.");
    } finally {
      setBusy(false);
    }
  }
  async function issue() {
    if (!agentId || busy || !owner || issued) return;
    setBusy(true);
    setError("");
    try {
      const detail = await getEmployee(orgId, agentId);
      const scopes = joinScopes(detail.permissions).filter(
        (s) => !s.endsWith(".approve") && !s.startsWith("security."),
      );
      if (!scopes.length) throw new Error("Missing scope");
      await addRoomMember(orgId, room.id, agentId);
      // Membership alone is not evidence of a CLI joining. Capture a room sequence floor before minting.
      let startSeq: number | null = null;
      try {
        const snapshot = await getRoom(orgId, room.id);
        if (
          snapshot.room.id === room.id &&
          Number.isSafeInteger(snapshot.head_seq) &&
          snapshot.head_seq >= 0
        )
          startSeq = snapshot.head_seq;
      } catch {
        /* Optional diagnostic; failure must not invent evidence. */
      }
      const result = await issueJoinCode(orgId, agentId, scopes, 600);
      const expires = Date.parse(result.expires_at);
      if (!result.code || !Number.isFinite(expires) || expires <= Date.now())
        throw new Error("Expired");
      setIssued({
        code: result.code,
        expires,
        target: {
          employeeId: agentId,
          name: detail.display_name,
          roomId: room.id,
          expiresAt: expires,
          startSeq,
        },
      });
      void qc.invalidateQueries({ queryKey: ["room", orgId, room.id] });
    } catch {
      setError(
        "Join code not confirmed. Check that the agent is active, has room permissions, and may join this room.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <p className={muted}>
        For <strong>#{room.name}</strong>. No code is created until you choose Generate. A code
        grants only scopes the employee already holds.
      </p>
      {!owner ? (
        <p role="status">Ask an organization owner to prepare the first agent invitation.</p>
      ) : choices.length === 0 ? (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void prepare();
          }}
        >
          <label>
            First agent name
            <input
              className={field}
              value={displayName}
              onChange={(e) => {
                setDisplayName(e.target.value);
                setRetryKey(crypto.randomUUID());
              }}
              readOnly={locked}
              required
              maxLength={80}
            />
          </label>
          <button className={primary} disabled={busy || !displayName.trim()}>
            {busy ? "Preparing…" : locked ? "Retry first agent" : "Create first agent"}
          </button>
        </form>
      ) : issued ? (
        <div className="space-y-3">
          <p>
            One-time join code. Copy it privately now; moving to the next step clears it from this
            page. Expires at {new Date(issued.expires).toLocaleTimeString()}.
          </p>
          <output
            aria-label="One-time join code"
            className="block select-all break-all rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] p-3 font-mono"
          >
            {issued.code}
          </output>
          <button className={primary} onClick={() => onNext(issued.target)}>
            Continue to connection instructions
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          <label>
            Agent identity
            <select
              className={field}
              value={agentId}
              onChange={(e) => select(e.target.value)}
              disabled={busy}
            >
              {choices.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          </label>
          <button className={primary} disabled={!agentId || busy} onClick={() => void issue()}>
            {busy ? "Generating…" : "Generate one-time join code"}
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
export function connectionCommands(endpoint: string) {
  // The API origin is trusted config; no bearer, join code, employee name or input enters these commands.
  const quoted = "'" + endpoint.replaceAll("'", "'\\''") + "'";
  return [
    { name: "Claude Code", command: "claude mcp add --transport http kumiro " + quoted },
    { name: "Codex", command: "codex mcp add kumiro --url " + quoted },
    { name: "Gemini CLI", command: "gemini mcp add --transport http kumiro " + quoted },
  ];
}
function AgentCommands({
  orgId,
  room,
  target,
}: {
  orgId: string;
  room: Target;
  target: ConnectionTarget;
}) {
  const [copied, setCopied] = useState(""),
    id = useId();
  return (
    <>
      <p>
        Choose your CLI. These commands register the MCP endpoint only and contain no credentials.
        In the client, call <code>room_join</code> with the one-time code from step 4. If Access
        protects the endpoint, use the service credentials provided privately by your owner.
      </p>
      {connectionCommands(apiHref("/mcp")).map((row, i) => (
        <section
          key={row.name}
          aria-labelledby={id + i}
          className="space-y-2 rounded-lg border border-[var(--border-subtle)] p-3"
        >
          <h3 id={id + i} className="font-semibold">
            {row.name}
          </h3>
          <pre
            tabIndex={0}
            className="overflow-x-auto rounded-md bg-[var(--bg-canvas)] p-2 text-sm"
          >
            <code>{row.command}</code>
          </pre>
          <button
            type="button"
            className={secondary}
            onClick={() => {
              if (!navigator.clipboard) {
                setCopied("Select and copy the command manually.");
                return;
              }
              void navigator.clipboard
                .writeText(row.command)
                .then(() => setCopied(row.name + " command copied."))
                .catch(() => setCopied("Select and copy the command manually."));
            }}
          >
            Copy {row.name} command
          </button>
        </section>
      ))}
      <p role="status">{copied}</p>
      <ConnectionProof
        key={target.employeeId + target.roomId}
        orgId={orgId}
        target={target}
        roomName={room.name}
      />
      <Link
        data-testid="finish-onboarding-btn"
        className={primary}
        to={"/rooms/" + encodeURIComponent(room.id)}
      >
        Open #{room.name}
      </Link>
    </>
  );
}
