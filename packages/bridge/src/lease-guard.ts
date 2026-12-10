import { isChangedPath, isLeaseGlob, pathCoveredByGlobs } from "@ai-company/domain";

export interface LeaseCheckResult {
  ok: boolean;
  outOfLease: string[];
  invalidPaths: string[];
}

export function normalizeRepoRelativePath(rawPath: string): string {
  return rawPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

export function checkDiffAgainstLease(
  changedPaths: readonly string[],
  leasedGlobs: readonly string[],
): LeaseCheckResult {
  const outOfLease: string[] = [];
  const invalidPaths: string[] = [];

  for (const raw of changedPaths) {
    const normalized = normalizeRepoRelativePath(raw);
    if (!normalized) {
      continue;
    }
    if (!isChangedPath(normalized)) {
      invalidPaths.push(normalized);
      continue;
    }
    if (!pathCoveredByGlobs(normalized, leasedGlobs)) {
      outOfLease.push(normalized);
    }
  }

  return {
    ok: outOfLease.length === 0 && invalidPaths.length === 0,
    outOfLease,
    invalidPaths,
  };
}

const PATH_LINE_RE = /(?:^|\n)\s*(?:paths|lease|files)\s*:\s*([^\n]+)/gi;
const BACKTICK_PATH_RE = /`([^`\n]+)`/g;
const INLINE_PATH_RE = /(?:^|[\s(,])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.*-]+)+)/g;

export interface ExtractedLeasePaths {
  paths: string[];
  inferred: boolean;
}

export function extractLeasePathsWithSource(
  task: { paths?: readonly string[] | undefined; objective?: string; title?: string },
  fallbackPaths: readonly string[] = [],
): ExtractedLeasePaths {
  const seen = new Set<string>();
  const add = (candidate: string) => {
    const cleaned = normalizeRepoRelativePath(candidate.replace(/[,;.)]+$/, ""));
    if (cleaned && isLeaseGlob(cleaned) && !seen.has(cleaned)) {
      seen.add(cleaned);
    }
  };

  if (Array.isArray(task.paths) && task.paths.length > 0) {
    for (const p of task.paths) {
      add(p);
    }
    if (seen.size > 0) {
      return { paths: [...seen], inferred: false };
    }
  }

  const text = `${task.title ?? ""}\n${task.objective ?? ""}`;
  for (const match of text.matchAll(PATH_LINE_RE)) {
    const list = match[1] ?? "";
    for (const item of list.split(/[,\s]+/)) {
      const stripped = item.replace(/^['"`]|['"`]$/g, "");
      if (stripped.includes("/") || stripped.includes("*")) {
        add(stripped);
      }
    }
  }

  if (seen.size === 0) {
    for (const match of text.matchAll(BACKTICK_PATH_RE)) {
      const candidate = (match[1] ?? "").trim();
      if ((candidate.includes("/") || candidate.includes("*")) && !candidate.includes(" ")) {
        add(candidate);
      }
    }
  }

  if (seen.size === 0) {
    for (const match of text.matchAll(INLINE_PATH_RE)) {
      const candidate = (match[1] ?? "").trim();
      if (!candidate.startsWith("http://") && !candidate.startsWith("https://")) {
        add(candidate);
      }
    }
  }

  if (seen.size === 0) {
    for (const p of fallbackPaths) {
      add(p);
    }
  }

  return { paths: [...seen].slice(0, 20), inferred: true };
}

export function extractLeasePathsFromTask(
  task: { paths?: readonly string[] | undefined; objective?: string; title?: string },
  fallbackPaths: readonly string[] = [],
): string[] {
  return extractLeasePathsWithSource(task, fallbackPaths).paths;
}
