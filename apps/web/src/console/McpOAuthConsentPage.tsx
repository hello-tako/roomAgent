import { ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { allItems, ApiError, listEmployees } from "../api/kumiro";
import { getHuman, getStoredSession } from "../api/session";
import { BRAND_URLS, CONSOLE_URL, V7_UI } from "../shared/constants";
import { Badge } from "../shared/ui";

const API_URL = BRAND_URLS.API_URL;

type ClientLookupState =
  | { status: "loading" }
  | { status: "verified"; clientName: string }
  | { status: "invalid"; message: string };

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
    fetch(
      `${API_URL}/oauth/mcp/client-info?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
    )
      .then(async (r) => {
        if (!r.ok) return null;
        return (await r.json()) as { client_name?: unknown } | null;
      })
      .then((data) => {
        if (!active) return;
        const verifiedName = typeof data?.client_name === "string" ? data.client_name.trim() : "";
        if (verifiedName) {
          setClientLookup({ status: "verified", clientName: verifiedName });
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
  }, [session?.orgId, session?.token, clientId, redirectUri]);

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

  if (!session) {
    return (
      <div className="mx-auto flex min-h-screen max-w-lg items-center justify-center px-4 py-12">
        <div className="rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-6 py-5 text-[13.5px] text-[var(--k-text-secondary)]">
          Redirecting to sign in...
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
      const res = await fetch(`${API_URL}/oauth/mcp/authorize`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({
          decision,
          client_id: clientId,
          org_id: session.orgId,
          employee_id: employeeId,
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
        error?: string;
      };
      if (!res.ok || !json.redirect_url) {
        setError(json.error_description || json.error || "Authorization request failed.");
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
    <div className="mx-auto flex min-h-screen max-w-lg items-center px-4 py-12">
      <div className="w-full rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-6">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="h-5 w-5 text-[var(--k-accent)]" />
          <h1 className="text-[18px] font-semibold text-[var(--k-text)]">Authorize MCP Client</h1>
        </div>
        <p className="mt-2 text-[13.5px] text-[var(--k-text-secondary)]">
          {clientLookup.status === "loading" ? (
            "Verifying MCP client..."
          ) : clientLookup.status === "verified" ? (
            <>
              <strong className="text-[var(--k-text)]">{clientLookup.clientName}</strong> is
              requesting access to your Kumiro workspace over MCP OAuth 2.1 (PKCE S256).
            </>
          ) : (
            <span className="text-[var(--k-danger)]">{clientLookup.message}</span>
          )}
        </p>

        <div className="mt-4 space-y-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5 text-[12.5px]">
          <div className="break-all">
            <span className="text-[var(--k-text-muted)]">Redirect URI: </span>
            <span className="font-mono text-[var(--k-text)]">{redirectUri || "—"}</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[var(--k-text-muted)]">Scopes: </span>
            {scopes.length > 0 ? (
              scopes.map((s) => (
                <Badge key={s} tone="accent">
                  {s}
                </Badge>
              ))
            ) : (
              <span className="text-[var(--k-text-secondary)]">Invalid scope request</span>
            )}
          </div>
        </div>

        {listStatus === "loading" && <p role="status">Loading AI employees…</p>}
        {listStatus === "failed" && (
          <p role="alert" className="mt-4 text-[var(--k-danger)]">
            Could not load all AI employees.{" "}
            <button type="button" className="underline" onClick={() => retry((n) => n + 1)}>
              Retry
            </button>
          </p>
        )}
        {listStatus === "ready" && !employees.length && (
          <p role="status">No AI employees found. Add an agent before authorizing this client.</p>
        )}
        {employees.length > 0 && (
          <label className="mt-4 block text-[12.5px] text-[var(--k-text-secondary)]">
            AI Employee
            <select
              value={employeeId}
              onChange={(e) => setEmployeeId(e.target.value)}
              className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-focus-ring)]"
            >
              {V7_UI && (
                <option value="" disabled>
                  Select an agent
                </option>
              )}
              {employees.map((emp) => (
                <option key={emp.id} value={emp.id}>
                  {emp.display_name} ({emp.id})
                </option>
              ))}
            </select>
          </label>
        )}

        {error && (
          <div className="mt-4 rounded-xl border border-[var(--k-danger)]/40 bg-[var(--k-danger)]/10 px-3 py-2 text-[12.5px] text-[var(--k-danger)]">
            {error}
          </div>
        )}

        <div className="mt-6 flex items-center justify-end gap-3">
          <button
            type="button"
            disabled={busy || clientLookup.status !== "verified"}
            onClick={() => void submitDecision("deny")}
            className="rounded-xl border border-[var(--k-border-strong)] px-4 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] hover:text-[var(--k-text)] disabled:opacity-50"
          >
            Deny
          </button>
          <button
            type="button"
            disabled={busy || clientLookup.status !== "verified" || !employeeId}
            onClick={() => void submitDecision("approve")}
            className="rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-50"
          >
            {busy ? "Authorizing..." : "Allow"}
          </button>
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
      <div className="mx-auto flex min-h-screen max-w-md items-center justify-center px-4 py-12">
        <div className="rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-6 py-5 text-[13.5px] text-[var(--k-text-secondary)]">
          Redirecting to sign in...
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
    <div className="mx-auto flex min-h-screen max-w-md items-center px-4 py-12">
      <div className="w-full rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-6">
        <h1 className="text-[18px] font-semibold text-[var(--k-text)]">Authorize MCP Device</h1>
        <p className="mt-1.5 text-[13px] text-[var(--k-text-secondary)]">
          Enter the code displayed by your CLI or headless agent.
        </p>

        <label className="mt-4 block text-[12.5px] text-[var(--k-text-secondary)]">
          User Code
          <input
            value={userCode}
            onChange={(e) => setUserCode(e.target.value)}
            placeholder="ABCD-1234"
            className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[14px] text-[var(--k-text)] outline-none focus:border-[var(--k-focus-ring)]"
          />
        </label>

        <label className="mt-3 block text-[12.5px] text-[var(--k-text-secondary)]">
          Employee ID
          <input
            value={employeeId}
            onChange={(e) => setEmployeeId(e.target.value)}
            placeholder="emp_..."
            className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-focus-ring)]"
          />
        </label>

        {error && (
          <div className="mt-4 rounded-xl border border-[var(--k-danger)]/40 bg-[var(--k-danger)]/10 px-3 py-2 text-[12.5px] text-[var(--k-danger)]">
            {error}
          </div>
        )}
        {status && (
          <div className="mt-4 rounded-xl border border-[var(--k-success)]/40 bg-[var(--k-success)]/10 px-3 py-2 text-[12.5px] text-[var(--k-success)]">
            {status}
          </div>
        )}

        <div className="mt-6 flex items-center justify-end gap-3">
          <button
            type="button"
            disabled={busy}
            onClick={() => void submitDevice("deny")}
            className="rounded-xl border border-[var(--k-border-strong)] px-4 py-2 text-[13px] font-medium text-[var(--k-text-secondary)]"
          >
            Deny
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void submitDevice("approve")}
            className="rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-50"
          >
            Allow
          </button>
        </div>
      </div>
    </div>
  );
}
