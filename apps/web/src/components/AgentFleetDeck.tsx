import { CooldownPanel } from "./RecoveryPanels";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  Cpu,
  FolderLock,
  Layers,
  ShieldCheck,
  Sparkles,
  UserPlus,
  X,
} from "lucide-react";
import { useState } from "react";
import { getEmployee, type EmployeeSummary, type LeaseItem } from "../api";
import {
  AGENT_BRAND_LIST,
  resolveAgentBrand,
  type AgentBrandId,
  type AgentCategory,
} from "../lib/agent-brands";
import { AgentBrandLogo } from "./ui/AgentLogos";
import { AgentAvatar, RuntimeBadge, StatusPill } from "./ui/Primitives";

interface AgentFleetDeckProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgId: string;
  employees: readonly EmployeeSummary[];
  leases: readonly LeaseItem[];
  onInviteWithPreset: (preset: AgentBrandId, employeeId?: string) => void;
}

export function AgentFleetDeck({
  open,
  onOpenChange,
  orgId,
  employees,
  leases,
  onInviteWithPreset,
}: AgentFleetDeckProps) {
  const [filterCategory, setFilterCategory] = useState<"all" | AgentCategory>("all");
  const [inspectedEmployeeId, setInspectedEmployeeId] = useState<string | null>(
    employees[0]?.id ?? null,
  );

  const employeeDetailQuery = useQuery({
    queryKey: ["employee-detail", orgId, inspectedEmployeeId],
    queryFn: () => getEmployee(orgId, inspectedEmployeeId!),
    enabled: Boolean(open && inspectedEmployeeId),
    refetchInterval: open ? 5000 : false,
  });

  const activeLeases = leases.filter((l) => l.status.toLowerCase() !== "released");
  const filteredCatalog = AGENT_BRAND_LIST.filter(
    (b) => filterCategory === "all" || b.category === filterCategory,
  );

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/65 backdrop-blur-[1px]" />
        <Dialog.Content
          aria-label="Agent Fleet & Runtime Matrix"
          data-testid="agent-fleet-deck"
          style={{ boxShadow: "var(--shadow-modal)" }}
          className="fixed top-1/2 left-1/2 z-50 flex max-h-[88vh] w-[min(95vw,980px)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)]"
        >
          {/* Header */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-6 py-4">
            <div className="flex items-center gap-3">
              <span
                style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
                className="flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--accent-border)]"
              >
                <Cpu className="h-4.5 w-4.5" />
              </span>
              <div>
                <Dialog.Title className="m-0 text-[16px] font-semibold tracking-tight text-[var(--text-primary)]">
                  Agent Fleet &amp; Runtime Architecture
                </Dialog.Title>
                <Dialog.Description className="m-0 text-[12px] text-[var(--text-muted)]">
                  Supported coding agents, autonomous runtime adapters (MUSE_BROWSER, CUE, A2A, API,
                  BROWSER), and active organization roster.
                </Dialog.Description>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <div className="flex items-center rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] p-0.5 text-[12px]">
                {(
                  [
                    ["all", "All (10)"],
                    ["coding", "Coding CLI"],
                    ["autonomous", "Autonomous (Muse / CUE / Dots / GrokBot)"],
                    ["protocol", "Protocol"],
                  ] as const
                ).map(([cat, label]) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setFilterCategory(cat)}
                    className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                      filterCategory === cat
                        ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="Close fleet deck"
                  className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </Dialog.Close>
            </div>
          </div>

          {/* Body */}
          <div className="grid min-h-0 flex-1 divide-y divide-[var(--border-subtle)] overflow-y-auto lg:grid-cols-[1.35fr_0.85fr] lg:divide-x lg:divide-y-0">
            {/* Left: Canonical Agent Ecosystem Catalog */}
            <div className="space-y-4 overflow-y-auto p-5">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Supported Agent Runtimes &amp; Adapters
                </span>
                <span className="font-mono text-[11px] text-[var(--text-subtle)]">
                  packages/domain/src/runtime.ts
                </span>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                {filteredCatalog.map((brand) => (
                  <div
                    key={brand.id}
                    className="group flex flex-col justify-between rounded-xl border border-[var(--border-default)] bg-[var(--bg-canvas)] p-3.5 transition-all hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]/50"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2.5">
                          <AgentBrandLogo brand={brand} size={34} />
                          <div>
                            <div className="flex items-center gap-1.5">
                              <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                                {brand.name}
                              </span>
                            </div>
                            <div className="text-[11px] text-[var(--text-muted)]">
                              {brand.vendor}
                            </div>
                          </div>
                        </div>
                        <RuntimeBadge brand={brand} />
                      </div>

                      <p className="mt-2.5 mb-0 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                        {brand.tagline}
                      </p>
                    </div>

                    <div className="mt-3 flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                      <div className="flex flex-wrap gap-1">
                        {brand.capabilities.map((cap) => (
                          <span
                            key={cap}
                            className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]"
                          >
                            {cap}
                          </span>
                        ))}
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          onOpenChange(false);
                          onInviteWithPreset(brand.id);
                        }}
                        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                      >
                        <UserPlus className="h-3 w-3" />
                        Bind
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Right: Organization Roster & Authority Inspector */}
            <div className="flex flex-col space-y-4 overflow-y-auto bg-[var(--bg-sidebar)] p-5">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Organization Agent Roster ({employees.length})
                </span>
                <StatusPill tone="accent">
                  <Layers className="h-3 w-3" />
                  {activeLeases.length} active leases
                </StatusPill>
              </div>

              <div className="space-y-1.5">
                {employees.map((emp) => {
                  const brand = resolveAgentBrand(emp.display_name, emp.id);
                  const empLeases = activeLeases.filter((l) => l.employee_id === emp.id);
                  const selected = inspectedEmployeeId === emp.id;

                  return (
                    <button
                      key={emp.id}
                      type="button"
                      onClick={() => setInspectedEmployeeId(emp.id)}
                      className={`flex w-full items-center justify-between gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors ${
                        selected
                          ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-default)]"
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <AgentAvatar
                          employeeId={emp.id}
                          name={emp.display_name}
                          size="md"
                          showOnlineRing={emp.online}
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                              {emp.display_name}
                            </span>
                            <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                              ({brand.shortName})
                            </span>
                          </div>
                          <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
                            <span className="font-mono">{emp.id.slice(0, 12)}</span>
                            <span>·</span>
                            <span>
                              {empLeases.length} {empLeases.length === 1 ? "lease" : "leases"}
                            </span>
                          </div>
                        </div>
                      </div>
                      <RuntimeBadge brand={brand} />
                    </button>
                  );
                })}
              </div>

              {/* Live RBAC & Scope Inspector from getEmployee() */}
              {inspectedEmployeeId && (
                <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-4">
                  {employeeDetailQuery.isLoading ? (
                    <div className="space-y-2">
                      <div className="skeleton h-4 w-36" />
                      <div className="skeleton h-12 w-full" />
                    </div>
                  ) : employeeDetailQuery.data ? (
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                            {employeeDetailQuery.data.display_name}
                          </div>
                          <div className="font-mono text-[11px] text-[var(--text-muted)]">
                            {employeeDetailQuery.data.id}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            const brand = resolveAgentBrand(
                              employeeDetailQuery.data.display_name,
                              employeeDetailQuery.data.id,
                            );
                            onOpenChange(false);
                            onInviteWithPreset(brand.id, employeeDetailQuery.data.id);
                          }}
                          style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                          className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11.5px] font-semibold hover:opacity-90"
                        >
                          <Sparkles className="h-3 w-3" />
                          Issue join code
                        </button>
                      </div>

                      <div>
                        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                          <ShieldCheck className="h-3.5 w-3.5 text-[var(--status-success-fg)]" />
                          Assigned Roles
                        </div>
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          <CooldownPanel org={orgId} employee={employeeDetailQuery.data} />
                          {employeeDetailQuery.data.roles.length === 0 ? (
                            <span className="text-[11.5px] text-[var(--text-subtle)]">
                              No roles assigned
                            </span>
                          ) : (
                            employeeDetailQuery.data.roles.map((r) => (
                              <StatusPill key={r.id} tone="accent">
                                {r.name} ({r.code})
                              </StatusPill>
                            ))
                          )}
                        </div>
                      </div>

                      <div>
                        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                          <Activity className="h-3.5 w-3.5 text-[var(--accent)]" />
                          Authorized Policy Scopes ({employeeDetailQuery.data.permissions.length})
                        </div>
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          {employeeDetailQuery.data.permissions.map((perm) => (
                            <code
                              key={perm}
                              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]"
                            >
                              {perm}
                            </code>
                          ))}
                        </div>
                      </div>

                      <div>
                        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                          <FolderLock className="h-3.5 w-3.5 text-[var(--status-warning-fg)]" />
                          Active Path Leases
                        </div>
                        <div className="mt-1.5 space-y-1">
                          {activeLeases
                            .filter((l) => l.employee_id === employeeDetailQuery.data.id)
                            .flatMap((l) => l.paths)
                            .map((p) => (
                              <code
                                key={p}
                                className="block truncate rounded bg-[var(--bg-canvas)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)]"
                              >
                                {p}
                              </code>
                            ))}
                          {activeLeases.filter((l) => l.employee_id === employeeDetailQuery.data.id)
                            .length === 0 && (
                            <span className="text-[11.5px] text-[var(--text-subtle)]">
                              No active file leases held right now.
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
