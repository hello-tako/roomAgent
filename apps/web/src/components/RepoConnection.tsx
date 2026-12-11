import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { linkRepo, listLinkedRepos } from "../api";
export const repoNameValid = (raw: string) =>
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/.test(raw) &&
  ![".", ".."].includes(raw.split("/")[1]!);
export const installationIdValid = (raw: string) => /^[1-9]\d{0,18}$/.test(raw);
type Props = { orgId: string; canLink: boolean; onSelect?: (repo: string) => void };
const field =
  "mt-1 block w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-2";
const btn =
  "rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)] px-3 py-2 font-medium text-[var(--text-primary)] disabled:opacity-50";
export function RepoConnection({ orgId, canLink, onSelect }: Props) {
  const qc = useQueryClient(),
    key = ["linked-repos", orgId] as const;
  const list = useQuery({ queryKey: key, queryFn: () => listLinkedRepos(orgId), retry: false });
  const [name, setName] = useState(""),
    [installation, setInstallation] = useState(""),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  async function connect() {
    if (
      !canLink ||
      busy ||
      !repoNameValid(name.trim()) ||
      !installationIdValid(installation.trim())
    )
      return;
    setBusy(true);
    setMessage("");
    try {
      await linkRepo(orgId, installation.trim(), name.trim());
      await qc.invalidateQueries({ queryKey: key });
      setMessage("Connection saved. Select the active repository below to continue.");
      setName("");
      setInstallation("");
    } catch {
      setMessage(
        "Repository not confirmed. Check your organization role, installation ID and repository access.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-3" aria-label="GitHub repository connection">
      <h3 className="text-base font-semibold">GitHub repositories</h3>
      <p className="text-sm text-[var(--text-muted)]">
        Connect a repository already granted to your organization’s GitHub App installation. Enter
        its numeric installation ID, not a token, private key or GitHub password.
      </p>
      {list.isPending ? (
        <p role="status">Loading repositories…</p>
      ) : list.isError ? (
        <div role="alert">
          Could not load repositories.{" "}
          <button type="button" className={btn} onClick={() => void list.refetch()}>
            Retry
          </button>
        </div>
      ) : list.data.repositories.length === 0 ? (
        <p>No repositories linked yet.</p>
      ) : (
        <ul className="space-y-1">
          {list.data.repositories.map((r) => (
            <li
              key={r.repo_full_name}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] p-2"
            >
              <span>
                <strong className="break-all">{r.repo_full_name}</strong> ·{" "}
                {r.installation_revoked ? "revoked" : "active"}
              </span>
              {onSelect && !r.installation_revoked && (
                <button className={btn} type="button" onClick={() => onSelect(r.repo_full_name)}>
                  Use {r.repo_full_name}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canLink ? (
        <form
          className="grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            void connect();
          }}
        >
          <label>
            GitHub installation ID
            <input
              className={field}
              inputMode="numeric"
              autoComplete="off"
              value={installation}
              maxLength={19}
              onChange={(e) => setInstallation(e.target.value)}
              required
            />
          </label>
          <label>
            Repository (owner/name)
            <input
              className={field}
              value={name}
              autoCapitalize="none"
              spellCheck={false}
              maxLength={140}
              onChange={(e) => setName(e.target.value)}
              placeholder="example/project"
              required
            />
          </label>
          <div className="sm:col-span-2">
            <button
              className={btn}
              disabled={
                busy || !repoNameValid(name.trim()) || !installationIdValid(installation.trim())
              }
            >
              {busy ? "Connecting…" : "Connect repository"}
            </button>
          </div>
        </form>
      ) : (
        <p className="text-sm text-[var(--text-muted)]">
          Ask a workspace owner to connect another repository.
        </p>
      )}
      <p role="status" className="text-sm">
        {message}
      </p>
    </section>
  );
}
