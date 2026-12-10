import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface OpenPullRequestInput {
  repoFullName: string;
  headBranch: string;
  baseBranch: string;
  title: string;
  body: string;
  githubToken: string | null;
  githubApiUrl: string;
  worktreePath: string;
}

export interface PullRequestResult {
  prUrl: string;
  prNumber: number;
}

export async function openPullRequest(input: OpenPullRequestInput): Promise<PullRequestResult> {
  if (input.githubToken) {
    return openPullRequestViaRest(input, input.githubToken);
  }
  return openPullRequestViaGh(input);
}

async function openPullRequestViaRest(
  input: OpenPullRequestInput,
  token: string,
): Promise<PullRequestResult> {
  const [owner, repo] = input.repoFullName.split("/");
  if (!owner || !repo) {
    throw new Error(`Invalid repo_full_name: ${input.repoFullName}`);
  }
  const baseUrl = `${input.githubApiUrl.replace(/\/+$/, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "roomagent-bridge/0.1.0",
  };

  const res = await fetch(baseUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      title: input.title,
      body: input.body,
      head: input.headBranch,
      base: input.baseBranch,
    }),
  });

  if (res.ok) {
    const json = (await res.json()) as { html_url?: unknown; number?: unknown };
    if (typeof json.html_url === "string" && typeof json.number === "number") {
      return { prUrl: json.html_url, prNumber: json.number };
    }
    throw new Error("GitHub PR creation response missing html_url or number.");
  }

  // If a PR already exists for this branch, look it up idempotently.
  if (res.status === 422) {
    const listUrl = `${baseUrl}?head=${encodeURIComponent(`${owner}:${input.headBranch}`)}&state=open`;
    const listRes = await fetch(listUrl, { method: "GET", headers });
    if (listRes.ok) {
      const items = (await listRes.json()) as Array<{ html_url?: unknown; number?: unknown }>;
      const existing = items[0];
      if (
        existing &&
        typeof existing.html_url === "string" &&
        typeof existing.number === "number"
      ) {
        return { prUrl: existing.html_url, prNumber: existing.number };
      }
    }
  }

  throw new Error(`GitHub REST PR creation failed with HTTP ${res.status}.`);
}

async function openPullRequestViaGh(input: OpenPullRequestInput): Promise<PullRequestResult> {
  const { stdout } = await execFileAsync(
    "gh",
    [
      "pr",
      "create",
      "--repo",
      input.repoFullName,
      "--head",
      input.headBranch,
      "--base",
      input.baseBranch,
      "--title",
      input.title,
      "--body",
      input.body,
    ],
    { cwd: input.worktreePath },
  );

  const match = /https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)/.exec(stdout);
  if (!match?.[0] || !match[1]) {
    throw new Error("Could not parse pull request URL from gh output.");
  }
  return {
    prUrl: match[0],
    prNumber: Number(match[1]),
  };
}
