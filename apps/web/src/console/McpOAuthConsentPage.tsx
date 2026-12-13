import { ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { BRAND_URLS } from "../shared/constants";
import { Badge } from "../shared/ui";

const API_URL = BRAND_URLS.API_URL;

function getStoredHumanSession(): { orgId: string; token: string } | null {
  try {
    const raw = window.localStorage.getItem("kumiro_session");
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { orgId?: string; token?: string };
    if (parsed.orgId && parsed.token) {
      return { orgId: parsed.orgId, token: parsed.token };
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

export function McpOAuthConsentPage() {
  const [params] = useSearchParams();
  const clientId = params.get("client_id") ?? "";
  const initialClientName = params.get("client_name") ?? "MCP Client";
  const redirectUri = params.get("redirect_uri") ?? "";
  const codeChallenge = params.get("code_challenge") ?? "";
  const codeChallengeMethod = params.get("code_challenge_method") ?? "";
  const state = params.get("state") ?? "";
  const rawScope = params.get("scope") ?? "";
  const scopes = rawScope
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const [clientName, setClientName] = useState(initialClientName);
  const [employeeId, setEmployeeId] = useState("");
  const [employees, setEmployees] = useState<Array<{ id: string; display_name: string }>>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const session = getStoredHumanSession();

  useEffect(() => {
    if (!clientId || !redirectUri) return;
    fetch(
      `${API_URL}/oauth/mcp/client-info?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { client_name?: string } | null) => {
        if (data?.client_name) setClientName(data.client_name);
      })
      .catch(() => {});
  }, [clientId, redirectUri]);

  useEffect(() => {
    if (!session) return;
    fetch(`${API_URL}/orgs/${session.orgId}/employees`, {
      headers: { authorization: `Bearer ${session.token}` },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { employees?: Array<{ id: string; display_name: string }> } | null) => {
        const list = data?.employees ?? [];
        setEmployees(list);
        if (list[0]?.id) setEmployeeId(list[0].id);
      })
      .catch(() => {});
  }, [session?.orgId, session?.token]);

  async function submitDecision(decision: "approve" | "deny") {
    if (!session) {
      setError("Please sign in to Kumiro Console first.");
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
          ...(scopes.length > 0 ? { scopes } : {}),
        }),
      });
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
          <strong className="text-[var(--k-text)]">{clientName}</strong> is requesting access to
          your Kumiro workspace over MCP OAuth 2.1 (PKCE S256).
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
              <span className="text-[var(--k-text-secondary)]">Employee default permissions</span>
            )}
          </div>
        </div>

        {employees.length > 0 && (
          <label className="mt-4 block text-[12.5px] text-[var(--k-text-secondary)]">
            AI Employee
            <select
              value={employeeId}
              onChange={(e) => setEmployeeId(e.target.value)}
              className="mt-1.5 w-full rounded-xl border border-[var(--k-border)] bg-[var(--k-bg)] px-3 py-2 text-[13px] text-[var(--k-text)]"
            >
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
            disabled={busy}
            onClick={() => void submitDecision("deny")}
            className="rounded-xl border border-[var(--k-border-strong)] px-4 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
          >
            Deny
          </button>
          <button
            type="button"
            disabled={busy}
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
  const [userCode, setUserCode] = useState(params.get("user_code") ?? "");
  const [employeeId, setEmployeeId] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const session = getStoredHumanSession();

  async function submitDevice(decision: "approve" | "deny") {
    if (!session) {
      setError("Please sign in to Kumiro Console first.");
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
            className="mt-1.5 w-full rounded-xl border border-[var(--k-border)] bg-[var(--k-bg)] px-3 py-2 font-mono text-[14px] text-[var(--k-text)]"
          />
        </label>

        <label className="mt-3 block text-[12.5px] text-[var(--k-text-secondary)]">
          Employee ID
          <input
            value={employeeId}
            onChange={(e) => setEmployeeId(e.target.value)}
            placeholder="emp_..."
            className="mt-1.5 w-full rounded-xl border border-[var(--k-border)] bg-[var(--k-bg)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)]"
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
