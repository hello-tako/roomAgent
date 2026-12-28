// V14 F3 piece 1: pure helpers binding a GitHub repo to a room. Flag KUMIRO_V14_GITHUB_APP, default off.
export function isGitHubAppEnabled(env: { KUMIRO_V14_GITHUB_APP?: string }): boolean {
  return env.KUMIRO_V14_GITHUB_APP === "1";
}

const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

/** Normalise "Owner/Repo" (or a github https URL) to lowercase "owner/repo"; null if invalid. */
export function normalizeRepoFullName(input: string): string | null {
  let s = input.trim();
  s = s
    .replace(/^https:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  if (!REPO_RE.test(s) || s.endsWith(".")) return null;
  return s.toLowerCase();
}

export interface RoomRepoBinding {
  room: string;
  repo: string;
}

/** Rooms bound to the repo of a webhook event; unbound repos yield an empty list (event ignored). */
export function roomsForRepo(bindings: RoomRepoBinding[], repoFullName: string): string[] {
  const repo = normalizeRepoFullName(repoFullName);
  if (!repo) return [];
  const out = new Set<string>();
  for (const b of bindings) if (normalizeRepoFullName(b.repo) === repo) out.add(b.room);
  return [...out];
}
