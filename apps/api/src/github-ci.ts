import { isRepoSlug, normalizeRepoSlug } from "@ai-company/domain";
import type { GitHubClient } from "./github-client";

export type GitHubCiState = "pending" | "success" | "failure" | "unknown";

interface CheckRun {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  app?: unknown;
  started_at?: unknown;
  completed_at?: unknown;
}

interface RequiredCheck {
  context: string;
  appId?: number;
}

interface CommitStatusEntry {
  context: string;
  state: "success" | "pending" | "failure" | "error";
}

const PASSING_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

function latestRunsByCheckKey(
  runs: ReadonlyArray<CheckRun & { appId?: number; order: number }>,
): Array<CheckRun & { appId?: number; order: number }> {
  const latest = new Map<string, CheckRun & { appId?: number; order: number }>();
  for (const run of runs) {
    const name = typeof run.name === "string" ? run.name : "";
    const key = `${name}:${run.appId ?? "*"}`;
    const prev = latest.get(key);
    if (!prev || run.order >= prev.order) {
      latest.set(key, run);
    }
  }
  return [...latest.values()];
}

export async function getPullRequestCiState(
  client: Pick<GitHubClient, "request">,
  installationId: number | string,
  rawRepoFullName: string,
  prNumber: number,
  expectedHeadSha: string,
): Promise<GitHubCiState> {
  const repoFullName = normalizeRepoSlug(rawRepoFullName);
  if (
    !isRepoSlug(repoFullName) ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    !/^[0-9a-f]{40}$/i.test(expectedHeadSha)
  ) {
    return "unknown";
  }
  const [owner, repo] = repoFullName.split("/");
  if (!owner || !repo) return "unknown";

  try {
    const pullResponse = await client.request(
      installationId,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`,
    );
    if (!pullResponse.ok) return "unknown";
    const pull = await readRecord(pullResponse);
    const head = isRecord(pull.head) ? pull.head : null;
    const base = isRecord(pull.base) ? pull.base : null;
    const headSha = string(head?.sha);
    const baseBranch = string(base?.ref);
    if (!headSha || !baseBranch) return "unknown";
    if (headSha.toLowerCase() !== expectedHeadSha.toLowerCase()) return "pending";

    const protectionResponse = await client.request(
      installationId,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches/${encodeURIComponent(baseBranch)}/protection/required_status_checks`,
    );
    let requiredChecks: RequiredCheck[] | null = null;
    if (protectionResponse.status === 404) {
      requiredChecks = null;
    } else if (protectionResponse.ok) {
      const protection = await readRecord(protectionResponse);
      requiredChecks = readRequiredChecks(protection);
      if (!requiredChecks) return "unknown";
    } else {
      return "unknown";
    }

    const runsResult = await readCheckRuns(client, installationId, owner, repo, expectedHeadSha);
    if (!runsResult) return "unknown";
    const { runs, totalCount } = runsResult;
    if (runs.length < totalCount) return "unknown";
    const latestRuns = latestRunsByCheckKey(runs);
    const commitStatuses = await readCommitStatuses(
      client,
      installationId,
      owner,
      repo,
      expectedHeadSha,
    );

    if (!requiredChecks || requiredChecks.length === 0) {
      if (latestRuns.length === 0 && commitStatuses.length === 0) return "unknown";
      for (const s of commitStatuses) {
        if (s.state === "failure" || s.state === "error") return "failure";
      }
      for (const r of latestRuns) {
        if (r.status === "completed" && !PASSING_CONCLUSIONS.has(String(r.conclusion))) {
          return "failure";
        }
      }
      if (
        latestRuns.some((run) => run.status !== "completed") ||
        commitStatuses.some((s) => s.state === "pending")
      ) {
        return "pending";
      }
      return "success";
    }

    let pending = false;
    for (const required of requiredChecks) {
      const matchingRuns = latestRuns
        .filter((run) => {
          if (run.name !== required.context) return false;
          return required.appId === undefined || run.appId === required.appId;
        })
        .sort((left, right) => right.order - left.order);
      const latestRun = matchingRuns[0];
      const matchingStatus =
        required.appId === undefined
          ? commitStatuses.find((s) => s.context === required.context)
          : undefined;
      if (latestRun) {
        if (latestRun.status !== "completed") {
          pending = true;
          continue;
        }
        if (!PASSING_CONCLUSIONS.has(String(latestRun.conclusion))) return "failure";
      } else if (matchingStatus) {
        if (matchingStatus.state === "pending") {
          pending = true;
          continue;
        }
        if (matchingStatus.state !== "success") return "failure";
      } else {
        pending = true;
      }
    }
    return pending ? "pending" : "success";
  } catch {
    return "unknown";
  }
}

async function readCommitStatuses(
  client: Pick<GitHubClient, "request">,
  installationId: number | string,
  owner: string,
  repo: string,
  headSha: string,
): Promise<CommitStatusEntry[]> {
  try {
    const response = await client.request(
      installationId,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(headSha)}/status`,
    );
    if (!response.ok) return [];
    const body = await readRecord(response);
    if (!Array.isArray(body.statuses)) return [];
    const seen = new Map<string, CommitStatusEntry>();
    for (const entry of body.statuses) {
      if (!isRecord(entry)) continue;
      const context = string(entry.context);
      const state = string(entry.state);
      if (
        !context ||
        (state !== "success" && state !== "pending" && state !== "failure" && state !== "error")
      ) {
        continue;
      }
      if (!seen.has(context)) {
        seen.set(context, { context, state });
      }
    }
    return [...seen.values()];
  } catch {
    // Callers/mocks that only stub check-runs should not fail CI evaluation.
    return [];
  }
}

async function readCheckRuns(
  client: Pick<GitHubClient, "request">,
  installationId: number | string,
  owner: string,
  repo: string,
  headSha: string,
): Promise<{
  runs: Array<CheckRun & { appId?: number; order: number }>;
  totalCount: number;
} | null> {
  const runs: Array<CheckRun & { appId?: number; order: number }> = [];
  let totalCount: number | null = null;
  for (let page = 1; page <= 30; page += 1) {
    const response = await client.request(
      installationId,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=100&page=${page}`,
    );
    if (!response.ok) return null;
    const body = await readRecord(response);
    if (!Array.isArray(body.check_runs)) return null;
    const pageTotal = body.total_count;
    if (totalCount === null) {
      if (typeof pageTotal !== "number" || !Number.isSafeInteger(pageTotal) || pageTotal < 0) {
        return null;
      }
      totalCount = pageTotal;
    }
    for (const value of body.check_runs) {
      if (!isRecord(value)) return null;
      const app = isRecord(value.app) ? value.app : null;
      const id = typeof value.id === "number" && Number.isSafeInteger(value.id) ? value.id : 0;
      const startedAt = Date.parse(string(value.started_at) ?? "");
      runs.push({
        name: string(value.name) ?? "",
        status: string(value.status) ?? "",
        conclusion: string(value.conclusion),
        appId: typeof app?.id === "number" && Number.isSafeInteger(app.id) ? app.id : undefined,
        started_at: string(value.started_at),
        completed_at: string(value.completed_at),
        order: id || (Number.isFinite(startedAt) ? startedAt : page),
      });
    }
    if (runs.length >= totalCount || body.check_runs.length < 100) break;
  }
  return totalCount === null ? null : { runs, totalCount };
}

function readRequiredChecks(value: Record<string, unknown>): RequiredCheck[] | null {
  const names: RequiredCheck[] = [];
  if (Array.isArray(value.contexts)) {
    for (const context of value.contexts) {
      if (typeof context !== "string" || context.length === 0) return null;
      names.push({ context });
    }
  } else if (value.contexts !== undefined && value.contexts !== null) {
    return null;
  }
  if (Array.isArray(value.checks)) {
    for (const check of value.checks) {
      if (!isRecord(check) || typeof check.context !== "string" || !check.context) return null;
      const appId = check.app_id;
      if (
        appId !== null &&
        appId !== undefined &&
        (typeof appId !== "number" || !Number.isSafeInteger(appId))
      ) {
        return null;
      }
      names.push({ context: check.context, ...(typeof appId === "number" ? { appId } : {}) });
    }
  } else if (value.checks !== undefined && value.checks !== null) {
    return null;
  }
  const deduped = new Map<string, RequiredCheck>();
  for (const item of names) {
    deduped.set(`${item.context}:${item.appId ?? "*"}`, item);
  }
  return [...deduped.values()];
}

async function readRecord(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json();
  if (!isRecord(value)) throw new Error("Invalid GitHub response");
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function string(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
