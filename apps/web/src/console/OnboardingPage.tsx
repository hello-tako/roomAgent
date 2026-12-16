import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  GitBranch,
  Hash,
  Loader2,
  Sparkles,
  Terminal,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  addRoomMember,
  createOAuthWorkspace,
  createRoom,
  ApiError,
  errorText,
  getSession,
  issueAgentJoinCode,
  linkRepo,
  listEmployees,
  makeIdempotencyKey,
  prepareOnboardingAgent,
  rememberedOAuthProvider,
  safePlan,
  updateWorkspaceProfile,
} from "../api/kumiro";
import {
  AGENT_BRAND_LIST,
  AGENT_BRANDS,
  AgentLogo,
  type AgentBrandId,
} from "../shared/agent-logos";
import { KumiroWordmark } from "../shared/brand";
import { CONSOLE_URL } from "../shared/constants";
import { LanguageSwitcher, useI18n } from "../shared/i18n";
import { agentPalette, themes, tokens } from "../../../../packages/brand/src/tokens";
import { Badge, useToast } from "../shared/ui";

const CONFETTI_COLORS = [
  tokens.indigo,
  tokens.coral,
  themes.light.success,
  themes.light.warning,
  agentPalette.gemini.accent,
  agentPalette.claude.accent,
];

function ConfettiBurst() {
  return (
    <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-[100] overflow-hidden">
      {Array.from({ length: 28 }).map((_, i) => (
        <span
          key={i}
          className="k-confetti-piece"
          style={{
            left: `${(i * 3.7) % 100}%`,
            backgroundColor: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
            animationDelay: `${(i % 7) * 0.08}s`,
          }}
        />
      ))}
    </div>
  );
}

/** Onboarding progress for this tab, so a reload resumes instead of creating duplicates. */
interface OnboardingProgress {
  orgId: string;
  step: 1 | 2 | 3 | 4;
  workspaceName?: string;
  roomId?: string | null;
  roomName?: string;
  employeeId?: string | null;
}
const PROGRESS_KEY = "kumiro.onboarding.v1";
function readProgress(orgId: string): OnboardingProgress | null {
  try {
    const raw = window.sessionStorage.getItem(PROGRESS_KEY);
    const parsed = raw ? (JSON.parse(raw) as OnboardingProgress) : null;
    return parsed && parsed.orgId === orgId ? parsed : null;
  } catch {
    return null;
  }
}
function writeProgress(progress: OnboardingProgress): void {
  try {
    window.sessionStorage.setItem(PROGRESS_KEY, JSON.stringify(progress));
  } catch {
    // Memory-only when storage is unavailable.
  }
}

const REPO_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/;
const INSTALLATION_ID = /^[1-9]\d{0,18}$/;

export function OnboardingPage() {
  const { t } = useI18n();
  const { pushToast } = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const plan = safePlan(params.get("plan")) ?? "";

  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [workspaceName, setWorkspaceName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [orgId, setOrgId] = useState<string | null>(null);

  const [roomName, setRoomName] = useState("backend-core");
  const [roomId, setRoomId] = useState<string | null>(null);

  const [selectedAgent, setSelectedAgent] = useState<AgentBrandId>("claude");
  const [joinCode, setJoinCode] = useState<string>("");
  const agentRef = useRef<{ roomId: string; employeeId: string } | null>(null);
  const [agentConnected, setAgentConnected] = useState(false);
  const [showConfetti, setShowConfetti] = useState(false);
  const [copied, setCopied] = useState(false);

  const [selectedRepo, setSelectedRepo] = useState("");
  const [installationId, setInstallationId] = useState("");
  const [githubConnected, setGithubConnected] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    document.title = "Workspace Onboarding · Kumiro";
    // Ensure a session exists if user jumped straight to onboarding
    void getSession().then((s) => {
      if (s) {
        setOrgId(s.activeWorkspaceId);
        setWorkspaceName((cur) => cur || s.workspaces[0]?.name || "");
        const saved = readProgress(s.activeWorkspaceId);
        if (saved?.roomId) {
          setRoomId(saved.roomId);
          if (saved.roomName) setRoomName(saved.roomName);
          if (saved.employeeId)
            agentRef.current = { roomId: saved.roomId, employeeId: saved.employeeId };
        }
        setStep((cur) => (cur === 1 ? (saved && saved.step > 1 ? saved.step : 2) : cur));
      } else if (!rememberedOAuthProvider()) {
        const qs = plan ? `?plan=${encodeURIComponent(plan)}` : "";
        void navigate(`${CONSOLE_URL}/signup${qs}`, { replace: true });
      }
    });
  }, [navigate, plan]);

  useEffect(() => {
    if (!orgId) return;
    writeProgress({
      orgId,
      step,
      workspaceName,
      roomId,
      roomName,
      employeeId: agentRef.current?.roomId === roomId ? agentRef.current.employeeId : null,
    });
  }, [orgId, step, workspaceName, roomId, roomName, joinCode]);

  // Auto-slugify workspace name
  const handleWorkspaceNameChange = (val: string) => {
    setWorkspaceName(val);
  };

  // Step 3: prepare one agent seat for this room, issue a real one-time join code, then
  // watch for the agent to come online over MCP.
  useEffect(() => {
    if (step !== 3 || !orgId || !roomId || agentConnected) return;
    let cancelled = false;
    let poll = 0;
    const run = async () => {
      try {
        let seat = agentRef.current?.roomId === roomId ? agentRef.current : null;
        if (!seat) {
          const retryKey = makeIdempotencyKey("onb").replace(/[^a-zA-Z0-9_-]/g, "");
          const emp = await prepareOnboardingAgent(orgId, "Primary agent", retryKey);
          await addRoomMember(orgId, roomId, emp.id);
          seat = { roomId, employeeId: emp.id };
          agentRef.current = seat;
          writeProgress({ orgId, step: 3, roomId, roomName, employeeId: emp.id });
        }
        const jc = await issueAgentJoinCode(orgId, seat.employeeId);
        if (cancelled) return;
        setJoinCode(jc.code);
        const employeeId = seat.employeeId;
        poll = window.setInterval(() => {
          void listEmployees(orgId)
            .then((res) => {
              if (cancelled) return;
              if (res.items.some((e) => e.id === employeeId && e.online)) {
                window.clearInterval(poll);
                setAgentConnected(true);
                setShowConfetti(true);
                pushToast({ tone: "success", title: t.onboarding.agentConnected });
                window.setTimeout(() => setShowConfetti(false), 1800);
              }
            })
            .catch(() => undefined);
        }, 3000);
      } catch (err) {
        if (!cancelled)
          setError(
            errorText(
              err,
              "Could not prepare the agent join code. You can skip and add one later.",
            ),
          );
      }
    };
    void run();
    return () => {
      cancelled = true;
      window.clearInterval(poll);
    };
  }, [step, orgId, roomId, agentConnected, pushToast, t.onboarding.agentConnected]);

  const handleStep1Next = async () => {
    const name = workspaceName.trim();
    if (name.length < 2) {
      setError("Enter a workspace name.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (orgId) {
        // The workspace already exists in this tab (Back from step 2, or a reload): never
        // spend the single-use sign-in again; only a changed name is saved.
        const s = await getSession();
        const current = s?.workspaces.find((w) => w.id === orgId)?.name;
        if (current !== name) await updateWorkspaceProfile(orgId, name, "");
        setStep(2);
        return;
      }
      const res = await createOAuthWorkspace(null, name);
      setOrgId(res.workspace_id);
      setStep(2);
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 401 && !orgId
          ? `Your sign-in expired. Sign in again to create the workspace. (${err.code})`
          : errorText(err, "Could not create the workspace."),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleStep2Next = async () => {
    if (!orgId) return;
    setBusy(true);
    try {
      setError(null);
      const name = roomName.trim() || "backend-core";
      const saved = readProgress(orgId);
      // Back then Continue with the same name reuses the room created a moment ago.
      if (roomId && saved?.roomId === roomId && saved.roomName === name) {
        setStep(3);
        return;
      }
      const created = await createRoom(orgId, name);
      agentRef.current = null;
      setRoomId(created.id);
      writeProgress({ orgId, step: 3, roomId: created.id, roomName: name, employeeId: null });
      setAgentConnected(false);
      setStep(3);
    } catch (err) {
      setError(errorText(err, "Could not create the room."));
    } finally {
      setBusy(false);
    }
  };

  const handleConnectGithub = async () => {
    if (!orgId) return;
    setBusy(true);
    try {
      setError(null);
      await linkRepo(orgId, installationId.trim(), selectedRepo.trim());
      setGithubConnected(true);
      pushToast({
        tone: "success",
        title: t.onboarding.githubConnected,
        description: selectedRepo,
      });
    } catch (err) {
      setError(
        (err instanceof ApiError ? `[${err.code}] ` : "") +
          "Repository not confirmed. Check the installation ID and that the Kumiro GitHub App can access this repository.",
      );
    } finally {
      setBusy(false);
    }
  };

  const handleFinish = () => {
    try {
      window.sessionStorage.removeItem(PROGRESS_KEY);
    } catch {
      // ignore
    }
    if (plan) {
      void navigate(`${CONSOLE_URL}/checkout?plan=${encodeURIComponent(plan)}`, { replace: true });
    } else if (roomId) {
      void navigate(`${CONSOLE_URL}/rooms/${roomId}`, { replace: true });
    } else {
      void navigate(CONSOLE_URL, { replace: true });
    }
  };

  const snippet = joinCode
    ? AGENT_BRANDS[selectedAgent].mcpSnippet(joinCode, roomName)
    : "Issuing a one-time join code…";

  const copyCommand = () => {
    void navigator.clipboard?.writeText(snippet);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="k-mesh-bg flex min-h-screen flex-col justify-between px-4 py-6 sm:px-6">
      {showConfetti && <ConfettiBurst />}

      <div className="mx-auto flex w-full max-w-[960px] items-center justify-between">
        <KumiroWordmark size={26} />
        <div className="flex items-center gap-3">
          <Badge tone="accent">
            {t.onboarding.stepOf} {step} / 4
          </Badge>
          <LanguageSwitcher compact />
        </div>
      </div>

      <div className="mx-auto my-8 w-full max-w-[660px]">
        {/* Progress bar */}
        <div className="mb-6 grid grid-cols-4 gap-2">
          {[1, 2, 3, 4].map((n) => (
            <div
              key={n}
              className={`h-1.5 rounded-full transition-colors ${
                n <= step ? "bg-[var(--k-accent)]" : "bg-[var(--k-border)]"
              }`}
            />
          ))}
        </div>

        {error && (
          <div
            role="alert"
            className="mb-4 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-danger)]"
          >
            {error}
          </div>
        )}

        <div className="rounded-[24px] border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-6 shadow-[var(--k-shadow-modal)] sm:p-8">
          {/* Step 1: Workspace */}
          {step === 1 && (
            <div>
              <h1 className="text-[24px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                {t.onboarding.step1Title}
              </h1>
              <p className="mt-1.5 text-[14px] text-[var(--k-text-muted)]">
                {t.onboarding.step1Sub}
              </p>

              <div className="mt-6 space-y-4">
                <div>
                  <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                    {t.onboarding.workspaceName}
                  </label>
                  <input
                    type="text"
                    value={workspaceName}
                    placeholder="Acme Engineering"
                    maxLength={80}
                    onChange={(e) => handleWorkspaceNameChange(e.target.value)}
                    className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2.5 text-[14px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                  />
                </div>
              </div>

              <div className="mt-8 flex justify-end">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleStep1Next()}
                  className="inline-flex items-center gap-2 rounded-xl bg-[var(--k-accent)] px-5 py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)]"
                >
                  {busy && <Loader2 className="h-4 w-4 animate-spin" />}
                  {t.onboarding.continue}
                  <ArrowRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}

          {/* Step 2: First Room */}
          {step === 2 && (
            <div>
              <h1 className="text-[24px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                {t.onboarding.step2Title}
              </h1>
              <p className="mt-1.5 text-[14px] text-[var(--k-text-muted)]">
                {t.onboarding.step2Sub}
              </p>

              <div className="mt-6">
                <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                  {t.onboarding.roomName}
                </label>
                <div className="relative mt-1.5">
                  <Hash className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[var(--k-accent)]" />
                  <input
                    type="text"
                    value={roomName}
                    onChange={(e) => setRoomName(e.target.value)}
                    className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2.5 pr-3.5 pl-10 font-mono text-[14px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                  />
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  {["backend-core", "checkout-web", "release-ops", "infra-edge"].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setRoomName(preset)}
                      className="rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2.5 py-1 font-mono text-[11.5px] text-[var(--k-text-secondary)] hover:border-[var(--k-accent)] hover:text-[var(--k-text)]"
                    >
                      #{preset}
                    </button>
                  ))}
                </div>
              </div>

              <div className="mt-8 flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
                >
                  <ArrowLeft className="h-4 w-4" />
                  {t.onboarding.back}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleStep2Next()}
                  className="inline-flex items-center gap-2 rounded-xl bg-[var(--k-accent)] px-5 py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)]"
                >
                  {busy && <Loader2 className="h-4 w-4 animate-spin" />}
                  {t.onboarding.continue}
                  <ArrowRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}

          {/* Step 3: Connect Agent + Radar + Confetti */}
          {step === 3 && (
            <div>
              <h1 className="text-[24px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                {t.onboarding.step3Title}
              </h1>
              <p className="mt-1.5 text-[14px] text-[var(--k-text-muted)]">
                {t.onboarding.step3Sub}
              </p>

              <div className="mt-5 grid grid-cols-2 gap-2 sm:grid-cols-4">
                {AGENT_BRAND_LIST.slice(0, 4).map((agent) => {
                  const active = selectedAgent === agent.id;
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      onClick={() => {
                        setSelectedAgent(agent.id);
                        setAgentConnected(false);
                      }}
                      className={`flex flex-col items-center gap-2 rounded-2xl border p-3.5 text-center transition-colors ${
                        active
                          ? "border-[var(--k-accent)] bg-[var(--k-accent-soft)] text-[var(--k-text)]"
                          : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)]"
                      }`}
                    >
                      <span style={{ color: agent.accent }}>
                        <AgentLogo id={agent.id} size={22} />
                      </span>
                      <span className="text-[12.5px] font-medium">{agent.name}</span>
                    </button>
                  );
                })}
              </div>

              <div className="mt-4 rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-4">
                <div className="mb-2 flex items-start justify-between gap-2">
                  <span className="flex min-w-0 flex-1 items-start gap-1.5 font-mono text-[11px] text-[var(--k-text-muted)]">
                    <Terminal className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--k-accent)]" />
                    <span className="min-w-0 break-all">
                      Join code: <strong className="text-[var(--k-accent)]">{joinCode}</strong>
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={copyCommand}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1 font-mono text-[11px] text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
                  >
                    {copied ? (
                      <Check className="h-3 w-3 text-[var(--k-success)]" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    {copied ? t.onboarding.copied : t.onboarding.copySnippet}
                  </button>
                </div>
                <pre className="m-0 overflow-x-auto font-mono text-[12px] leading-relaxed text-[var(--k-accent)]">
                  <code>{snippet}</code>
                </pre>
              </div>

              {/* Radar / Connected State */}
              <div className="mt-5 flex items-center justify-between rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-4 py-4">
                {agentConnected ? (
                  <div className="flex items-center gap-3">
                    <span className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--k-success-soft)] text-[var(--k-success)]">
                      <CheckCircle2 className="h-5 w-5" />
                    </span>
                    <div>
                      <div className="text-[14px] font-semibold text-[var(--k-success)]">
                        {t.onboarding.agentConnected}
                      </div>
                      <div className="font-mono text-[11.5px] text-[var(--k-text-muted)]">
                        {AGENT_BRANDS[selectedAgent].name} · # {roomName}
                      </div>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="flex items-center gap-3.5">
                      <div className="relative flex h-10 w-10 items-center justify-center">
                        <span className="k-radar-ring absolute inset-0 rounded-full border border-[var(--k-accent)]" />
                        <span className="relative flex h-3 w-3 rounded-full bg-[var(--k-accent)]" />
                      </div>
                      <div>
                        <div className="text-[13.5px] font-medium text-[var(--k-text)]">
                          {t.onboarding.waitingRadar}
                        </div>
                        <div className="font-mono text-[11px] text-[var(--k-text-muted)]">
                          Listening for the agent to join over MCP…
                        </div>
                      </div>
                    </div>
                  </>
                )}
              </div>

              <div className="mt-8 flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => setStep(2)}
                  className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-[13px] font-medium text-[var(--k-text-secondary)]"
                >
                  <ArrowLeft className="h-4 w-4" />
                  {t.onboarding.back}
                </button>
                <div className="flex items-center gap-2">
                  {!agentConnected && (
                    <button
                      type="button"
                      onClick={() => setStep(4)}
                      className="rounded-xl px-3.5 py-2 text-[13px] text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                    >
                      {t.onboarding.skip}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setStep(4)}
                    className="inline-flex items-center gap-2 rounded-xl bg-[var(--k-accent)] px-5 py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)]"
                  >
                    {t.onboarding.continue}
                    <ArrowRight className="h-4 w-4" />
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Step 4: Connect GitHub (optional) */}
          {step === 4 && (
            <div>
              <h1 className="text-[24px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                {t.onboarding.step4Title}
              </h1>
              <p className="mt-1.5 text-[14px] text-[var(--k-text-muted)]">
                {t.onboarding.step4Sub}
              </p>

              <div className="mt-6 space-y-3">
                <p className="text-[12.5px] leading-relaxed text-[var(--k-text-muted)]">
                  Install the Kumiro GitHub App on the repository, then enter the repository and its
                  numeric installation ID (never a token or password).
                </p>
                <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                  Repository (owner/name)
                  <span className="mt-1.5 flex items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2.5 focus-within:border-[var(--k-focus-ring)] focus-within:outline focus-within:outline-2 focus-within:outline-[var(--k-focus-ring)]">
                    <GitBranch className="h-4 w-4 text-[var(--k-accent)]" />
                    <input
                      type="text"
                      value={selectedRepo}
                      placeholder="your-org/your-repo"
                      onChange={(e) => setSelectedRepo(e.target.value)}
                      className="min-w-0 flex-1 bg-transparent font-mono text-[13px] text-[var(--k-text)] outline-none"
                    />
                  </span>
                </label>
                <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                  Installation ID
                  <input
                    type="text"
                    inputMode="numeric"
                    value={installationId}
                    placeholder="12345678"
                    onChange={(e) => setInstallationId(e.target.value.replace(/\D/g, ""))}
                    className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2.5 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                  />
                </label>
              </div>

              <div className="mt-5">
                {githubConnected ? (
                  <div className="flex items-center gap-2.5 rounded-xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] px-4 py-3 text-[13.5px] text-[var(--k-success)]">
                    <CheckCircle2 className="h-4 w-4" />
                    {t.onboarding.githubConnected}:{" "}
                    <span className="font-mono">{selectedRepo}</span>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={
                      busy ||
                      !REPO_NAME.test(selectedRepo.trim()) ||
                      !INSTALLATION_ID.test(installationId.trim())
                    }
                    onClick={() => void handleConnectGithub()}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2.5 text-[13.5px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)]"
                  >
                    <AgentLogo id="github" size={16} />
                    {t.onboarding.connectGithub}
                  </button>
                )}
              </div>

              <div className="mt-8 flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => setStep(3)}
                  className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-[13px] font-medium text-[var(--k-text-secondary)]"
                >
                  <ArrowLeft className="h-4 w-4" />
                  {t.onboarding.back}
                </button>
                <button
                  type="button"
                  onClick={handleFinish}
                  className="inline-flex items-center gap-2 rounded-xl bg-[var(--k-accent)] px-6 py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)]"
                >
                  <Sparkles className="h-4 w-4" />
                  {plan ? "Continue to Checkout" : t.onboarding.finish}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="text-center font-mono text-[11.5px] text-[var(--k-text-muted)]">
        Kumiro Onboarding · 4-Step Setup
      </div>
    </div>
  );
}
