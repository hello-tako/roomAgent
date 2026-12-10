import { isChangedPath, isRepoSlug, normalizeRepoSlug } from "@ai-company/domain";
import { GitHubClientError } from "./github-client";
import type { GitHubClient } from "./github-client";

export const MAX_GITHUB_PULL_REQUEST_FILES = 3000;
const FILES_PER_PAGE = 100;
const SHA_RE = /^[0-9a-f]{40}$/i;

type GitHubApi = Pick<GitHubClient, "request">;

export class GitHubPullRequestError extends Error {
  constructor(
    readonly code: "PR_TOO_LARGE" | "FORK_PR_UNSUPPORTED" | "GITHUB_API_ERROR",
    message: string,
  ) {
    super(message);
    this.name = "GitHubPullRequestError";
  }
}

export interface GitHubPullRequestDiff {
  repoFullName: string;
  prNumber: number;
  headSha: string;
  mergeable: boolean | null;
  merged: boolean | null;
  changedPaths: string[];
  fileCount: number;
}

interface PullRequestDetails {
  baseRepo: string;
  headRepo: string;
  headRepoIsFork: boolean;
  headSha: string;
  mergeable: boolean | null;
  merged: boolean | null;
  changedFiles: number;
}

interface PullRequestFile {
  filename: string;
  previous_filename?: string;
}

export async function fetchGitHubPullRequestDiff(
  client: GitHubApi,
  installationId: number | string,
  repoFullName: string,
  prNumber: number,
): Promise<GitHubPullRequestDiff> {
  const repo = normalizeRepoSlug(repoFullName);
  if (!isRepoSlug(repo) || !Number.isSafeInteger(prNumber) || prNumber < 1) {
    throw new GitHubPullRequestError("GITHUB_API_ERROR", "GitHub pull request input is invalid.");
  }
  const [owner, name] = repo.split("/");
  if (!owner || !name) {
    throw new GitHubPullRequestError("GITHUB_API_ERROR", "GitHub repository is invalid.");
  }

  const pullResponse = await client.request(
    installationId,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${prNumber}`,
  );
  if (!pullResponse.ok) {
    throw new GitHubClientError(
      "GITHUB_API_ERROR",
      "GitHub pull request could not be read.",
      pullResponse.status,
    );
  }
  const pullBody = await readJson(pullResponse);
  const pull = readPullRequestDetails(pullBody);
  if (!pull) {
    throw new GitHubPullRequestError(
      "GITHUB_API_ERROR",
      "GitHub pull request response was invalid.",
    );
  }
  if (normalizeRepoSlug(pull.baseRepo) !== repo) {
    throw new GitHubPullRequestError(
      "GITHUB_API_ERROR",
      "Pull request targets a different repository.",
    );
  }
  if (pull.headRepoIsFork || normalizeRepoSlug(pull.headRepo) !== repo) {
    throw new GitHubPullRequestError(
      "FORK_PR_UNSUPPORTED",
      "Pull requests from forks are not supported.",
    );
  }
  if (pull.changedFiles > MAX_GITHUB_PULL_REQUEST_FILES) {
    throw new GitHubPullRequestError(
      "PR_TOO_LARGE",
      "Pull requests may change at most 3000 files.",
    );
  }

  const files: PullRequestFile[] = [];
  const filePaths = new Set<string>();
  for (let page = 1; page <= MAX_GITHUB_PULL_REQUEST_FILES / FILES_PER_PAGE; page += 1) {
    const response = await client.request(
      installationId,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${prNumber}/files?per_page=${FILES_PER_PAGE}&page=${page}`,
    );
    if (!response.ok) {
      throw new GitHubClientError(
        "GITHUB_API_ERROR",
        "GitHub pull request files could not be read.",
        response.status,
      );
    }
    const body = await readJson(response);
    if (!Array.isArray(body)) {
      throw new GitHubPullRequestError(
        "GITHUB_API_ERROR",
        "GitHub pull request files response was invalid.",
      );
    }
    const pageFiles: PullRequestFile[] = [];
    for (const value of body) {
      const file = readPullRequestFile(value);
      if (!file) {
        throw new GitHubPullRequestError(
          "GITHUB_API_ERROR",
          "GitHub pull request file entry was invalid.",
        );
      }
      pageFiles.push(file);
      filePaths.add(file.filename);
      if (file.previous_filename) filePaths.add(file.previous_filename);
    }
    files.push(...pageFiles);
    if (files.length > pull.changedFiles) {
      throw new GitHubPullRequestError(
        "GITHUB_API_ERROR",
        "GitHub returned more files than the pull request reports.",
      );
    }
    if (files.length === pull.changedFiles) break;
    if (pageFiles.length < FILES_PER_PAGE) {
      throw new GitHubPullRequestError(
        "GITHUB_API_ERROR",
        "GitHub returned an incomplete pull request file list.",
      );
    }
  }
  if (files.length !== pull.changedFiles) {
    throw new GitHubPullRequestError(
      "PR_TOO_LARGE",
      "Pull requests may change at most 3000 files.",
    );
  }

  return {
    repoFullName: repo,
    prNumber,
    headSha: pull.headSha,
    mergeable: pull.mergeable,
    merged: pull.merged,
    changedPaths: [...filePaths],
    fileCount: files.length,
  };
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new GitHubPullRequestError("GITHUB_API_ERROR", "GitHub returned invalid JSON.");
  }
}

function readPullRequestDetails(value: unknown): PullRequestDetails | null {
  if (!isRecord(value)) return null;
  const base = isRecord(value.base) ? value.base : null;
  const baseRepo = base && isRecord(base.repo) ? string(base.repo.full_name) : null;
  const head = isRecord(value.head) ? value.head : null;
  const headRepo = head && isRecord(head.repo) ? head.repo : null;
  const headRepoName = headRepo ? string(headRepo.full_name) : null;
  const headSha = head ? string(head.sha) : null;
  const changedFiles = value.changed_files;
  const mergeable = typeof value.mergeable === "boolean" ? value.mergeable : null;
  const merged = typeof value.merged === "boolean" ? value.merged : null;
  if (
    !baseRepo ||
    !headRepoName ||
    !headSha ||
    !SHA_RE.test(headSha) ||
    typeof changedFiles !== "number" ||
    !Number.isSafeInteger(changedFiles) ||
    changedFiles < 0 ||
    (headRepo && typeof headRepo.fork !== "boolean")
  ) {
    return null;
  }
  return {
    baseRepo,
    headRepo: headRepoName,
    headRepoIsFork: (headRepo as Record<string, unknown>).fork as boolean,
    headSha,
    mergeable,
    merged,
    changedFiles,
  };
}

function readPullRequestFile(value: unknown): PullRequestFile | null {
  if (!isRecord(value)) return null;
  const filename = string(value.filename);
  const previous = value.previous_filename === undefined ? null : string(value.previous_filename);
  if (
    !filename ||
    !isChangedPath(filename) ||
    (value.previous_filename !== undefined && (!previous || !isChangedPath(previous)))
  ) {
    return null;
  }
  return previous ? { filename, previous_filename: previous } : { filename };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function string(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
