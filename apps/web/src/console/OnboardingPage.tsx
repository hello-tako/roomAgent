import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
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
  ApiError,
  createOAuthWorkspace,
  createRoom,
  errorText,
  getSession,
  issueAgentJoinCode,
  linkRepo,
  listEmployees,
  makeIdempotencyKey,
  prepareOnboardingAgent,
  rememberedOAuthProvider,
  safePlan,
  safeRef,
  safeSeats,
  updateWorkspaceProfile,
} from "../api/kumiro";
import { readAuthHandoff, readReferralCode, rememberReferralCode } from "../api/session";
import {
  AGENT_BRAND_LIST,
  AGENT_BRANDS,
  AgentBadgeAvatar,
  AgentLogo,
  type AgentBrandId,
} from "../shared/agent-logos";
import { KumiroWordmark } from "../shared/brand";
import { CONSOLE_URL, SITE_URL } from "../shared/constants";
import { LanguageSwitcher, useI18n } from "../shared/i18n";
import {
  CloudWorktreeIcon,
  ConvergenceRoomIcon,
  OrchestratorNodeIcon,
  PackIcon,
  ProtocolMcpIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { Badge, useToast } from "../shared/ui";
import { ThemeToggle } from "../shared/theme";

const CONFETTI_COLORS = [
  "var(--k-accent)",
  "var(--k-cyan-prism)",
  "var(--k-success)",
  "var(--k-violet)",
  "var(--k-agent-gemini)",
  "var(--k-agent-claude)",
];

const ROOM_PRESETS = [
  { slug: "backend-core", pack: "dev" },
  { slug: "checkout-web", pack: "commerce" },
  { slug: "release-ops", pack: "ops" },
  { slug: "infra-edge", pack: "agency" },
] as const;

const STEP_LABELS = ["Workspace", "First Room", "Connect Agent", "GitHub App"] as const;

function ConfettiBurst() {
  return (
    <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-[100] overflow-hidden">
      {Array.from({ length: 28 }).map((_, i) => (
        <span
          key={i}
          className="k-confetti-piece absolute top-0 h-2.5 w-2 rounded-xs"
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
  const [initialCarry] = useState(() => {
    const handoff = readAuthHandoff();
    return {
      plan: safePlan(params.get("plan")) ?? safePlan(handoff?.plan) ?? "",
      seats: safeSeats(params.get("seats")) ?? safeSeats(handoff?.seats),
      ref: safeRef(params.get("ref")) ?? safeRef(handoff?.ref) ?? readReferralCode() ?? "",
    };
  });
  const plan = safePlan(params.get("plan")) ?? initialCarry.plan;
  const seats = safeSeats(params.get("seats")) ?? initialCarry.seats;
  const ref = safeRef(params.get("ref")) ?? (initialCarry.ref || readReferralCode() || "");
  const buildCarrySuffix = () => {
    const qs = new URLSearchParams();
    if (plan) qs.set("plan", plan);
    if (seats !== null && seats !== undefined) qs.set("seats", String(seats));
    if (ref) qs.set("ref", ref);
    return qs.toString() ? `?${qs.toString()}` : "";
  };

  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [workspaceName, setWorkspaceName] = useState("");
  const [termsPreAccepted, setTermsPreAccepted] = useState(
    () => readAuthHandoff()?.termsAccepted === true,
  );
  const [agreeTerms, setAgreeTerms] = useState(false);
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
    if (ref) rememberReferralCode(ref);
  }, [ref]);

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
        const qs = new URLSearchParams();
        if (plan) qs.set("plan", plan);
        if (seats !== null && seats !== undefined) qs.set("seats", String(seats));
        if (ref) qs.set("ref", ref);
        const suffix = qs.toString() ? `?${qs.toString()}` : "";
        void navigate(`${CONSOLE_URL}/signup${suffix}`, { replace: true });
      }
    });
  }, [navigate, plan, seats, ref]);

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
      if (!termsPreAccepted && !agreeTerms) {
        setError("Please accept the Terms of Service and Privacy Policy to continue.");
        return;
      }
      const res = await createOAuthWorkspace(null, name, { terms_accepted: true });
      setOrgId(res.workspace_id);
      setStep(2);
    } catch (err) {
      if (err instanceof ApiError && err.code === "TERMS_REQUIRED") {
        setTermsPreAccepted(false);
        setAgreeTerms(false);
        setError("Please accept the Terms of Service and Privacy Policy to continue.");
      } else {
        setError(
          err instanceof ApiError && err.status === 401 && !orgId
            ? `Your sign-in expired. Sign in again to create the workspace. (${err.code})`
            : errorText(err, "Could not create the workspace."),
        );
      }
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
      void navigate(`${CONSOLE_URL}/checkout${buildCarrySuffix()}`, { replace: true });
    } else if (roomId) {
      void navigate(`${CONSOLE_URL}/rooms/${roomId}`, { replace: true });
    } else {
      void navigate(CONSOLE_URL, { replace: true });
    }
  };

  const selectedBrand = AGENT_BRANDS[selectedAgent];
  const snippet = joinCode
    ? selectedBrand.mcpSnippet(joinCode, roomName)
    : "Issuing a one-time join code…";
  const oneClickDeepLink = selectedBrand.oneClickDeepLink?.(roomId ?? undefined);
  const deepLinkLabel =
    selectedAgent === "cursor"
      ? "Open in Cursor"
      : selectedAgent === "copilot"
        ? "Install in VS Code"
        : `Open in ${selectedBrand.name}`;

  const copyCommand = () => {
    void navigator.clipboard?.writeText(snippet);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="k-mesh-bg relative flex min-h-screen flex-col justify-between overflow-x-clip bg-[var(--k-bg)] px-4 py-6 sm:px-6">
      <div
        aria-hidden="true"
        className="k-grid-bg pointer-events-none absolute inset-0 opacity-65"
      />
      {showConfetti && <ConfettiBurst />}

      <header className="relative z-10 mx-auto flex w-full max-w-[960px] items-center justify-between gap-3">
        <KumiroWordmark size={26} />
        <div className="flex items-center gap-2">
          <Badge tone="accent">
            {t.onboarding.stepOf} {step} / 4
          </Badge>
          <LanguageSwitcher compact />
          <ThemeToggle compact />
        </div>
      </header>

      <main className="relative z-10 mx-auto my-8 w-full max-w-[680px]">
        {/* Optical Step Progress Rail */}
        <div className="mb-6 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface-glass)] p-3 shadow-[var(--k-shadow-xs)] backdrop-blur-md">
          <div className="mb-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--k-bg-tonal)]">
            <div
              className="h-full rounded-full bg-[linear-gradient(90deg,var(--k-accent),var(--k-cyan-prism))] transition-all duration-300"
              style={{ width: `${(step / 4) * 100}%` }}
            />
          </div>
          <ol className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {STEP_LABELS.map((label, idx) => {
              const num = (idx + 1) as 1 | 2 | 3 | 4;
              const active = num === step;
              const done = num < step;
              return (
                <li
                  key={label}
                  className={`flex items-center gap-2 rounded-xl px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
                    active
                      ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                      : done
                        ? "text-[var(--k-text)]"
                        : "text-[var(--k-text-muted)]"
                  }`}
                >
                  <span
                    className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono text-[10.5px] font-semibold ${
                      active
                        ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)]"
                        : done
                          ? "bg-[var(--k-success-soft)] text-[var(--k-success)]"
                          : "border border-[var(--k-border-strong)] text-[var(--k-text-muted)]"
                    }`}
                  >
                    {done ? <Check className="h-3 w-3" /> : num}
                  </span>
                  <span className="truncate">{label}</span>
                </li>
              );
            })}
          </ol>
        </div>

        {error && (
          <div
            role="alert"
            className="mb-4 rounded-2xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-4 py-3 text-[12.5px] text-[var(--k-danger)] shadow-[var(--k-shadow-xs)]"
          >
            {error}
          </div>
        )}

        <div className="overflow-hidden rounded-[24px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-modal)]">
          <div
            aria-hidden="true"
            className="h-1 w-full bg-[linear-gradient(90deg,var(--k-accent),var(--k-cyan-prism),var(--k-violet))]"
          />

          <div className="p-6 sm:p-8">
            {/* Step 1: Workspace */}
            {step === 1 && (
              <div>
                <div className="mb-4 inline-flex h-11 w-11 items-center justify-center rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
                  <ConvergenceRoomIcon size={22} />
                </div>
                <h1 className="text-[24px] font-semibold tracking-[-0.03em] text-[var(--k-text)]">
                  {t.onboarding.step1Title}
                </h1>
                <p className="mt-1.5 text-[14px] leading-relaxed text-[var(--k-text-muted)]">
                  {t.onboarding.step1Sub}
                </p>

                <div className="mt-6 space-y-4">
                  <div>
                    <label
                      htmlFor="onb-workspace-name"
                      className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]"
                    >
                      {t.onboarding.workspaceName}
                    </label>
                    <input
                      id="onb-workspace-name"
                      type="text"
                      value={workspaceName}
                      placeholder="Acme Engineering"
                      maxLength={80}
                      onChange={(e) => handleWorkspaceNameChange(e.target.value)}
                      className="mt-1.5 min-h-[46px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2.5 text-[14px] text-[var(--k-text)] outline-none transition-colors focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                    />
                  </div>
                  {!orgId && !termsPreAccepted && (
                    <label className="flex items-start gap-2.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3.5 py-3 text-[12.5px] leading-relaxed text-[var(--k-text-secondary)]">
                      <input
                        type="checkbox"
                        name="terms_accepted"
                        data-testid="onboarding-terms-checkbox"
                        checked={agreeTerms}
                        onChange={(e) => {
                          setAgreeTerms(e.target.checked);
                          if (e.target.checked) setError(null);
                        }}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--k-accent)]"
                      />
                      <span>
                        {t.auth.oauthTermsPrefix}{" "}
                        <a
                          href={`${SITE_URL}/terms`}
                          className="font-medium text-[var(--k-accent)] hover:underline"
                        >
                          {t.auth.termsLink}
                        </a>{" "}
                        &amp;{" "}
                        <a
                          href={`${SITE_URL}/privacy`}
                          className="font-medium text-[var(--k-accent)] hover:underline"
                        >
                          {t.auth.privacyLink}
                        </a>
                        .
                      </span>
                    </label>
                  )}
                </div>

                <div className="mt-8 flex justify-end">
                  <button
                    type="button"
                    disabled={busy || (!orgId && !termsPreAccepted && !agreeTerms)}
                    onClick={() => void handleStep1Next()}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-5 py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-60"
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
                <div className="mb-4 inline-flex h-11 w-11 items-center justify-center rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
                  <OrchestratorNodeIcon size={22} />
                </div>
                <h1 className="text-[24px] font-semibold tracking-[-0.03em] text-[var(--k-text)]">
                  {t.onboarding.step2Title}
                </h1>
                <p className="mt-1.5 text-[14px] leading-relaxed text-[var(--k-text-muted)]">
                  {t.onboarding.step2Sub}
                </p>

                <div className="mt-6">
                  <label
                    htmlFor="onb-room-name"
                    className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]"
                  >
                    {t.onboarding.roomName}
                  </label>
                  <div className="relative mt-1.5">
                    <Hash className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[var(--k-accent)]" />
                    <input
                      id="onb-room-name"
                      type="text"
                      value={roomName}
                      onChange={(e) => setRoomName(e.target.value)}
                      className="min-h-[46px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2.5 pr-3.5 pl-10 font-mono text-[14px] text-[var(--k-text)] outline-none transition-colors focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                    />
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {ROOM_PRESETS.map((preset) => {
                      const active = roomName === preset.slug;
                      return (
                        <button
                          key={preset.slug}
                          type="button"
                          onClick={() => setRoomName(preset.slug)}
                          className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-xl border px-3 py-1.5 font-mono text-[11.5px] transition-colors ${
                            active
                              ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] font-semibold text-[var(--k-accent)]"
                              : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] hover:border-[var(--k-accent)] hover:text-[var(--k-text)]"
                          }`}
                        >
                          <PackIcon id={preset.pack} size={14} />#{preset.slug}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="mt-8 flex items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setStep(1)}
                    className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-4 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] transition-colors hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
                  >
                    <ArrowLeft className="h-4 w-4" />
                    {t.onboarding.back}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleStep2Next()}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-5 py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-60"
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
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                  <div className="inline-flex h-11 w-11 items-center justify-center rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
                    <ProtocolMcpIcon size={22} />
                  </div>
                  <Badge tone="violet">Streamable HTTP MCP</Badge>
                </div>
                <h1 className="text-[24px] font-semibold tracking-[-0.03em] text-[var(--k-text)]">
                  {t.onboarding.step3Title}
                </h1>
                <p className="mt-1.5 text-[14px] leading-relaxed text-[var(--k-text-muted)]">
                  {t.onboarding.step3Sub}
                </p>

                <div className="mt-5 grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                  {AGENT_BRAND_LIST.slice(0, 6).map((agent) => {
                    const active = selectedAgent === agent.id;
                    return (
                      <button
                        key={agent.id}
                        type="button"
                        onClick={() => {
                          setSelectedAgent(agent.id);
                          setAgentConnected(false);
                        }}
                        className={`flex min-h-[64px] items-center gap-3 rounded-2xl border p-3 text-left transition-all ${
                          active
                            ? "border-[var(--k-accent)] bg-[var(--k-accent-soft)] text-[var(--k-text)] shadow-[var(--k-shadow-xs)]"
                            : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:bg-[var(--k-surface)]"
                        }`}
                      >
                        <AgentBadgeAvatar
                          brandId={agent.id}
                          size={34}
                          status={active && agentConnected ? "online" : undefined}
                        />
                        <div className="min-w-0">
                          <div className="truncate text-[13px] font-semibold text-[var(--k-text)]">
                            {agent.name}
                          </div>
                          <div className="truncate text-[11px] text-[var(--k-text-muted)]">
                            {agent.vendor}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>

                <div className="mt-4 overflow-hidden rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)]">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--k-border)] bg-[var(--k-surface)] px-4 py-2.5">
                    <span className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                      <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--k-accent)]" />
                      <span className="min-w-0 break-all">
                        Join code:{" "}
                        <strong className="text-[var(--k-accent)]">{joinCode || "issuing…"}</strong>
                      </span>
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      {oneClickDeepLink && (
                        <a
                          href={oneClickDeepLink}
                          className="inline-flex min-h-[34px] shrink-0 items-center gap-1.5 rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-2.5 py-1 font-mono text-[11px] font-semibold text-[var(--k-accent)] transition-colors hover:bg-[var(--k-accent)] hover:text-[var(--k-accent-fg)]"
                        >
                          <ExternalLink className="h-3 w-3" />
                          {deepLinkLabel}
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={copyCommand}
                        className="inline-flex min-h-[34px] shrink-0 items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1 font-mono text-[11px] font-medium text-[var(--k-text-secondary)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-text)]"
                      >
                        {copied ? (
                          <Check className="h-3 w-3 text-[var(--k-success)]" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        {copied ? t.onboarding.copied : t.onboarding.copySnippet}
                      </button>
                    </div>
                  </div>
                  <pre
                    translate="no"
                    className="notranslate m-0 overflow-x-auto p-4 font-mono text-[12px] leading-relaxed text-[var(--k-accent)]"
                  >
                    <code translate="no" className="notranslate">
                      {snippet}
                    </code>
                  </pre>
                </div>

                {/* Radar / Connected State */}
                <div
                  className={`mt-4 flex items-center justify-between rounded-2xl border px-4 py-4 transition-colors ${
                    agentConnected
                      ? "border-[var(--k-success-border)] bg-[var(--k-success-soft)]"
                      : "border-[var(--k-border)] bg-[var(--k-bg-elevated)]"
                  }`}
                >
                  {agentConnected ? (
                    <div className="flex items-center gap-3">
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--k-surface)] text-[var(--k-success)] shadow-[var(--k-shadow-xs)]">
                        <CheckCircle2 className="h-5 w-5" />
                      </span>
                      <div>
                        <div className="text-[14px] font-semibold text-[var(--k-success)]">
                          {t.onboarding.agentConnected}
                        </div>
                        <div className="font-mono text-[11.5px] text-[var(--k-text-secondary)]">
                          {selectedBrand.name} · #{roomName}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center gap-3.5">
                      <div className="relative flex h-10 w-10 shrink-0 items-center justify-center">
                        <span className="k-radar-ring absolute inset-0 rounded-full border border-[var(--k-accent)]" />
                        <span className="relative flex h-3 w-3 rounded-full bg-[var(--k-accent)]" />
                      </div>
                      <div>
                        <div className="text-[13.5px] font-semibold text-[var(--k-text)]">
                          {t.onboarding.waitingRadar}
                        </div>
                        <div className="font-mono text-[11px] text-[var(--k-text-muted)]">
                          Listening for the agent to join over MCP…
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                <div className="mt-8 flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setStep(2)}
                    className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-4 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
                  >
                    <ArrowLeft className="h-4 w-4" />
                    {t.onboarding.back}
                  </button>
                  <div className="flex items-center gap-2">
                    {!agentConnected && (
                      <button
                        type="button"
                        onClick={() => setStep(4)}
                        className="min-h-[44px] rounded-xl px-3.5 py-2 text-[13px] font-medium text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                      >
                        {t.onboarding.skip}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setStep(4)}
                      className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-5 py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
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
                <div className="mb-4 inline-flex h-11 w-11 items-center justify-center rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
                  <CloudWorktreeIcon size={22} />
                </div>
                <h1 className="text-[24px] font-semibold tracking-[-0.03em] text-[var(--k-text)]">
                  {t.onboarding.step4Title}
                </h1>
                <p className="mt-1.5 text-[14px] leading-relaxed text-[var(--k-text-muted)]">
                  {t.onboarding.step4Sub}
                </p>

                <div className="mt-6 space-y-3.5">
                  <div className="flex items-start gap-2.5 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5 text-[12.5px] leading-relaxed text-[var(--k-text-secondary)]">
                    <ZeroTrustHitlIcon
                      size={18}
                      className="mt-0.5 shrink-0 text-[var(--k-accent)]"
                    />
                    <span>
                      Install the Kumiro GitHub App on the repository, then enter the repository and
                      its numeric installation ID (never a token or password).
                    </span>
                  </div>
                  <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                    Repository (owner/name)
                    <span className="mt-1.5 flex min-h-[46px] items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2.5 focus-within:border-[var(--k-focus-ring)] focus-within:bg-[var(--k-surface)] focus-within:outline focus-within:outline-2 focus-within:outline-[var(--k-focus-ring)]">
                      <GitBranch className="h-4 w-4 shrink-0 text-[var(--k-accent)]" />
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
                      className="mt-1.5 min-h-[46px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2.5 font-mono text-[13px] text-[var(--k-text)] outline-none transition-colors focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                    />
                  </label>
                </div>

                <div className="mt-5">
                  {githubConnected ? (
                    <div className="flex items-center gap-2.5 rounded-xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] px-4 py-3 text-[13.5px] font-medium text-[var(--k-success)]">
                      <CheckCircle2 className="h-4 w-4 shrink-0" />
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
                      className="inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2.5 text-[13.5px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] hover:bg-[var(--k-accent-soft)] disabled:opacity-55"
                    >
                      <AgentLogo id="github" size={16} />
                      {t.onboarding.connectGithub}
                    </button>
                  )}
                </div>

                <div className="mt-8 flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setStep(3)}
                    className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-4 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
                  >
                    <ArrowLeft className="h-4 w-4" />
                    {t.onboarding.back}
                  </button>
                  <button
                    type="button"
                    onClick={handleFinish}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-6 py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
                  >
                    <Sparkles className="h-4 w-4" />
                    {plan ? "Continue to Checkout" : t.onboarding.finish}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </main>

      <footer className="relative z-10 text-center font-mono text-[11.5px] text-[var(--k-text-muted)]">
        Kumiro Onboarding · 4-Step Setup
      </footer>
    </div>
  );
}
