export const MAX_LEASE_PATHS = 20;
export const MIN_LEASE_TTL_S = 60;
export const MAX_LEASE_TTL_S = 1800;
export const DEFAULT_LEASE_TTL_S = 600;
export const MAX_LEASE_TOTAL_MS = 4 * 60 * 60 * 1000;
export const PR_LEASE_GRACE_MS = 30 * 60 * 1000;

const REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const GITHUB_PR_URL_RE = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+$/;

export function normalizeRepoSlug(value: string): string {
  return value.trim().toLowerCase();
}

export function isRepoSlug(value: string): boolean {
  const normalized = normalizeRepoSlug(value);
  if (normalized.length < 3 || normalized.length > 120 || !REPO_SLUG_RE.test(normalized)) {
    return false;
  }
  const [owner, name] = normalized.split("/");
  return Boolean(owner && name && owner !== "." && owner !== ".." && name !== "." && name !== "..");
}

export function isGithubPrUrl(value: string): boolean {
  return GITHUB_PR_URL_RE.test(value);
}

export function githubPrRepo(value: string): string | null {
  const match = GITHUB_PR_URL_RE.exec(value);
  return match?.[1] ? normalizeRepoSlug(match[1]) : null;
}

export function isLeaseGlob(value: string): boolean {
  if (value.length < 1 || value.length > 200) {
    return false;
  }
  if (value.startsWith("/") || value.includes("\\")) {
    return false;
  }
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code <= 32 || code === 127) {
      return false;
    }
  }
  const segments = value.split("/");
  return !segments.some((segment) => segment === "" || segment === "." || segment === "..");
}

export function isChangedPath(value: string): boolean {
  if (!isLeaseGlob(value)) {
    return false;
  }
  return !/[*?[\]]/.test(value);
}

/**
 * Literal prefix up to the first glob metacharacter (*, ?, [).
 */
export function globLiteralPrefix(pattern: string): string {
  const idx = pattern.search(/[*?[]/);
  return idx === -1 ? pattern : pattern.slice(0, idx);
}

/**
 * Conservative glob overlap check per SPEC §9:
 * two globs overlap iff one's literal prefix (up to first *, ?, [) is a prefix of the other's.
 */
export function globsOverlap(left: string, right: string): boolean {
  const leftPrefix = globLiteralPrefix(left);
  const rightPrefix = globLiteralPrefix(right);
  return leftPrefix.startsWith(rightPrefix) || rightPrefix.startsWith(leftPrefix);
}

export function globListsOverlap(left: readonly string[], right: readonly string[]): boolean {
  for (const a of left) {
    for (const b of right) {
      if (globsOverlap(a, b)) {
        return true;
      }
    }
  }
  return false;
}

function globToRegExp(glob: string): RegExp {
  let regex = "^";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
        } else {
          regex += ".*";
          i += 2;
        }
      } else {
        regex += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regex += "[^/]";
      i += 1;
    } else if (ch === "[") {
      const close = glob.indexOf("]", i + 1);
      if (close === -1) {
        regex += "\\[";
        i += 1;
      } else {
        const inner = glob.slice(i + 1, close).replace(/\\/g, "\\\\");
        regex += `[${inner}]`;
        i = close + 1;
      }
    } else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

export function pathCoveredByGlob(changedPath: string, leaseGlob: string): boolean {
  if (!isChangedPath(changedPath) || !isLeaseGlob(leaseGlob)) {
    return false;
  }
  return globToRegExp(leaseGlob).test(changedPath);
}

export function pathCoveredByGlobs(changedPath: string, leaseGlobs: readonly string[]): boolean {
  return leaseGlobs.some((glob) => pathCoveredByGlob(changedPath, glob));
}
