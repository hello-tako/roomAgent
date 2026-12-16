import { AlertTriangle, CheckCircle2, KeyRound, Link2, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { allItems, ApiError, listEmployees } from "../api/kumiro";
import { getHuman, getStoredSession } from "../api/session";
import { KumiroWordmark } from "../shared/brand";
import { BRAND_URLS, CONSOLE_URL, V7_UI } from "../shared/constants";
import { ConvergenceRoomIcon, ProtocolMcpIcon, ZeroTrustHitlIcon } from "../shared/kumiro-icons";
import { Badge } from "../shared/ui";

const API_URL = BRAND_URLS.API_URL;

type TargetRoomInfo = {
  id: string;
  org_id: string;
  name: string;
};

type ClientLookupState =
  | { status: "loading" }
  | {
      status: "verified";
      clientName: string;
      oneClickEnabled: boolean;
      targetRoom: TargetRoomInfo | null;
    }
  | { status: "invalid"; message: string };

function readCsrfCookie(): string {
  if (typeof document === "undefined" || !document.cookie) return "";
  for (const rawPart of document.cookie.split(";")) {
    const part = rawPart.trim();
    if (part.startsWith("__Host-kumiro_csrf=") || part.startsWith("kumiro_csrf=")) {
      const eq = part.indexOf("=");
      if (eq > 0) {
        try {
          return decodeURIComponent(part.slice(eq + 1).trim());
        } catch {
          return "";
        }
      }
    }
  }
  return "";
}

async function loadConsentEmployees(orgId: string, signal: AbortSignal) {
  const employees = await allItems((after) => listEmployees(orgId, after), signal);
  const selected = !V7_UI || employees.length === 1 ? (employees[0]?.id ?? "") : "";
  return { employees, selected };
}

export function McpOAuthConsentPage() {
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const codeChallenge = params.get("code_challenge") ?? "";
  const codeChallengeMethod = params.get("code_challenge_method") ?? "";
  const state = params.get("state") ?? "";
  const roomId = params.get("room_id")?.trim() ?? "";
  const rawScope = params.get("scope") ?? "room.read room.message.send";
  const scopes = rawScope
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const [clientLookup, setClientLookup] = useState<ClientLookupState>({ status: "loading" });
  const [employeeId, setEmployeeId] = useState("");
  const [employees, setEmployees] = useState<Array<{ id: string; display_name: string }>>([]);
  const [listStatus, setListStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, retry] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const session = getStoredSession();
  const [startedSignedIn] = useState(!!session);
  const returnTarget = `${location.pathname}${location.search}`;

  useEffect(() => {
    if (!session) {
      const reason = startedSignedIn ? "reason=expired&" : "";
      void navigate(`${CONSOLE_URL}/login?${reason}next=${encodeURIComponent(returnTarget)}`, {
        replace: true,
      });
    }
  }, [session, startedSignedIn, navigate, returnTarget]);

  useEffect(() => {
    if (!session) return;
    if (!clientId || !redirectUri) {
      setClientLookup({
        status: "invalid",
        message: "Missing MCP client verification parameters.",
      });
      return;
    }
    let active = true;
    setClientLookup({ status: "loading" });
    const infoQuery =
      `client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}` +
      (roomId
        ? `&room_id=${encodeURIComponent(roomId)}&org_id=${encodeURIComponent(session.orgId)}`
        : "");
    const infoRequest = roomId
      ? fetch(`${API_URL}/oauth/mcp/client-info?${infoQuery}`, {
          credentials: "include",
          headers: session.token ? { authorization: `Bearer ${session.token}` } : undefined,
        })
      : fetch(`${API_URL}/oauth/mcp/client-info?${infoQuery}`);
    infoRequest
      .then(async (r) => {
        if (!r.ok) return null;
        return (await r.json()) as {
          client_name?: unknown;
          oneclick_connect_enabled?: unknown;
          target_room?: {
            id?: unknown;
            org_id?: unknown;
            name?: unknown;
          } | null;
        } | null;
      })
      .then((data) => {
        if (!active) return;
        const verifiedName = typeof data?.client_name === "string" ? data.client_name.trim() : "";
        if (verifiedName) {
          const rawRoom = data?.target_room;
          const targetRoom: TargetRoomInfo | null =
            rawRoom &&
            typeof rawRoom === "object" &&
            typeof rawRoom.id === "string" &&
            typeof rawRoom.org_id === "string" &&
            typeof rawRoom.name === "string" &&
            rawRoom.name.trim().length > 0
              ? {
                  id: rawRoom.id,
                  org_id: rawRoom.org_id,
                  name: rawRoom.name.trim(),
                }
              : null;
          const oneClickEnabled = data?.oneclick_connect_enabled === true || targetRoom !== null;
          setClientLookup({
            status: "verified",
            clientName: verifiedName,
            oneClickEnabled,
            targetRoom,
          });
        } else {
          setClientLookup({
            status: "invalid",
            message: "Unable to verify MCP client identity with the server.",
          });
        }
      })
      .catch(() => {
        if (!active) return;
        setClientLookup({
          status: "invalid",
          message: "Network error while verifying MCP client identity.",
        });
      });
    return () => {
      active = false;
    };
  }, [session?.orgId, session?.token, clientId, redirectUri, roomId]);

  useEffect(() => {
    if (!session) return;
    const controller = new AbortController();
    const { signal } = controller;
    setEmployees([]);
    setEmployeeId("");
    setListStatus("loading");
    void loadConsentEmployees(session.orgId, signal)
      .then(({ employees, selected }) => {
        if (signal.aborted) return;
        setEmployees(employees);
        setEmployeeId(selected);
        setListStatus("ready");
      })
      .catch((err: unknown) => {
        if (signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          void navigate(
            `${CONSOLE_URL}/login?reason=expired&next=${encodeURIComponent(returnTarget)}`,
            { replace: true },
          );
          return;
        }
        setListStatus("failed");
      });
    return () => controller.abort();
  }, [session, navigate, returnTarget, attempt]);

  const oneClickEnabled = clientLookup.status === "verified" && clientLookup.oneClickEnabled;
  const targetRoom = clientLookup.status === "verified" ? clientLookup.targetRoom : null;

  useEffect(() => {
    if (oneClickEnabled && listStatus === "ready" && employees.length === 0 && !employeeId) {
      setEmployeeId("auto");
    }
  }, [oneClickEnabled, listStatus, employees.length, employeeId]);

  if (!session) {
    return (
      <div className="k-mesh-bg relative flex min-h-screen items-center justify-center overflow-x-clip bg-[var(--k-bg)] px-4 py-12">
        <div
          aria-hidden="true"
          className="k-grid-bg pointer-events-none absolute inset-0 opacity-65"
        />
        <div className="relative z-10 flex items-center gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] px-6 py-5 text-[13.5px] text-[var(--k-text-secondary)] shadow-[var(--k-shadow-card)]">
          <Loader2 className="h-4 w-4 animate-spin text-[var(--k-accent)]" />
          <span>Redirecting to sign in...</span>
        </div>
      </div>
    );
  }

  async function submitDecision(decision: "approve" | "deny") {
    if (!session) {
      void navigate(`${CONSOLE_URL}/login?next=${encodeURIComponent(returnTarget)}`, {
        replace: true,
      });
      return;
    }
    if (clientLookup.status !== "verified") {
      setError("Client identity has not been verified by the server.");
      return;
    }
    if (decision === "approve" && !employeeId) {
      setError("Select an AI employee to bind this MCP client.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const csrfToken = readCsrfCookie();
      const res = await fetch(`${API_URL}/oauth/mcp/consent`, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          ...(session.token ? { authorization: `Bearer ${session.token}` } : {}),
          ...(csrfToken ? { "x-csrf-token": csrfToken } : {}),
        },
        body: JSON.stringify({
          decision,
          client_id: clientId,
          org_id: session.orgId,
          employee_id: employeeId,
          auto_create_employee: employeeId === "auto",
          ...(targetRoom ? { room_id: targetRoom.id } : {}),
          redirect_uri: redirectUri,
          code_challenge: codeChallenge,
          code_challenge_method: codeChallengeMethod || "S256",
          ...(state ? { state } : {}),
          scope: rawScope,
          scopes,
        }),
      });
      if (res.status === 401) {
        void navigate(
          `${CONSOLE_URL}/login?reason=expired&next=${encodeURIComponent(returnTarget)}`,
          { replace: true },
        );
        return;
      }
      const json = (await res.json()) as {
        redirect_url?: string;
        error_description?: string;
        error?: string | { message?: string; code?: string };
      };
      if (!res.ok || !json.redirect_url) {
        const fallbackErr =
          typeof json.error === "string"
            ? json.error
            : json.error?.message || json.error?.code || "Authorization request failed.";
        setError(json.error_description || fallbackErr);
        return;
      }
      window.location.assign(json.redirect_url);
    } catch {
      setError("Network error while submitting authorization.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="k-mesh-bg relative flex min-h-screen flex-col items-center justify-center overflow-x-clip bg-[var(--k-bg)] px-4 py-10">
      <div
        aria-hidden="true"
        className="k-grid-bg pointer-events-none absolute inset-0 opacity-70"
      />

      <div className="relative z-10 w-full max-w-[520px] space-y-5">
        <div className="flex items-center justify-between gap-3 px-1">
          <KumiroWordmark size={26} />
          <Badge tone="accent">PKCE S256</Badge>
        </div>

        <div className="overflow-hidden rounded-[24px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-modal)]">
          <div
            aria-hidden="true"
            className="h-1 w-full bg-[linear-gradient(90deg,var(--k-accent),var(--k-cyan-prism),var(--k-violet))]"
          />

          <div className="p-6 sm:p-7">
            {/* Verified Client Header */}
            <div className="flex items-start gap-3.5">
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
                <ZeroTrustHitlIcon size={22} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-[20px] leading-tight font-semibold tracking-[-0.025em] text-[var(--k-text)]">
                    Authorize MCP Client
                  </h1>
                  {clientLookup.status === "verified" && <Badge tone="success">Verified</Badge>}
                </div>
                <p className="mt-1.5 text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
                  {clientLookup.status === "loading" ? (
                    "Verifying MCP client..."
                  ) : clientLookup.status === "verified" ? (
                    <>
                      <strong className="font-semibold text-[var(--k-text)]">
                        {clientLookup.clientName}
                      </strong>{" "}
                      is requesting access to your Kumiro workspace over MCP OAuth 2.1 (PKCE S256).
                    </>
                  ) : (
                    <span className="text-[var(--k-danger)]">{clientLookup.message}</span>
                  )}
                </p>
              </div>
            </div>

            {targetRoom && (
              <div
                data-testid="oauth-target-room-callout"
                className="mt-5 flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-4 py-3 text-[12.5px]"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <ConvergenceRoomIcon size={17} className="text-[var(--k-accent)]" />
                  <span className="truncate font-medium text-[var(--k-text)]">
                    Auto-join room:{" "}
                    <strong
                      translate="no"
                      className="notranslate font-semibold text-[var(--k-accent)]"
                    >
                      #{targetRoom.name}
                    </strong>
                  </span>
                </div>
                <Badge tone="accent">1-Click Entry</Badge>
              </div>
            )}

            {/* Structured Permissions & Redirect Details */}
            <div className="mt-5 space-y-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 text-[12.5px]">
              <div className="flex items-start gap-2.5">
                <Link2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--k-text-muted)]" />
                <div className="min-w-0 flex-1 break-all">
                  <span className="font-mono text-[11px] uppercase tracking-wider text-[var(--k-text-muted)]">
                    Redirect URI
                  </span>
                  <div
                    translate="no"
                    className="notranslate mt-0.5 font-mono text-[12px] text-[var(--k-text)]"
                  >
                    {redirectUri || "—"}
                  </div>
                </div>
              </div>

              <div className="border-t border-[var(--k-border)] pt-3">
                <div className="mb-2 flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-[var(--k-text-muted)]">
                  <ProtocolMcpIcon size={13} className="text-[var(--k-accent)]" />
                  <span>Requested Scopes</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {scopes.length > 0 ? (
                    scopes.map((s) => (
                      <Badge key={s} tone="accent">
                        <span translate="no" className="notranslate">
                          {s}
                        </span>
                      </Badge>
                    ))
                  ) : (
                    <span className="text-[var(--k-text-secondary)]">Invalid scope request</span>
                  )}
                </div>
              </div>
            </div>

            {/* Binding Selector */}
            <div className="mt-5">
              {listStatus === "loading" && (
                <p
                  role="status"
                  className="flex items-center gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3.5 py-3 text-[13px] text-[var(--k-text-secondary)]"
                >
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--k-accent)]" />
                  Loading AI employees…
                </p>
              )}
              {listStatus === "failed" && (
                <p
                  role="alert"
                  className="flex items-center justify-between gap-3 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-3 text-[13px] text-[var(--k-danger)]"
                >
                  <span className="inline-flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    Could not load all AI employees.
                  </span>
                  <button
                    type="button"
                    className="shrink-0 font-semibold underline"
                    onClick={() => retry((n) => n + 1)}
                  >
                    Retry
                  </button>
                </p>
              )}
              {listStatus === "ready" && !employees.length && !oneClickEnabled && (
                <p
                  role="status"
                  className="rounded-xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] px-3.5 py-3 text-[13px] text-[var(--k-warning)]"
                >
                  No AI employees found. Add an agent before authorizing this client.
                </p>
              )}
              {(employees.length > 0 || (listStatus === "ready" && oneClickEnabled)) && (
                <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                  AI Employee
                  <select
                    value={employeeId}
                    onChange={(e) => setEmployeeId(e.target.value)}
                    className="mt-1.5 min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none transition-colors focus:border-[var(--k-focus-ring)] focus:bg-[var(--k-surface)]"
                  >
                    {V7_UI && (
                      <option value="" disabled>
                        Select an agent
                      </option>
                    )}
                    {employees.map((emp) => (
                      <option key={emp.id} value={emp.id} translate="no" className="notranslate">
                        {emp.display_name} (
                        {emp.id.length > 14 ? `${emp.id.slice(0, 12)}…` : emp.id})
                      </option>
                    ))}
                    {oneClickEnabled && (
                      <option value="auto">
                        Auto-create dedicated AI Employee
                        {clientLookup.status === "verified" ? ` (${clientLookup.clientName})` : ""}
                      </option>
                    )}
                  </select>
                </label>
              )}
            </div>

            {error && (
              <div
                role="alert"
                className="mt-4 flex items-start gap-2 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-danger)]"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-6 py-4 sm:px-7">
            <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
              Zero-Trust OAuth 2.1
            </span>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                disabled={busy || clientLookup.status !== "verified"}
                onClick={() => void submitDecision("deny")}
                className="min-h-[42px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] transition-colors hover:border-[var(--k-danger-border)] hover:text-[var(--k-danger)] disabled:opacity-50"
              >
                Deny
              </button>
              <button
                type="button"
                disabled={busy || clientLookup.status !== "verified" || !employeeId}
                onClick={() => void submitDecision("approve")}
                className="min-h-[42px] rounded-xl bg-[var(--k-accent)] px-5 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
              >
                {busy ? "Authorizing..." : "Allow"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function McpDeviceApprovePage() {
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [userCode, setUserCode] = useState(params.get("user_code") ?? "");
  const [employeeId, setEmployeeId] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const session = getHuman();
  const returnTarget = `${location.pathname}${location.search}`;

  useEffect(() => {
    if (!session) {
      void navigate(`${CONSOLE_URL}/login?next=${encodeURIComponent(returnTarget)}`, {
        replace: true,
      });
    }
  }, [session, navigate, returnTarget]);

  if (!session) {
    return (
      <div className="k-mesh-bg relative flex min-h-screen items-center justify-center overflow-x-clip bg-[var(--k-bg)] px-4 py-12">
        <div
          aria-hidden="true"
          className="k-grid-bg pointer-events-none absolute inset-0 opacity-65"
        />
        <div className="relative z-10 flex items-center gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] px-6 py-5 text-[13.5px] text-[var(--k-text-secondary)] shadow-[var(--k-shadow-card)]">
          <Loader2 className="h-4 w-4 animate-spin text-[var(--k-accent)]" />
          <span>Redirecting to sign in...</span>
        </div>
      </div>
    );
  }

  async function submitDevice(decision: "approve" | "deny") {
    if (!session) {
      void navigate(`${CONSOLE_URL}/login?next=${encodeURIComponent(returnTarget)}`, {
        replace: true,
      });
      return;
    }
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const res = await fetch(`${API_URL}/oauth/mcp/device/approve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({
          user_code: userCode.trim().toUpperCase(),
          org_id: session.orgId,
          employee_id: employeeId.trim(),
          decision,
        }),
      });
      const json = (await res.json()) as {
        status?: string;
        error_description?: string;
        error?: string;
      };
      if (!res.ok) {
        setError(json.error_description || json.error || "Could not process device code.");
        return;
      }
      setStatus(json.status === "denied" ? "Device request denied." : "Device authorized.");
    } catch {
      setError("Network error while approving device.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="k-mesh-bg relative flex min-h-screen flex-col items-center justify-center overflow-x-clip bg-[var(--k-bg)] px-4 py-10">
      <div
        aria-hidden="true"
        className="k-grid-bg pointer-events-none absolute inset-0 opacity-70"
      />

      <div className="relative z-10 w-full max-w-[460px] space-y-5">
        <div className="flex items-center justify-between gap-3 px-1">
          <KumiroWordmark size={26} />
          <Badge tone="violet">Device Grant</Badge>
        </div>

        <div className="overflow-hidden rounded-[24px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-modal)]">
          <div
            aria-hidden="true"
            className="h-1 w-full bg-[linear-gradient(90deg,var(--k-accent),var(--k-cyan-prism),var(--k-violet))]"
          />

          <div className="p-6 sm:p-7">
            <div className="flex items-start gap-3.5">
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
                <ZeroTrustHitlIcon size={22} />
              </span>
              <div>
                <h1 className="text-[20px] leading-tight font-semibold tracking-[-0.025em] text-[var(--k-text)]">
                  Authorize MCP Device
                </h1>
                <p className="mt-1 text-[13px] leading-relaxed text-[var(--k-text-secondary)]">
                  Enter the code displayed by your CLI or headless agent.
                </p>
              </div>
            </div>

            <div className="mt-5 space-y-3.5">
              <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                User Code
                <span className="relative mt-1.5 block">
                  <KeyRound className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[var(--k-accent)]" />
                  <input
                    value={userCode}
                    onChange={(e) => setUserCode(e.target.value)}
                    placeholder="ABCD-1234"
                    className="min-h-[46px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2 pr-3.5 pl-10 font-mono text-[15px] font-semibold tracking-wider text-[var(--k-text)] uppercase outline-none transition-colors focus:border-[var(--k-focus-ring)] focus:bg-[var(--k-surface)]"
                  />
                </span>
              </label>

              <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                Employee ID
                <input
                  value={employeeId}
                  onChange={(e) => setEmployeeId(e.target.value)}
                  placeholder="emp_..."
                  className="mt-1.5 min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none transition-colors focus:border-[var(--k-focus-ring)] focus:bg-[var(--k-surface)]"
                />
              </label>
            </div>

            {error && (
              <div
                role="alert"
                className="mt-4 flex items-start gap-2 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-danger)]"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}
            {status && (
              <div
                role="status"
                className="mt-4 flex items-center gap-2 rounded-xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] px-3.5 py-2.5 text-[12.5px] font-medium text-[var(--k-success)]"
              >
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>{status}</span>
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2.5 border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-6 py-4 sm:px-7">
            <button
              type="button"
              disabled={busy}
              onClick={() => void submitDevice("deny")}
              className="min-h-[42px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] transition-colors hover:border-[var(--k-danger-border)] hover:text-[var(--k-danger)] disabled:opacity-50"
            >
              Deny
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void submitDevice("approve")}
              className="min-h-[42px] rounded-xl bg-[var(--k-accent)] px-5 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
            >
              Allow
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
