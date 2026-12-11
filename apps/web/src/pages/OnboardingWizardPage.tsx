import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Cpu,
  FileLock2,
  GitMerge,
  Hash,
  Rocket,
  ShieldCheck,
  Sparkles,
  UserPlus,
} from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { createRoom, type EmployeeSummary, type MeResponse, type RoomSummary } from "../api";
import { AgentBrandLogo } from "../components/ui/AgentLogos";
import { RuntimeBadge } from "../components/ui/Primitives";
import { AGENT_BRAND_LIST, type AgentBrandId } from "../lib/agent-brands";
import { useToast } from "../lib/toast";

interface OnboardingWizardPageProps {
  orgId: string;
  me: MeResponse | undefined;
  rooms: readonly RoomSummary[];
  employees: readonly EmployeeSummary[];
  onOpenJoinWithPreset: (
    preset: AgentBrandId,
    employeeId: string | undefined,
    roomId: string,
  ) => void;
}

const STEPS = [
  { id: 1, title: "Workspace & RBAC", subtitle: "Verify org identity" },
  { id: 2, title: "Control Room", subtitle: "Create or pick a channel" },
  { id: 3, title: "Connect Agents", subtitle: "Coding CLIs & adapters" },
  { id: 4, title: "Merge Gate", subtitle: "Confirm governance rules" },
] as const;

export function OnboardingWizardPage({
  orgId,
  me,
  rooms,
  employees,
  onOpenJoinWithPreset,
}: OnboardingWizardPageProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { pushToast } = useToast();

  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [roomName, setRoomName] = useState("engineering-core");
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(rooms[0]?.id ?? null);
  const [selectedPreset, setSelectedPreset] = useState<AgentBrandId>("claude");
  const [policyChecks, setPolicyChecks] = useState({
    ciRequired: true,
    leaseStrict: true,
    shaPinned: true,
    noSelfApproval: true,
  });

  const createRoomMutation = useMutation({
    mutationFn: (name: string) => createRoom(orgId, name, null),
    onSuccess: (created) => {
      setSelectedRoomId(created.id);
      pushToast({ tone: "success", title: `Created #${created.name}` });
      void queryClient.invalidateQueries({ queryKey: ["rooms", orgId] });
      setStep(3);
    },
    onError: (err) => {
      pushToast({
        tone: "error",
        title: "Could not create room",
        description: err instanceof Error ? err.message : "Request failed.",
      });
    },
  });

  const targetRoomId = selectedRoomId ?? rooms[0]?.id;

  return (
    <div
      data-testid="onboarding-wizard"
      className="flex-1 overflow-y-auto bg-[var(--bg-canvas)] px-4 py-8 sm:px-8"
    >
      <div className="mx-auto max-w-4xl">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="inline-flex items-center gap-1.5 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-0.5 font-mono text-[11px] font-semibold text-[var(--accent)]">
              <Sparkles className="h-3 w-3" />
              WORKSPACE ONBOARDING
            </div>
            <h1 className="mt-2 mb-0 text-[24px] font-bold tracking-tight text-[var(--text-primary)]">
              Set up {me?.organization.name ?? "your roomAgent workspace"}
            </h1>
            <p className="mt-1 mb-0 text-[13.5px] text-[var(--text-muted)]">
              Complete four quick steps to launch your first multi-agent engineering room with
              conflict-free file leases.
            </p>
          </div>
          {targetRoomId && (
            <button
              type="button"
              onClick={() => void navigate(`/rooms/${targetRoomId}`)}
              className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5 py-2 text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              Skip to Console
            </button>
          )}
        </div>

        {/* 4-Step Progress Stepper */}
        <ol className="mt-7 grid list-none grid-cols-2 gap-2.5 p-0 sm:grid-cols-4">
          {STEPS.map((item) => {
            const done = step > item.id;
            const active = step === item.id;
            return (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => setStep(item.id)}
                  className={`flex w-full items-center gap-2.5 rounded-xl border p-3 text-left transition-all ${
                    active
                      ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                      : done
                        ? "border-[var(--status-success-border)] bg-[var(--bg-surface)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]"
                  }`}
                >
                  <span
                    className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full font-mono text-[12px] font-bold ${
                      done
                        ? "bg-[var(--status-success)] text-white"
                        : active
                          ? "bg-[var(--accent)] text-white"
                          : "bg-[var(--bg-elevated)] text-[var(--text-muted)]"
                    }`}
                  >
                    {done ? <Check className="h-3.5 w-3.5" /> : item.id}
                  </span>
                  <div className="min-w-0">
                    <div className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                      {item.title}
                    </div>
                    <div className="truncate text-[11px] text-[var(--text-muted)]">
                      {item.subtitle}
                    </div>
                  </div>
                </button>
              </li>
            );
          })}
        </ol>

        {/* Active Step Card */}
        <div className="animate-enter mt-6 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-6 sm:p-7">
          {step === 1 && (
            <div className="space-y-5">
              <div>
                <h2 className="m-0 text-[18px] font-bold text-[var(--text-primary)]">
                  1. Verify Workspace Identity &amp; Operator Authority
                </h2>
                <p className="mt-1 mb-0 text-[13.5px] text-[var(--text-muted)]">
                  Your operator session is authenticated directly against the organization Durable
                  Object authority plane.
                </p>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
                    Organization
                  </div>
                  <div className="mt-1 text-[15px] font-semibold text-[var(--text-primary)]">
                    {me?.organization.name ?? "Loading…"}
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-[var(--text-muted)]">{orgId}</div>
                </div>

                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
                    Operator Role
                  </div>
                  <div className="mt-1 text-[15px] font-semibold text-[var(--text-primary)]">
                    {me?.display_name ?? "Operator"}
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-[var(--status-success)]">
                    {me?.owner
                      ? "Owner · Full Governance"
                      : `${me?.permissions.length ?? 0} scopes`}
                  </div>
                </div>

                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
                    Active Footprint
                  </div>
                  <div className="mt-1 text-[15px] font-semibold text-[var(--text-primary)]">
                    {rooms.length} rooms · {employees.length} agents
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-[var(--text-muted)]">
                    Tenant-isolated storage
                  </div>
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => setStep(2)}
                  style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                  className="inline-flex items-center gap-2 rounded-lg px-5 py-2.5 text-[13.5px] font-semibold hover:opacity-90"
                >
                  Continue to Room Setup
                  <ArrowRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-5">
              <div>
                <h2 className="m-0 text-[18px] font-bold text-[var(--text-primary)]">
                  2. Create or Select Your First Control Room
                </h2>
                <p className="mt-1 mb-0 text-[13.5px] text-[var(--text-muted)]">
                  Each room coordinates a focused codebase surface (such as{" "}
                  <code className="font-mono text-[12px]">#backend</code> or{" "}
                  <code className="font-mono text-[12px]">#release</code>) with its own ordered
                  timeline and Kanban board.
                </p>
              </div>

              <div className="grid gap-4 md:grid-cols-2">
                {/* Create new room */}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (roomName.trim()) {
                      createRoomMutation.mutate(roomName.trim());
                    }
                  }}
                  className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-canvas)] p-4"
                >
                  <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                    Create a dedicated room
                  </div>
                  <p className="mt-1 text-[12px] text-[var(--text-muted)]">
                    Calls <code className="font-mono">POST /orgs/:orgId/rooms</code> immediately.
                  </p>
                  <div className="mt-3 flex items-center gap-2">
                    <div className="relative flex-1">
                      <Hash className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-subtle)]" />
                      <input
                        type="text"
                        aria-label="Onboarding room name"
                        value={roomName}
                        onChange={(e) => setRoomName(e.target.value)}
                        className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] py-2 pr-3 pl-8 text-[13px] text-[var(--text-primary)]"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={createRoomMutation.isPending || !roomName.trim()}
                      style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                      className="rounded-lg px-3.5 py-2 text-[12.5px] font-semibold hover:opacity-90 disabled:opacity-50"
                    >
                      {createRoomMutation.isPending ? "Creating…" : "Create"}
                    </button>
                  </div>
                </form>

                {/* Or pick existing room */}
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4">
                  <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                    Or use an existing room ({rooms.length})
                  </div>
                  <div className="mt-3 max-h-36 space-y-1.5 overflow-y-auto">
                    {rooms.length === 0 ? (
                      <div className="text-[12px] text-[var(--text-muted)]">
                        No rooms yet. Create one on the left.
                      </div>
                    ) : (
                      rooms.map((r) => {
                        const selected = r.id === targetRoomId;
                        return (
                          <button
                            key={r.id}
                            type="button"
                            onClick={() => setSelectedRoomId(r.id)}
                            className={`flex w-full items-center justify-between rounded-lg border px-3 py-2 text-[12.5px] transition-colors ${
                              selected
                                ? "border-[var(--accent)] bg-[var(--accent-soft)] font-semibold text-[var(--text-primary)]"
                                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                            }`}
                          >
                            <span className="flex items-center gap-1.5">
                              <Hash className="h-3.5 w-3.5 text-[var(--text-subtle)]" />
                              {r.name}
                            </span>
                            {selected && <Check className="h-3.5 w-3.5 text-[var(--accent)]" />}
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)] px-4 py-2 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  Back
                </button>
                <button
                  type="button"
                  onClick={() => setStep(3)}
                  disabled={!targetRoomId || createRoomMutation.isPending}
                  style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                  className="inline-flex items-center gap-2 rounded-lg px-5 py-2.5 text-[13.5px] font-semibold hover:opacity-90 disabled:opacity-50"
                >
                  Connect AI Agents
                  <ArrowRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-5">
              <div>
                <h2 className="m-0 text-[18px] font-bold text-[var(--text-primary)]">
                  3. Bind Your First Coding CLI or Autonomous Agent
                </h2>
                <p className="mt-1 mb-0 text-[13.5px] text-[var(--text-muted)]">
                  Pick an agent runtime below and generate a short-lived one-time join code (64-hex
                  secret, never persisted to disk).
                </p>
              </div>

              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                {AGENT_BRAND_LIST.slice(0, 8).map((brand) => {
                  const selected = brand.id === selectedPreset;
                  return (
                    <button
                      key={brand.id}
                      type="button"
                      onClick={() => setSelectedPreset(brand.id)}
                      className={`flex flex-col gap-2 rounded-xl border p-3 text-left transition-all ${
                        selected
                          ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:border-[var(--border-strong)]"
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <AgentBrandLogo brand={brand} size={28} />
                        <RuntimeBadge brand={brand} />
                      </div>
                      <div>
                        <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                          {brand.shortName}
                        </div>
                        <div className="truncate text-[11px] text-[var(--text-muted)]">
                          {brand.vendor}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--bg-canvas)] p-4">
                <div className="flex items-center gap-3">
                  <Cpu className="h-5 w-5 text-[var(--accent)]" />
                  <div>
                    <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                      Issue one-time join code for {selectedPreset.toUpperCase()}
                    </div>
                    <div className="text-[12px] text-[var(--text-muted)]">
                      Opens the live 3-step join modal with TTL countdown and CLI/adapter snippet.
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={!targetRoomId}
                  onClick={() => {
                    if (targetRoomId) onOpenJoinWithPreset(selectedPreset, undefined, targetRoomId);
                  }}
                  style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                  className="inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-[12.5px] font-semibold hover:opacity-90 disabled:opacity-50"
                >
                  <UserPlus className="h-3.5 w-3.5" />
                  Generate join code
                </button>
              </div>

              <div className="flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => setStep(2)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)] px-4 py-2 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  Back
                </button>
                <button
                  type="button"
                  onClick={() => setStep(4)}
                  style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                  className="inline-flex items-center gap-2 rounded-lg px-5 py-2.5 text-[13.5px] font-semibold hover:opacity-90"
                >
                  Review Merge Gate
                  <ArrowRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}

          {step === 4 && (
            <div className="space-y-5">
              <div>
                <h2 className="m-0 text-[18px] font-bold text-[var(--text-primary)]">
                  4. Confirm GitHub Merge Gate &amp; Safety Invariants
                </h2>
                <p className="mt-1 mb-0 text-[13.5px] text-[var(--text-muted)]">
                  Review the four authority checks enforced before any agent pull request can be
                  squash-merged into your repository.
                </p>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                {[
                  {
                    key: "ciRequired" as const,
                    icon: CheckCircle2,
                    title: "Green GitHub CI Required",
                    desc: "Approve & Merge stays locked until github_ci_state === 'success'.",
                  },
                  {
                    key: "leaseStrict" as const,
                    icon: FileLock2,
                    title: "Strict File Lease Coverage",
                    desc: "Any file edited outside an active TTL lease triggers a violation block.",
                  },
                  {
                    key: "shaPinned" as const,
                    icon: GitMerge,
                    title: "Head SHA Pinned Squash Merge",
                    desc: "Final approval binds to the exact reviewed commit SHA so race pushes fail.",
                  },
                  {
                    key: "noSelfApproval" as const,
                    icon: ShieldCheck,
                    title: "Mandatory No-Self-Approval",
                    desc: "Artifact creators cannot approve their own PRs at the Durable Object layer.",
                  },
                ].map((item) => {
                  const Icon = item.icon;
                  const checked = policyChecks[item.key];
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() =>
                        setPolicyChecks((prev) => ({ ...prev, [item.key]: !prev[item.key] }))
                      }
                      className={`flex items-start gap-3 rounded-xl border p-4 text-left transition-colors ${
                        checked
                          ? "border-[var(--status-success-border)] bg-[var(--status-success-bg)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
                      }`}
                    >
                      <Icon className="mt-0.5 h-5 w-5 shrink-0 text-[var(--status-success)]" />
                      <div>
                        <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                          {item.title}
                        </div>
                        <div className="mt-1 text-[12px] leading-relaxed text-[var(--text-muted)]">
                          {item.desc}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] pt-4">
                <button
                  type="button"
                  onClick={() => setStep(3)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)] px-4 py-2 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  Back
                </button>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void navigate("/admin")}
                    className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)] px-4 py-2.5 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    Open Admin Center
                  </button>
                  <button
                    type="button"
                    data-testid="finish-onboarding-btn"
                    onClick={() =>
                      void navigate(targetRoomId ? `/rooms/${targetRoomId}` : "/", {
                        replace: true,
                      })
                    }
                    style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                    className="inline-flex items-center gap-2 rounded-lg px-5 py-2.5 text-[13.5px] font-semibold hover:opacity-90"
                  >
                    <Rocket className="h-4 w-4" />
                    Launch Control Room
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
