import { useState } from "react";
import { addRoomMember, getEmployee, issueJoinCode, type EmployeeSummary } from "../api";
import { joinScopes } from "../permissions";

interface JoinCodeModalProps {
  orgId: string;
  roomId: string | null;
  employees: EmployeeSummary[];
  onClose: () => void;
  onMemberAdded?: () => void;
}

type ClientTab = "claude" | "codex" | "cursor" | "gemini";

function mcpEndpointUrl(): string {
  if (window.location.port === "5173") {
    return "http://127.0.0.1:8787/mcp";
  }
  return `${window.location.origin}/mcp`;
}

function snippetFor(tab: ClientTab, mcpUrl: string, code: string, displayName: string): string {
  switch (tab) {
    case "claude":
      return [
        `claude mcp add --transport http roomagent ${mcpUrl}`,
        "",
        `# Then in Claude Code, call room_join with:`,
        JSON.stringify(
          {
            join_code: code,
            display_name: displayName,
            client: { name: "claude-code", version: "1.0.0" },
          },
          null,
          2,
        ),
      ].join("\n");
    case "codex":
      return [
        "# ~/.codex/config.toml",
        "[mcp_servers.roomagent]",
        `url = "${mcpUrl}"`,
        "",
        "# Then call room_join with join_code:",
        code,
      ].join("\n");
    case "cursor":
      return JSON.stringify(
        {
          mcpServers: {
            roomagent: {
              url: mcpUrl,
            },
          },
          note: `Call room_join once with join_code=${code} and display_name=${displayName}`,
        },
        null,
        2,
      );
    case "gemini":
      return [
        "# ~/.gemini/settings.json",
        JSON.stringify(
          {
            mcpServers: {
              roomagent: {
                httpUrl: mcpUrl,
              },
            },
          },
          null,
          2,
        ),
        "",
        `# Then call room_join with join_code=${code}`,
      ].join("\n");
  }
}

export function JoinCodeModal({
  orgId,
  roomId,
  employees,
  onClose,
  onMemberAdded,
}: JoinCodeModalProps) {
  const activeEmployees = employees.filter((emp) => emp.status === "active");
  const [employeeId, setEmployeeId] = useState(activeEmployees[0]?.id ?? "");
  const [addToRoom, setAddToRoom] = useState(Boolean(roomId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<{
    code: string;
    expiresAt: string;
    displayName: string;
  } | null>(null);
  const [tab, setTab] = useState<ClientTab>("claude");
  const [copied, setCopied] = useState<string | null>(null);

  async function handleGenerate() {
    if (!employeeId) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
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
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not issue join code.");
    } finally {
      setBusy(false);
    }
  }

  async function copyText(label: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      setCopied(null);
    }
  }

  const mcpUrl = mcpEndpointUrl();

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Generate join code">
      <div className="modal stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h3 style={{ margin: 0 }}>Generate MCP Join Code</h3>
          <button type="button" onClick={onClose}>
            Close
          </button>
        </div>

        {!issued ? (
          <>
            <label className="stack" style={{ gap: 4 }}>
              <span className="meta-text">Agent employee</span>
              <select
                value={employeeId}
                onChange={(e) => setEmployeeId(e.target.value)}
                aria-label="Agent employee"
              >
                {activeEmployees.map((emp) => (
                  <option key={emp.id} value={emp.id}>
                    {emp.display_name} ({emp.id.slice(0, 12)})
                  </option>
                ))}
              </select>
            </label>

            {roomId && (
              <label className="row">
                <input
                  type="checkbox"
                  checked={addToRoom}
                  onChange={(e) => setAddToRoom(e.target.checked)}
                />
                <span>Ensure employee is a member of the current room</span>
              </label>
            )}

            {error && <div className="error-banner">{error}</div>}

            <div className="row">
              <button
                type="button"
                className="primary"
                disabled={busy || !employeeId}
                onClick={() => void handleGenerate()}
              >
                {busy ? "Generating..." : "Create one-time join code"}
              </button>
            </div>
          </>
        ) : (
          <div className="stack">
            <div className="badge paused">
              Shown once only. Closing this dialog clears the join code from memory; it is never
              saved to browser storage.
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <span className="meta-text">
                Join code for {issued.displayName} (expires{" "}
                {new Date(issued.expiresAt).toLocaleTimeString()})
              </span>
              <div className="row">
                <code className="code-block" data-testid="join-code-value" style={{ flex: 1 }}>
                  {issued.code}
                </code>
                <button type="button" onClick={() => void copyText("code", issued.code)}>
                  {copied === "code" ? "Copied" : "Copy code"}
                </button>
              </div>
            </div>

            <div className="tabs">
              {(
                [
                  ["claude", "Claude Code"],
                  ["codex", "Codex CLI"],
                  ["cursor", "Cursor"],
                  ["gemini", "Gemini CLI"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`tab-btn ${tab === id ? "active" : ""}`}
                  onClick={() => setTab(id)}
                >
                  {label}
                </button>
              ))}
            </div>

            <pre className="code-block" data-testid="mcp-config-snippet">
              {snippetFor(tab, mcpUrl, issued.code, issued.displayName)}
            </pre>

            <div className="row">
              <button
                type="button"
                className="primary"
                onClick={() =>
                  void copyText("snippet", snippetFor(tab, mcpUrl, issued.code, issued.displayName))
                }
              >
                {copied === "snippet" ? "Copied snippet" : "Copy config snippet"}
              </button>
              <button type="button" onClick={onClose}>
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
