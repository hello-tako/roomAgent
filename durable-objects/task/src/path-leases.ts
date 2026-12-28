/**
 * V14 P4: path/glob leases and conflict detection, behind KUMIRO_V14_PATH_LEASES (default off).
 *
 * An agent that edits files in a room first asks for a lease on the paths (or globs) it will touch.
 * Two leases conflict when their patterns can match the same file and at least one is exclusive.
 * This module is pure: it decides, the caller stores and applies.
 */

export const PATH_LEASE_DEFAULT_TTL_S = 900;
export const PATH_LEASE_MIN_TTL_S = 30;
export const PATH_LEASE_MAX_TTL_S = 86_400;
export const PATH_LEASE_MAX_PATTERNS = 32;

export function pathLeasesEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

export function pathLeaseTtlSeconds(raw: string | number | undefined | null): number {
  const n = typeof raw === "number" ? raw : raw == null || raw === "" ? NaN : Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) return PATH_LEASE_DEFAULT_TTL_S;
  return Math.min(PATH_LEASE_MAX_TTL_S, Math.max(PATH_LEASE_MIN_TTL_S, n));
}

/** Normalize a repo-relative pattern; returns null when it is unsafe or empty. */
export function normalizePathPattern(raw: string): string | null {
  if (typeof raw !== "string") return null;
  let p = raw.trim().replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  p = p.replace(/\/{2,}/g, "/");
  if (p.startsWith("/") || p === "" || p.includes("\0")) return null;
  const segs = p.split("/").filter((s) => s !== "");
  if (segs.length === 0 || segs.some((s) => s === "..")) return null;
  return segs.join("/");
}

export function normalizePathPatterns(raw: readonly string[]): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > PATH_LEASE_MAX_PATTERNS) return null;
  const out = new Set<string>();
  for (const r of raw) {
    const n = normalizePathPattern(r);
    if (n === null) return null;
    out.add(n);
  }
  return [...out].sort();
}

function segMatch(pat: string, seg: string): boolean {
  // `*` inside a segment matches any run of characters, `?` one character.
  const re = new RegExp(
    "^" +
      pat
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]") +
      "$",
  );
  return re.test(seg);
}

/** Do two single segment patterns possibly match a common string? Conservative: wildcards overlap. */
function segOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  const aw = /[*?]/.test(a);
  const bw = /[*?]/.test(b);
  if (!aw && !bw) return false;
  if (!aw) return segMatch(b, a);
  if (!bw) return segMatch(a, b);
  return true;
}

function overlapFrom(a: string[], i: number, b: string[], j: number): boolean {
  while (true) {
    if (i === a.length && j === b.length) return true;
    const x = a[i];
    const y = b[j];
    if (x === "**") {
      if (i === a.length - 1) return true;
      // `**` consumes zero or more segments of b.
      for (let k = j; k <= b.length; k++) if (overlapFrom(a, i + 1, b, k)) return true;
      return false;
    }
    if (y === "**") return overlapFrom(b, j, a, i);
    if (x === undefined || y === undefined) return false;
    if (!segOverlap(x, y)) return false;
    i++;
    j++;
  }
}

/** True when the two normalized patterns can match the same file. A trailing-free path also covers its subtree. */
export function patternsOverlap(a: string, b: string): boolean {
  const as = a.split("/");
  const bs = b.split("/");
  return (
    overlapFrom(as, 0, bs, 0) ||
    overlapFrom([...as, "**"], 0, bs, 0) ||
    overlapFrom(as, 0, [...bs, "**"], 0)
  );
}

export type PathLeaseMode = "exclusive" | "shared";

export interface PathLease {
  id: string;
  holderId: string;
  patterns: string[];
  mode: PathLeaseMode;
  expiresAtMs: number;
}

export interface PathLeaseRequest {
  holderId: string;
  patterns: readonly string[];
  mode: PathLeaseMode;
  nowMs: number;
  ttlS?: number;
}

export interface PathLeaseConflict {
  leaseId: string;
  holderId: string;
  pattern: string;
  requestedPattern: string;
}

export type PathLeaseDecision =
  | { ok: true; patterns: string[]; expiresAtMs: number }
  | { ok: false; reason: "INVALID_PATTERNS" }
  | { ok: false; reason: "PATH_LEASE_CONFLICT"; conflicts: PathLeaseConflict[] };

export function activePathLeases(leases: readonly PathLease[], nowMs: number): PathLease[] {
  return leases.filter((l) => l.expiresAtMs > nowMs);
}

export function decidePathLease(
  req: PathLeaseRequest,
  existing: readonly PathLease[],
): PathLeaseDecision {
  const patterns = normalizePathPatterns(req.patterns);
  if (!patterns) return { ok: false, reason: "INVALID_PATTERNS" };
  const conflicts: PathLeaseConflict[] = [];
  for (const lease of activePathLeases(existing, req.nowMs)) {
    if (lease.holderId === req.holderId) continue;
    if (lease.mode === "shared" && req.mode === "shared") continue;
    for (const rp of patterns)
      for (const lp of lease.patterns)
        if (patternsOverlap(rp, lp))
          conflicts.push({
            leaseId: lease.id,
            holderId: lease.holderId,
            pattern: lp,
            requestedPattern: rp,
          });
  }
  if (conflicts.length) return { ok: false, reason: "PATH_LEASE_CONFLICT", conflicts };
  return { ok: true, patterns, expiresAtMs: req.nowMs + pathLeaseTtlSeconds(req.ttlS) * 1000 };
}

/** Would a write to `path` by `holderId` collide with another holder's active exclusive lease? */
export function writeConflicts(
  path: string,
  holderId: string,
  leases: readonly PathLease[],
  nowMs: number,
): PathLease[] {
  const p = normalizePathPattern(path);
  if (!p) return [];
  return activePathLeases(leases, nowMs).filter(
    (l) =>
      l.holderId !== holderId &&
      l.mode === "exclusive" &&
      l.patterns.some((lp) => patternsOverlap(p, lp)),
  );
}
