// V14 E6: pure path allowlist check for local agent file access. No fs access.
import path from "node:path";

export function isPathAllowlistEnabled(env: Record<string, string | undefined>): boolean {
  return env.KUMIRO_V14_PATH_ALLOWLIST === "1";
}

export interface PathCheck {
  ok: boolean;
  reason?: string;
  resolved?: string;
}

/** Allow `target` only if it resolves inside one of `roots` (after normalization). */
export function checkPathAllowed(target: string, roots: readonly string[], cwd: string): PathCheck {
  if (!target || target.includes("\0")) return { ok: false, reason: "invalid path" };
  if (roots.length === 0) return { ok: false, reason: "no allowed roots" };
  const resolved = path.resolve(cwd, target);
  for (const r of roots) {
    const root = path.resolve(cwd, r);
    const rel = path.relative(root, resolved);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return { ok: true, resolved };
    }
  }
  return { ok: false, reason: "outside allowed roots", resolved };
}
