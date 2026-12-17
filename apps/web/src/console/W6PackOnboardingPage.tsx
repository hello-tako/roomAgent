import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Hash,
  KeyRound,
  Send,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Link } from "react-router-dom";
import {
  addRoomMember,
  ApiError,
  createRoom,
  issueAgentJoinCode,
  listEmployees,
  makeIdempotencyKey,
  postRoomMessage,
  prepareOnboardingAgent,
  readW6Text,
} from "../api/w6";
import {
  AGENT_BRANDS,
  AgentBadgeAvatar,
  formatMcpJoinInstruction,
  type AgentBrandId,
} from "../shared/agent-logos";
import { CONSOLE_URL } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import {
  ConvergenceRoomIcon,
  PackIcon,
  ProtocolMcpIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { Badge, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";

type StarterPackId = "dev" | "creator" | "commerce" | "research" | "support" | "agency";

interface StarterPack {
  id: StarterPackId;
  name: string;
  tagline: string;
  defaultRoom: string;
  starterPrompt: string;
  roles: string[];
}

const DEFAULT_PACK: StarterPack = {
  id: "dev",
  name: "Dev",
  tagline: "Repo tasks, deterministic file leases, and PR review gates.",
  defaultRoom: "dev-shipping",
  starterPrompt:
    "Inspect the repository structure, propose a 2-step implementation plan, and wait for approval before acquiring leases.",
  roles: ["Coder", "Reviewer"],
};

const STARTER_PACKS: readonly StarterPack[] = [
  DEFAULT_PACK,
  {
    id: "creator",
    name: "Creator",
    tagline: "Editorial calendars, script drafts, and asset handoffs.",
    defaultRoom: "creator-studio",
    starterPrompt:
      "Outline three weekly content concepts with hook, audience angle, and deliverable checklist.",
    roles: ["Writer", "Producer"],
  },
  {
    id: "commerce",
    name: "Commerce",
    tagline: "Catalog updates, campaign QA, and pricing approval checks.",
    defaultRoom: "commerce-ops",
    starterPrompt:
      "Audit the upcoming launch checklist and flag any SKU metadata or pricing gate requiring human sign-off.",
    roles: ["Merch", "QA"],
  },
  {
    id: "research",
    name: "Research",
    tagline: "Source synthesis, structured briefs, and citation verification.",
    defaultRoom: "research-desk",
    starterPrompt:
      "Collect key findings into a structured brief with open questions and confidence notes.",
    roles: ["Analyst", "Verifier"],
  },
  {
    id: "support",
    name: "Support",
    tagline: "Triage queues, reproducible steps, and escalation drafts.",
    defaultRoom: "support-triage",
    starterPrompt:
      "Categorize incoming customer reports by severity and draft a safe response template for review.",
    roles: ["Triage", "Escalation"],
  },
  {
    id: "agency",
    name: "Agency",
    tagline: "Client deliverables, multi-room milestones, and shared reviews.",
    defaultRoom: "agency-delivery",
    starterPrompt:
      "Create a milestone kickoff summary with owner assignments, review checkpoints, and delivery dates.",
    roles: ["Lead", "Specialist"],
  },
];

interface OnboardingAgentOption {
  id: Extract<AgentBrandId, "claude" | "gemini" | "codex" | "cursor">;
  label: string;
  vendor: string;
  buildCommand: (joinCode: string) => string;
}

const DEFAULT_AGENT_OPTION: OnboardingAgentOption = {
  id: "claude",
  label: "Claude Code",
  vendor: "Anthropic",
  buildCommand: (code) => AGENT_BRANDS.claude.mcpSnippet(code),
};

const AGENT_OPTIONS: readonly OnboardingAgentOption[] = [
  DEFAULT_AGENT_OPTION,
  {
    id: "gemini",
    label: "Gemini CLI",
    vendor: "Google",
    buildCommand: (code) => AGENT_BRANDS.gemini.mcpSnippet(code),
  },
  {
    id: "codex",
    label: "Codex CLI",
    vendor: "OpenAI",
    buildCommand: (code) => AGENT_BRANDS.codex.mcpSnippet(code),
  },
  {
    id: "cursor",
    label: "Cursor",
    vendor: "Cursor",
    buildCommand: (code) => AGENT_BRANDS.cursor.mcpSnippet(code),
  },
];

const PLACEHOLDER_JOIN_CODE = "placeholder-join-code";

function formatStepHeading(stepNum: number, title: string): string {
  const trimmed = title.trim();
  return /^\d+\./.test(trimmed) ? trimmed : `${stepNum}. ${trimmed}`;
}

async function ensureRoomMembership(orgId: string, roomId: string, employeeId: string) {
  try {
    await addRoomMember(orgId, roomId, employeeId);
  } catch (err) {
    if (
      err instanceof ApiError &&
      (err.status === 409 || /already|duplicate|conflict/i.test(`${err.code} ${err.message}`))
    ) {
      return;
    }
    throw err;
  }
}

export function W6PackOnboardingPage() {
  const { orgId, user, activeWorkspace, rooms, refreshRooms } = useConsole();
  const { t } = useI18n();
  const w6 = readW6Text(t);
  const { pushToast } = useToast();

  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [packId, setPackId] = useState<StarterPackId>("dev");
  const [agentId, setAgentId] = useState<OnboardingAgentOption["id"]>("claude");
  const [joinCode, setJoinCode] = useState<string>("");
  const [issuingJoinCode, setIssuingJoinCode] = useState(false);
  const [joinNote, setJoinNote] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const selectedPack = useMemo(
    () => STARTER_PACKS.find((p) => p.id === packId) ?? DEFAULT_PACK,
    [packId],
  );
  const selectedAgent = useMemo(
    () => AGENT_OPTIONS.find((a) => a.id === agentId) ?? DEFAULT_AGENT_OPTION,
    [agentId],
  );

  const [selectedRoomId, setSelectedRoomId] = useState<string>(() => rooms[0]?.id ?? "__new__");
  const [newRoomName, setNewRoomName] = useState<string>(DEFAULT_PACK.defaultRoom);
  const [starterPrompt, setStarterPrompt] = useState<string>(DEFAULT_PACK.starterPrompt);
  const [sending, setSending] = useState(false);
  const [completedRoomId, setCompletedRoomId] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);

  const [checklist, setChecklist] = useState<Record<string, boolean>>({
    identity: true,
    pack: false,
    command: false,
    firstMessage: false,
  });

  useEffect(() => {
    document.title = `${w6.onboarding.title} · Kumiro Console`;
  }, [w6.onboarding.title]);

  useEffect(() => {
    const firstRoom = rooms[0];
    if (firstRoom && selectedRoomId === "__new__") {
      setSelectedRoomId(firstRoom.id);
    }
  }, [rooms, selectedRoomId]);

  const handleSelectPack = (pack: StarterPack) => {
    setPackId(pack.id);
    setNewRoomName(pack.defaultRoom);
    setStarterPrompt(pack.starterPrompt);
    setChecklist((prev) => ({ ...prev, pack: true }));
  };

  const setupCommand = selectedAgent.buildCommand(joinCode || PLACEHOLDER_JOIN_CODE);
  const deepLinkRoomId =
    selectedRoomId && selectedRoomId !== "__new__" ? selectedRoomId : rooms[0]?.id;
  const selectedBrand = AGENT_BRANDS[selectedAgent.id];
  const oneClickDeepLink = selectedBrand.oneClickDeepLink?.(deepLinkRoomId);
  const copyTimerRef = useRef<number | null>(null);
  const packRadioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const agentRadioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [employees, setEmployees] = useState<Array<{ id: string; display_name: string }>>([]);
  const [selectedEmployeeId, setSelectedEmployeeId] = useState("");

  const handlePackRadioKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      nextIndex = (index + 1) % STARTER_PACKS.length;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      nextIndex = (index - 1 + STARTER_PACKS.length) % STARTER_PACKS.length;
    } else if (e.key === "Home") {
      nextIndex = 0;
    } else if (e.key === "End") {
      nextIndex = STARTER_PACKS.length - 1;
    }
    if (nextIndex === null) return;
    e.preventDefault();
    const targetPack = STARTER_PACKS[nextIndex];
    if (targetPack) {
      handleSelectPack(targetPack);
      packRadioRefs.current[nextIndex]?.focus();
    }
  };

  const handleAgentRadioKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      nextIndex = (index + 1) % AGENT_OPTIONS.length;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      nextIndex = (index - 1 + AGENT_OPTIONS.length) % AGENT_OPTIONS.length;
    } else if (e.key === "Home") {
      nextIndex = 0;
    } else if (e.key === "End") {
      nextIndex = AGENT_OPTIONS.length - 1;
    }
    if (nextIndex === null) return;
    e.preventDefault();
    const targetAgent = AGENT_OPTIONS[nextIndex];
    if (targetAgent) {
      setAgentId(targetAgent.id);
      agentRadioRefs.current[nextIndex]?.focus();
    }
  };

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!orgId) return;
    let active = true;
    void listEmployees(orgId)
      .then((res) => {
        if (!active) return;
        const items = (res.items ?? []).map((e) => ({ id: e.id, display_name: e.display_name }));
        setEmployees(items);
        if (items[0]) {
          setSelectedEmployeeId((prev) => prev || items[0]!.id);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [orgId]);

  const handleCopyCommand = async () => {
    if (!navigator.clipboard?.writeText) {
      setJoinNote("Clipboard API is unavailable in this context; copy the command manually.");
      return;
    }
    try {
      await navigator.clipboard.writeText(setupCommand);
      setCopied(true);
      setChecklist((prev) => ({ ...prev, command: true }));
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
      setJoinNote("Clipboard permission denied; copy the command manually.");
    }
  };

  const handleIssueJoinCode = async () => {
    if (!orgId) return;
    setIssuingJoinCode(true);
    setJoinNote(null);
    try {
      let pool = employees.length > 0 ? employees : (await listEmployees(orgId)).items;
      if (employees.length === 0 && pool.length > 0) {
        const mapped = pool.map((e) => ({ id: e.id, display_name: e.display_name }));
        setEmployees(mapped);
        if (mapped[0]) {
          setSelectedEmployeeId((prev) => prev || mapped[0]!.id);
        }
      }
      if (pool.length === 0) {
        const retryKey = makeIdempotencyKey("onb").replace(/[^a-zA-Z0-9_-]/g, "");
        const provisioned = await prepareOnboardingAgent(orgId, selectedAgent.label, retryKey);
        const seat = {
          id: provisioned.id,
          display_name: provisioned.display_name || selectedAgent.label,
        };
        pool = [seat];
        setEmployees([seat]);
        setSelectedEmployeeId(seat.id);
      }
      const targetEmployee = pool.find((e) => e.id === selectedEmployeeId) ?? pool[0]!;
      let targetRoomId =
        selectedRoomId && selectedRoomId !== "__new__" ? selectedRoomId : (rooms[0]?.id ?? "");
      if (!targetRoomId) {
        const createdRoom = await createRoom(orgId, newRoomName.trim() || selectedPack.defaultRoom);
        if (createdRoom?.id) {
          targetRoomId = createdRoom.id;
          setSelectedRoomId(createdRoom.id);
          await refreshRooms();
        }
      } else if (selectedRoomId === "__new__") {
        setSelectedRoomId(targetRoomId);
      }
      if (targetRoomId) {
        await ensureRoomMembership(orgId, targetRoomId, targetEmployee.id);
      }
      const issued = await issueAgentJoinCode(orgId, targetEmployee.id);
      setJoinCode(issued.code);
      setJoinNote(`Issued live join code for ${targetEmployee.display_name}.`);
      pushToast({ tone: "success", title: "Join code issued" });
    } catch (err) {
      setJoinNote(
        err instanceof Error
          ? err.message
          : "Could not issue a live join code right now; placeholder command remains ready.",
      );
    } finally {
      setIssuingJoinCode(false);
    }
  };

  const handleSendFirstMessage = async () => {
    if (!orgId || !starterPrompt.trim()) return;
    setSending(true);
    setSendError(null);
    try {
      let targetId = selectedRoomId;
      if (!targetId || targetId === "__new__") {
        const created = await createRoom(orgId, newRoomName.trim() || selectedPack.defaultRoom);
        targetId = created.id;
        await refreshRooms();
        setSelectedRoomId(targetId);
        const activeEmployeeId = selectedEmployeeId || employees[0]?.id;
        if (activeEmployeeId) {
          await ensureRoomMembership(orgId, targetId, activeEmployeeId);
        }
      }
      await postRoomMessage(orgId, targetId, starterPrompt.trim());
      setCompletedRoomId(targetId);
      setChecklist((prev) => ({ ...prev, firstMessage: true }));
      pushToast({ tone: "success", title: "Starter prompt sent" });
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Could not send starter message.");
    } finally {
      setSending(false);
    }
  };

  const steps = [
    { num: 1 as const, title: w6.onboarding.step1Title },
    { num: 2 as const, title: w6.onboarding.step2Title },
    { num: 3 as const, title: w6.onboarding.step3Title },
    { num: 4 as const, title: w6.onboarding.step4Title },
  ];

  const checklistItems = [
    { id: "identity", label: `Workspace verified (${activeWorkspace.name})` },
    { id: "pack", label: `Starter pack selected (${selectedPack.name})` },
    { id: "command", label: `Copied ${selectedAgent.label} MCP command` },
    { id: "firstMessage", label: "Sent first prompt into room" },
  ];

  return (
    <div
      translate="no"
      className="notranslate mx-auto min-w-0 max-w-4xl space-y-6 overflow-x-hidden p-4 sm:p-6"
    >
      {/* Optical Header */}
      <header className="min-w-0 space-y-2">
        <div className="inline-flex items-center gap-2 rounded-full border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-3 py-1 text-[11.5px] font-medium text-[var(--k-accent)]">
          <ConvergenceRoomIcon size={14} />
          <span className="font-mono uppercase tracking-wider">Workspace Setup</span>
        </div>
        <h1 className="text-[24px] font-semibold tracking-[-0.03em] text-[var(--k-text)] break-words">
          {w6.onboarding.title}
        </h1>
        <p className="text-[13.5px] leading-relaxed text-[var(--k-text-muted)] break-words">
          {w6.onboarding.subtitle}
        </p>
      </header>

      {/* Optical Step Progress */}
      <div className="space-y-2.5 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-xs)]">
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--k-bg-tonal)]">
          <div
            className="h-full rounded-full bg-[linear-gradient(90deg,var(--k-accent),var(--k-cyan-prism))] transition-all duration-300"
            style={{ width: `${(step / 4) * 100}%` }}
          />
        </div>
        <nav aria-label="Onboarding steps" className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {steps.map((s) => {
            const active = step === s.num;
            const done = step > s.num || (s.num === 4 && Boolean(completedRoomId));
            return (
              <button
                key={s.num}
                type="button"
                aria-current={active ? "step" : undefined}
                onClick={() => setStep(s.num)}
                className={`flex min-h-[44px] min-w-0 items-center gap-2 rounded-xl border px-3 py-2 text-left text-[12.5px] font-medium transition-all ${
                  active
                    ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                    : done
                      ? "border-[var(--k-border-strong)] bg-[var(--k-surface)] text-[var(--k-text)] hover:border-[var(--k-accent)]"
                      : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
                }`}
              >
                <span
                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono text-[11px] font-semibold ${
                    active
                      ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)]"
                      : done
                        ? "bg-[var(--k-success-soft)] text-[var(--k-success)]"
                        : "border border-current"
                  }`}
                >
                  {done ? <Check className="h-3 w-3" /> : s.num}
                </span>
                <span className="truncate">{s.title.replace(/^\d+\.\s*/, "")}</span>
              </button>
            );
          })}
        </nav>
      </div>

      {/* Step Body */}
      <section className="min-w-0 overflow-hidden rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-card)]">
        <div
          aria-hidden="true"
          className="h-1 w-full bg-[linear-gradient(90deg,var(--k-accent),var(--k-cyan-prism),var(--k-violet))]"
        />
        <div className="p-4 sm:p-6">
          {step === 1 && (
            <div className="space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                    <ZeroTrustHitlIcon size={18} />
                  </span>
                  <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                    {formatStepHeading(1, w6.onboarding.step1Title)}
                  </h2>
                </div>
                <Badge tone="success">Verified</Badge>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="min-w-0 rounded-[16px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4">
                  <div className="font-mono text-[11px] uppercase tracking-wider text-[var(--k-text-muted)]">
                    Workspace
                  </div>
                  <div className="mt-1.5 truncate text-[15px] font-semibold text-[var(--k-text)]">
                    {activeWorkspace.name}
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-[12px] text-[var(--k-text-muted)]">
                    <span className="truncate">{activeWorkspace.slug}</span>
                    <Badge tone="accent">{activeWorkspace.role}</Badge>
                  </div>
                </div>

                <div className="min-w-0 rounded-[16px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4">
                  <div className="font-mono text-[11px] uppercase tracking-wider text-[var(--k-text-muted)]">
                    Signed-in Operator
                  </div>
                  <div className="mt-1.5 truncate text-[15px] font-semibold text-[var(--k-text)]">
                    {user.display_name}
                  </div>
                  <div className="mt-1.5 truncate font-mono text-[12px] text-[var(--k-text-muted)]">
                    {user.email}
                  </div>
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => {
                    setChecklist((prev) => ({ ...prev, identity: true }));
                    setStep(2);
                  }}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-5 py-2 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
                >
                  <span>Continue to Starter Pack</span>
                  <ArrowRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                    <PackIcon id={selectedPack.id} size={18} />
                  </span>
                  <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                    {formatStepHeading(2, w6.onboarding.step2Title)}
                  </h2>
                </div>
                <Badge tone="violet">{selectedPack.name}</Badge>
              </div>

              <div
                role="radiogroup"
                aria-label={w6.onboarding.step2Title}
                className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3"
              >
                {STARTER_PACKS.map((pack, index) => {
                  const selected = pack.id === packId;
                  return (
                    <button
                      key={pack.id}
                      ref={(el) => {
                        packRadioRefs.current[index] = el;
                      }}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => handleSelectPack(pack)}
                      onKeyDown={(e) => handlePackRadioKeyDown(e, index)}
                      className={`flex min-h-[132px] min-w-0 flex-col justify-between gap-2.5 rounded-[16px] border p-4 text-left transition-all ${
                        selected
                          ? "border-[var(--k-accent)] bg-[var(--k-accent-soft)] shadow-[var(--k-shadow-xs)]"
                          : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] hover:border-[var(--k-border-strong)] hover:bg-[var(--k-surface)]"
                      }`}
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <span className="inline-flex min-w-0 items-center gap-2.5">
                          <span
                            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border transition-colors ${
                              selected
                                ? "border-[var(--k-accent)] bg-[var(--k-accent)] text-[var(--k-accent-fg)]"
                                : "border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-accent)]"
                            }`}
                          >
                            <PackIcon id={pack.id} size={16} />
                          </span>
                          <span className="truncate text-[15px] font-semibold text-[var(--k-text)]">
                            {pack.name}
                          </span>
                        </span>
                        <span className="shrink-0 font-mono text-[11px] text-[var(--k-accent)]">
                          #{pack.defaultRoom}
                        </span>
                      </div>
                      <p className="text-[12.5px] leading-relaxed text-[var(--k-text-secondary)]">
                        {pack.tagline}
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {pack.roles.map((role) => (
                          <Badge key={role} tone={selected ? "accent" : "neutral"}>
                            {role}
                          </Badge>
                        ))}
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-2 text-[13px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)]"
                >
                  <ArrowLeft className="h-4 w-4" />
                  <span>Back</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setChecklist((prev) => ({ ...prev, pack: true }));
                    setStep(3);
                  }}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-5 py-2 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
                >
                  <span>Continue to Invite Agent</span>
                  <ArrowRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                    <ProtocolMcpIcon size={18} />
                  </span>
                  <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                    {formatStepHeading(3, w6.onboarding.step3Title)}
                  </h2>
                </div>
                <Badge tone="accent">{selectedAgent.label}</Badge>
              </div>

              <div
                role="radiogroup"
                aria-label="Choose MCP agent client"
                className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4"
              >
                {AGENT_OPTIONS.map((agent, index) => {
                  const selected = agent.id === agentId;
                  return (
                    <button
                      key={agent.id}
                      ref={(el) => {
                        agentRadioRefs.current[index] = el;
                      }}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => setAgentId(agent.id)}
                      onKeyDown={(e) => handleAgentRadioKeyDown(e, index)}
                      className={`flex min-h-[64px] min-w-0 items-center gap-3 rounded-[16px] border p-3 text-left transition-all ${
                        selected
                          ? "border-[var(--k-accent)] bg-[var(--k-accent-soft)] text-[var(--k-text)] shadow-[var(--k-shadow-xs)]"
                          : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:bg-[var(--k-surface)]"
                      }`}
                    >
                      <AgentBadgeAvatar brandId={agent.id} size={34} />
                      <div className="min-w-0">
                        <div className="truncate text-[13.5px] font-semibold text-[var(--k-text)]">
                          {agent.label}
                        </div>
                        <div className="truncate text-[11.5px] text-[var(--k-text-muted)]">
                          {agent.vendor}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="space-y-3 overflow-hidden rounded-[16px] border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                    <Terminal className="h-3.5 w-3.5 text-[var(--k-accent)]" />
                    1-line MCP setup command
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    {employees.length > 0 && (
                      <select
                        aria-label="Agent seat for join code"
                        value={selectedEmployeeId}
                        onChange={(e) => setSelectedEmployeeId(e.target.value)}
                        className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 text-[12px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                      >
                        {employees.map((emp) => (
                          <option key={emp.id} value={emp.id}>
                            {emp.display_name}
                          </option>
                        ))}
                      </select>
                    )}
                    <button
                      type="button"
                      disabled={issuingJoinCode}
                      onClick={() => void handleIssueJoinCode()}
                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] disabled:opacity-50"
                    >
                      <KeyRound className="h-3.5 w-3.5 text-[var(--k-violet)]" />
                      <span>{issuingJoinCode ? "Issuing…" : "Issue live join code"}</span>
                    </button>
                    {oneClickDeepLink && (
                      <a
                        href={oneClickDeepLink}
                        className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent)] transition-colors hover:bg-[var(--k-accent)] hover:text-[var(--k-accent-fg)]"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        <span>1-click {selectedAgent.label}</span>
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleCopyCommand()}
                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3.5 py-1.5 text-[12.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] transition-colors hover:bg-[var(--k-accent-hover)]"
                    >
                      {copied ? (
                        <Check className="h-3.5 w-3.5" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      <span>{copied ? w6.onboarding.copied : w6.onboarding.copyCommand}</span>
                    </button>
                  </div>
                </div>

                {selectedBrand.configFormat === "json" && selectedBrand.configPath && (
                  <p className="font-mono text-[11.5px] text-[var(--k-text-secondary)]">
                    {selectedBrand.configPath}
                  </p>
                )}

                <pre
                  translate="no"
                  data-testid="onboarding-setup-command"
                  className="notranslate overflow-x-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-bg)] p-3.5 font-mono text-[12px] leading-relaxed text-[var(--k-accent)]"
                >
                  <code translate="no" className="notranslate">
                    {setupCommand}
                  </code>
                </pre>

                {selectedBrand.configFormat === "json" && (
                  <p className="font-mono text-[11.5px] text-[var(--k-text-secondary)]">
                    {formatMcpJoinInstruction(joinCode || PLACEHOLDER_JOIN_CODE)}
                  </p>
                )}

                {joinNote && (
                  <p className="text-[12px] text-[var(--k-text-secondary)]">{joinNote}</p>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setStep(2)}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-2 text-[13px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)]"
                >
                  <ArrowLeft className="h-4 w-4" />
                  <span>Back</span>
                </button>
                <button
                  type="button"
                  onClick={() => setStep(4)}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-5 py-2 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
                >
                  <span>Continue to First Message</span>
                  <ArrowRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}

          {step === 4 && (
            <div className="space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                    <PackIcon id={selectedPack.id} size={18} />
                  </span>
                  <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                    {formatStepHeading(4, w6.onboarding.step4Title)}
                  </h2>
                </div>
                {completedRoomId && <Badge tone="success">Room Ready</Badge>}
              </div>

              <div className="grid grid-cols-1 gap-5 lg:grid-cols-5">
                <div className="min-w-0 space-y-4 lg:col-span-3">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="onboarding-room-select"
                      className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]"
                    >
                      Target Room
                    </label>
                    <select
                      id="onboarding-room-select"
                      value={selectedRoomId}
                      onChange={(e) => setSelectedRoomId(e.target.value)}
                      className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                    >
                      {rooms.map((room) => (
                        <option key={room.id} value={room.id}>
                          #{room.name}
                        </option>
                      ))}
                      <option value="__new__">+ Create new #{selectedPack.defaultRoom} room</option>
                    </select>
                  </div>

                  {selectedRoomId === "__new__" && (
                    <div className="space-y-1.5">
                      <label
                        htmlFor="onboarding-new-room-name"
                        className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]"
                      >
                        New Room Slug
                      </label>
                      <div className="relative">
                        <Hash className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[var(--k-accent)]" />
                        <input
                          id="onboarding-new-room-name"
                          type="text"
                          value={newRoomName}
                          onChange={(e) => setNewRoomName(e.target.value)}
                          className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2 pr-3 pl-9 font-mono text-[13.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                        />
                      </div>
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <label
                      htmlFor="onboarding-starter-prompt"
                      className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]"
                    >
                      Starter Prompt ({selectedPack.name} Pack)
                    </label>
                    <textarea
                      id="onboarding-starter-prompt"
                      rows={4}
                      value={starterPrompt}
                      onChange={(e) => setStarterPrompt(e.target.value)}
                      className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-3 text-[13.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                    />
                  </div>

                  {sendError && (
                    <div
                      role="alert"
                      className="rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3 py-2 text-[12.5px] text-[var(--k-danger)]"
                    >
                      {sendError}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setStep(3)}
                      className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-2 text-[13px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)]"
                    >
                      <ArrowLeft className="h-4 w-4" />
                      <span>Back</span>
                    </button>
                    <button
                      type="button"
                      disabled={sending || !starterPrompt.trim()}
                      onClick={() => void handleSendFirstMessage()}
                      className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-5 py-2 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                    >
                      <Send className="h-4 w-4" />
                      <span>{sending ? "Sending…" : w6.onboarding.sendFirstMessage}</span>
                    </button>
                  </div>
                </div>

                {/* Interactive Launch Checklist */}
                <div className="min-w-0 space-y-3 rounded-[16px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 lg:col-span-2">
                  <div className="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--k-text)]">
                    <ShieldCheck className="h-4 w-4 text-[var(--k-accent)]" />
                    <span>{w6.onboarding.checklistTitle}</span>
                  </div>

                  <div className="space-y-2">
                    {checklistItems.map((item) => {
                      const checked = Boolean(checklist[item.id]);
                      return (
                        <label
                          key={item.id}
                          className="flex min-h-[44px] cursor-pointer items-center gap-2.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-2 text-[12.5px] text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)]"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) =>
                              setChecklist((prev) => ({ ...prev, [item.id]: e.target.checked }))
                            }
                            className="h-4 w-4 accent-[var(--k-accent)]"
                          />
                          <span className={checked ? "text-[var(--k-text)] line-through" : ""}>
                            {item.label}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              </div>

              {completedRoomId && (
                <div
                  data-testid="onboarding-completion-summary"
                  className="flex flex-col justify-between gap-3 rounded-[16px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] p-4 shadow-[var(--k-shadow-xs)] sm:flex-row sm:items-center"
                >
                  <div className="flex items-start gap-2.5">
                    <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-[var(--k-accent)]" />
                    <div>
                      <div className="text-[14px] font-semibold text-[var(--k-text)]">
                        {selectedPack.name} Pack launched with {selectedAgent.label}
                      </div>
                      <div className="text-[12.5px] text-[var(--k-text-secondary)]">
                        Your first prompt was posted to the room timeline.
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Link
                      to={`${CONSOLE_URL}/rooms/${completedRoomId}`}
                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] transition-colors hover:bg-[var(--k-accent-hover)]"
                    >
                      <span>Open Room</span>
                      <ArrowRight className="h-4 w-4" />
                    </Link>
                    <Link
                      to={`${CONSOLE_URL}/hub`}
                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 py-2 text-[13px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)]"
                    >
                      <span>{w6.nav.hub}</span>
                    </Link>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

export default W6PackOnboardingPage;
