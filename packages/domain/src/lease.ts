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
  if (value.length < 1 || value.length > 400 || value.trim().length === 0) {
    return false;
  }
  if (value.startsWith("/") || value.includes("\\")) {
    return false;
  }
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) {
      return false;
    }
  }
  const segments = value.split("/");
  return !segments.some((segment) => segment === "" || segment === "." || segment === "..");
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

type GlobPart =
  | { kind: "dir_globstar" }
  | { kind: "globstar" }
  | { kind: "star" }
  | { kind: "qmark" }
  | { kind: "class"; negated: boolean; chars: Set<string>; ranges: Array<[number, number]> }
  | { kind: "literal"; ch: string };

function compileGlobParts(glob: string): GlobPart[] {
  const parts: GlobPart[] = [];
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          parts.push({ kind: "dir_globstar" });
          i += 3;
        } else {
          parts.push({ kind: "globstar" });
          i += 2;
        }
      } else {
        parts.push({ kind: "star" });
        i += 1;
      }
    } else if (ch === "?") {
      parts.push({ kind: "qmark" });
      i += 1;
    } else if (ch === "[") {
      const close = glob.indexOf("]", i + 1);
      if (close === -1 || close === i + 1) {
        parts.push({ kind: "literal", ch: "[" });
        i += 1;
      } else {
        let inner = glob.slice(i + 1, close);
        const negated = inner.startsWith("!") || inner.startsWith("^");
        if (negated) inner = inner.slice(1);
        if (inner.length === 0) {
          parts.push({ kind: "literal", ch: "[" });
          i += 1;
        } else {
          const chars = new Set<string>();
          const ranges: Array<[number, number]> = [];
          for (let k = 0; k < inner.length; k += 1) {
            if (k + 2 < inner.length && inner[k + 1] === "-") {
              const lo = inner.charCodeAt(k);
              const hi = inner.charCodeAt(k + 2);
              if (lo <= hi) {
                ranges.push([lo, hi]);
              } else {
                chars.add(inner[k]!);
                chars.add("-");
                chars.add(inner[k + 2]!);
              }
              k += 2;
            } else {
              chars.add(inner[k]!);
            }
          }
          parts.push({ kind: "class", negated, chars, ranges });
          i = close + 1;
        }
      }
    } else {
      parts.push({ kind: "literal", ch });
      i += 1;
    }
  }
  return parts;
}

function matchesClass(part: Extract<GlobPart, { kind: "class" }>, ch: string): boolean {
  if (ch === "/") return false;
  const code = ch.charCodeAt(0);
  const hit = part.chars.has(ch) || part.ranges.some(([lo, hi]) => code >= lo && code <= hi);
  return part.negated ? !hit : hit;
}

/** Deterministic O(|pattern| * |path|) glob matcher immune to RegExp SyntaxError and ReDoS. */
export function matchGlob(glob: string, path: string): boolean {
  const parts = compileGlobParts(glob);
  const n = path.length;
  let reach = new Uint8Array(n + 1);
  reach[0] = 1;

  for (const part of parts) {
    const next = new Uint8Array(n + 1);
    if (part.kind === "literal") {
      for (let i = 0; i < n; i += 1) {
        if (reach[i] && path[i] === part.ch) next[i + 1] = 1;
      }
    } else if (part.kind === "qmark") {
      for (let i = 0; i < n; i += 1) {
        if (reach[i] && path[i] !== "/") next[i + 1] = 1;
      }
    } else if (part.kind === "class") {
      for (let i = 0; i < n; i += 1) {
        if (reach[i] && matchesClass(part, path[i]!)) next[i + 1] = 1;
      }
    } else if (part.kind === "star") {
      let active = false;
      for (let i = 0; i <= n; i += 1) {
        if (reach[i]) active = true;
        if (active) next[i] = 1;
        if (i < n && path[i] === "/") active = false;
      }
    } else if (part.kind === "globstar") {
      let active = false;
      for (let i = 0; i <= n; i += 1) {
        if (reach[i]) active = true;
        if (active) next[i] = 1;
      }
    } else {
      // dir_globstar ('**/'): matches empty or zero-or-more whole directory segments ending at '/'.
      let active = false;
      for (let i = 0; i <= n; i += 1) {
        if (reach[i]) {
          next[i] = 1;
          active = true;
        }
        if (active && i > 0 && path[i - 1] === "/") {
          next[i] = 1;
        }
      }
    }
    reach = next;
  }

  return reach[n] === 1;
}

export function pathCoveredByGlob(changedPath: string, leaseGlob: string): boolean {
  if (!isChangedPath(changedPath) || !isLeaseGlob(leaseGlob)) {
    return false;
  }
  return matchGlob(leaseGlob, changedPath);
}

export function pathCoveredByGlobs(changedPath: string, leaseGlobs: readonly string[]): boolean {
  return leaseGlobs.some((glob) => pathCoveredByGlob(changedPath, glob));
}
