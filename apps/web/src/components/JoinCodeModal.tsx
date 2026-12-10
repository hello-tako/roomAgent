import * as Dialog from "@radix-ui/react-dialog";
import { useQuery } from "@tanstack/react-query";
import {
  Box,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Loader2,
  RefreshCw,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  addRoomMember,
  getEmployee,
  getRoom,
  issueJoinCode,
  listEmployees,
  type EmployeeSummary,
} from "../api";
import { buildJoinSnippet, getJoinCountdown, type AgentPresetId } from "../lib/join-countdown";
import { useToast } from "../lib/toast";
import { joinScopes } from "../permissions";
import { ErrorBanner } from "./ui/Primitives";

interface JoinCodeModalProps {
  orgId: string;
  roomId: string | null;
  roomName?: string;
  employees: EmployeeSummary[];
  onClose: () => void;
  onMemberAdded?: () => void;
}

const AGENT_PRESETS: ReadonlyArray<{
  id: AgentPresetId;
  label: string;
  accent: string;
  soft: string;
  badge: string;
}> = [
  {
    id: "claude",
    label: "Claude Code",
    accent: "#d97745",
    soft: "rgba(217, 119, 69, 0.16)",
    badge: "CL",
  },
  {
    id: "codex",
    label: "Codex",
    accent: "#14b8a6",
    soft: "rgba(20, 184, 166, 0.16)",
    badge: "CX",
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    accent: "#3b82f6",
    soft: "rgba(59, 130, 246, 0.16)",
    badge: "GM",
  },
  {
    id: "custom",
    label: "Custom MCP",
    accent: "#7c5cff",
    soft: "rgba(124, 92, 255, 0.16)",
    badge: "MCP",
  },
];

function mcpEndpointUrl(): string {
  if (window.location.port === "5173") {
    return "http://127.0.0.1:8787/mcp";
  }
  return `${window.location.origin}/mcp`;
}

export function JoinCodeModal({
  orgId,
  roomId,
  roomName,
  employees,
  onClose,
  onMemberAdded,
}: JoinCodeModalProps) {
  const { pushToast } = useToast();
  const activeEmployees = useMemo(
    () => employees.filter((emp) => emp.status === "active"),
    [employees],
  );
  const [preset, setPreset] = useState<AgentPresetId>("claude");
  const [employeeId, setEmployeeId] = useState(activeEmployees[0]?.id ?? "");
  const [addToRoom, setAddToRoom] = useState(Boolean(roomId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<{
    code: string;
    expiresAt: string;
    displayName: string;
    targetEmployeeId: string;
  } | null>(null);
  const [copied, setCopied] = useState<"code" | "snippet" | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const baselineOnlineRef = useRef<Set<string>>(new Set());

  // Tick every second while join code is displayed
  useEffect(() => {
    if (!issued) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [issued]);

  // Step 3: Poll employees + room presence to detect newly joined agent
  const pollEmployeesQuery = useQuery({
    queryKey: ["join-watch-employees", orgId],
    queryFn: () => listEmployees(orgId),
    enabled: Boolean(issued),
    refetchInterval: 3_000,
  });

  const pollRoomQuery = useQuery({
    queryKey: ["join-watch-room", orgId, roomId],
    queryFn: () => getRoom(orgId, roomId!),
    enabled: Boolean(issued && roomId),
    refetchInterval: 3_000,
  });

  const agentJoined = useMemo(() => {
    if (!issued) return false;
    const empOnlineNow = (pollEmployeesQuery.data?.items ?? []).some(
      (emp) =>
        emp.online &&
        (emp.id === issued.targetEmployeeId
          ? !baselineOnlineRef.current.has(emp.id)
          : !baselineOnlineRef.current.has(emp.id)),
    );
    const roomOnlineNow = (pollRoomQuery.data?.presence ?? []).some(
      (p) => p.state === "online" && !baselineOnlineRef.current.has(p.employee_id),
    );
    return empOnlineNow || roomOnlineNow;
  }, [issued, pollEmployeesQuery.data?.items, pollRoomQuery.data?.presence]);

  async function handleGenerate() {
    if (!employeeId) return;
    setBusy(true);
    setError(null);
    try {
      // Snapshot currently online employees before issuing code
      baselineOnlineRef.current = new Set(
        employees.filter((emp) => emp.online).map((emp) => emp.id),
      );
      const detail = await getEmployee(orgId, employeeId);
      if (addToRoom && roomId) {
        await addRoomMember(orgId, roomId, employeeId);
        onMemberAdded?.();
      }
      const scopes = joinScopes(detail.permissions);
      const result = await issueJoinCode(orgId, employeeId, scopes, 600);
      setIssued({
        code: result.code,
        expiresAt: result.expires_at,
        displayName: detail.display_name,
        targetEmployeeId: employeeId,
      });
      pushToast({ tone: "success", title: "One-time join code created" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not issue join code.");
    } finally {
      setBusy(false);
    }
  }

  async function copyText(kind: "code" | "snippet", text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      pushToast({
        tone: "info",
        title: kind === "code" ? "Join code copied" : "Command copied to clipboard",
      });
      window.setTimeout(() => setCopied(null), 1800);
    } catch {
      setCopied(null);
    }
  }

  const mcpUrl = mcpEndpointUrl();
  const countdown = issued ? getJoinCountdown(issued.expiresAt, nowMs) : null;
  const snippet = issued
    ? buildJoinSnippet(preset, mcpUrl, issued.code, issued.displayName)
    : buildJoinSnippet(
        preset,
        mcpUrl,
        "••••-••••",
        activeEmployees.find((e) => e.id === employeeId)?.display_name ?? `${preset}-1`,
      );
  const currentStep = !issued ? 1 : agentJoined ? 3 : 2;

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 backdrop-blur-[1px]" />
        <Dialog.Content
          aria-label="Generate join code"
          style={{ boxShadow: "var(--shadow-modal)" }}
          className="fixed top-1/2 left-1/2 z-50 max-h-[90vh] w-[min(94vw,640px)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-6"
        >
          {/* Header */}
          <div className="flex items-start justify-between gap-3">
            <div>
              <Dialog.Title className="m-0 text-[18px] font-semibold tracking-tight text-[var(--text-primary)]">
                Invite an agent{roomName ? ` to #${roomName}` : ""}
              </Dialog.Title>
              <Dialog.Description className="mt-1 text-[12.5px] text-[var(--text-muted)]">
                Generate a single-use join code. Shown once in memory and never saved to browser
                storage.
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close"
                className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </Dialog.Close>
          </div>

          {/* 3-step horizontal stepper matching Mockup #5 */}
          <ol className="mt-5 mb-0 flex list-none items-center gap-2 p-0 text-[12.5px]">
            {(
              [
                [1, "Choose agent"],
                [2, "Copy command"],
                [3, "Wait for join"],
              ] as const
            ).map(([stepNum, label], idx) => {
              const active = currentStep === stepNum;
              const completed = currentStep > stepNum;
              return (
                <li key={stepNum} className="flex flex-1 items-center gap-2">
                  <span
                    style={
                      active || completed
                        ? { backgroundColor: "var(--accent)", color: "var(--accent-fg)" }
                        : undefined
                    }
                    className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11.5px] font-semibold ${
                      active || completed
                        ? ""
                        : "border border-[var(--border-default)] text-[var(--text-muted)]"
                    }`}
                  >
                    {completed ? <Check className="h-3.5 w-3.5" /> : stepNum}
                  </span>
                  <span
                    className={`truncate font-medium ${
                      active ? "text-[var(--text-primary)]" : "text-[var(--text-muted)]"
                    }`}
                  >
                    {label}
                  </span>
                  {idx < 2 && (
                    <span className="hidden h-px flex-1 bg-[var(--border-subtle)] sm:block" />
                  )}
                </li>
              );
            })}
          </ol>

          {/* 4-card agent preset selector */}
          <div className="mt-5 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            {AGENT_PRESETS.map((item) => {
              const selected = preset === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setPreset(item.id)}
                  style={
                    selected
                      ? {
                          borderColor: "var(--accent)",
                          boxShadow: "0 0 0 1px var(--accent)",
                        }
                      : undefined
                  }
                  className="flex flex-col items-center justify-center gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-3.5 text-center transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <span
                    style={{ backgroundColor: item.soft, color: item.accent }}
                    className="flex h-9 w-9 items-center justify-center rounded-lg font-mono text-[12px] font-bold"
                  >
                    {item.id === "gemini" ? (
                      <Sparkles className="h-4 w-4" />
                    ) : item.id === "custom" ? (
                      <Box className="h-4 w-4" />
                    ) : (
                      item.badge
                    )}
                  </span>
                  <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                    {item.label}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Step 1: Select employee identity & generate code */}
          {!issued ? (
            <div className="mt-5 space-y-3.5">
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="text-[12px] font-medium text-[var(--text-secondary)]">
                    Agent employee
                  </span>
                  <select
                    value={employeeId}
                    onChange={(e) => setEmployeeId(e.target.value)}
                    aria-label="Agent employee"
                    className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-2 text-[13px] text-[var(--text-primary)]"
                  >
                    {activeEmployees.map((emp) => (
                      <option key={emp.id} value={emp.id}>
                        {emp.display_name} ({emp.id.slice(0, 10)})
                      </option>
                    ))}
                  </select>
                </label>

                {roomId && (
                  <label className="flex items-end pb-2">
                    <span className="flex cursor-pointer items-center gap-2 text-[12.5px] text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        checked={addToRoom}
                        onChange={(e) => setAddToRoom(e.target.checked)}
                        className="h-4 w-4 accent-[var(--accent)]"
                      />
                      Add agent to current room
                    </span>
                  </label>
                )}
              </div>

              {/* Preview terminal before generating */}
              <div className="overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-code)]">
                <div className="flex items-center justify-between border-b border-white/10 px-3.5 py-2 text-[11.5px] text-[#94a3b8]">
                  <span className="inline-flex items-center gap-1.5 font-mono">
                    <Terminal className="h-3.5 w-3.5" />
                    Preview command
                  </span>
                  <span>Generate code to unlock</span>
                </div>
                <pre className="m-0 overflow-x-auto px-3.5 py-3 font-mono text-[12px] leading-relaxed text-[#cbd5e1]">
                  {snippet}
                </pre>
              </div>

              {error && <ErrorBanner message={error} />}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-3.5 py-2 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={busy || !employeeId}
                  onClick={() => void handleGenerate()}
                  style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                  className="rounded-md px-4 py-2 text-[13px] font-semibold hover:opacity-90 disabled:opacity-50"
                >
                  {busy ? "Generating…" : "Create one-time join code"}
                </button>
              </div>
            </div>
          ) : (
            <div className="mt-5 space-y-4">
              {/* One-time code display row */}
              <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] p-3">
                <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
                  <span>One-time join code for {issued.displayName} (shown once)</span>
                  <button
                    type="button"
                    onClick={() => void copyText("code", issued.code)}
                    className="inline-flex items-center gap-1 rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    {copied === "code" ? (
                      <>
                        <Check className="h-3 w-3 text-[var(--status-success-fg)]" />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        Copy code
                      </>
                    )}
                  </button>
                </div>
                <code
                  data-testid="join-code-value"
                  className="mt-1.5 block break-all font-mono text-[12px] text-[var(--text-primary)]"
                >
                  {issued.code}
                </code>
              </div>

              {/* Embedded dark terminal command block */}
              <div className="relative">
                <div className="overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-code)]">
                  <div className="flex items-center justify-between border-b border-white/10 px-3.5 py-2 text-[11.5px] text-[#94a3b8]">
                    <span className="inline-flex items-center gap-1.5 font-mono">
                      <Terminal className="h-3.5 w-3.5" />
                      {preset === "custom" ? "MCP JSON config" : "Terminal"}
                    </span>
                    <button
                      type="button"
                      onClick={() => void copyText("snippet", snippet)}
                      className="inline-flex items-center gap-1 rounded border border-white/15 bg-white/5 px-2.5 py-0.5 text-[11.5px] font-medium text-white hover:bg-white/10"
                    >
                      {copied === "snippet" ? (
                        <>
                          <Check className="h-3 w-3 text-[#4ade80]" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" />
                          Copy
                        </>
                      )}
                    </button>
                  </div>
                  <pre
                    data-testid="mcp-config-snippet"
                    className="m-0 overflow-x-auto px-3.5 py-3.5 pb-5 font-mono text-[12px] leading-relaxed text-[#f1f5f9]"
                  >
                    {snippet}
                  </pre>
                </div>

                {/* Centered TTL Countdown pill matching Mockup #5 */}
                {countdown && (
                  <div className="-mt-3 flex justify-center">
                    <span
                      data-testid="join-code-countdown"
                      style={{
                        backgroundColor: countdown.expired
                          ? "var(--status-danger-bg)"
                          : "var(--status-warning-bg)",
                        borderColor: countdown.expired
                          ? "var(--status-danger-border)"
                          : "var(--status-warning-border)",
                        color: countdown.expired
                          ? "var(--status-danger-fg)"
                          : "var(--status-warning-fg)",
                      }}
                      className="inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-mono text-[11.5px] font-semibold shadow-sm"
                    >
                      <Clock className="h-3 w-3" />
                      {countdown.expired
                        ? "Code expired"
                        : `Code expires in ${countdown.formatted}`}
                    </span>
                  </div>
                )}
              </div>

              {/* Regenerate button when expired */}
              {countdown?.expired && (
                <div className="flex justify-center">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleGenerate()}
                    style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                    className="inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-[12.5px] font-semibold hover:opacity-90"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Tạo mã mới
                  </button>
                </div>
              )}

              {/* Step 3: Live waiting / success status */}
              {agentJoined ? (
                <div
                  data-testid="join-agent-success"
                  style={{
                    backgroundColor: "var(--status-success-bg)",
                    borderColor: "var(--status-success-border)",
                    color: "var(--status-success-fg)",
                  }}
                  className="flex items-center justify-center gap-2 rounded-xl border px-4 py-3 text-[13px] font-semibold"
                >
                  <CheckCircle2 className="h-4 w-4" />
                  Success! Agent connected to the room.
                </div>
              ) : (
                <div className="flex items-center justify-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4 py-3 text-[13px] text-[var(--text-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                  <span>Waiting for agent to join…</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-4 py-1.5 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  Done
                </button>
              </div>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
