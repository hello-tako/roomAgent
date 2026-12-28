// V14 E6d: optional guard that the agent working directory sits inside allowed roots.
// Off unless KUMIRO_V14_PATH_ALLOWLIST=1. Roots come from KUMIRO_ALLOWED_ROOTS (path-delimited).
import path from "node:path";

export function assertCwdAllowed(cwd: string, env: Record<string, string | undefined>): void {
  if (env.KUMIRO_V14_PATH_ALLOWLIST !== "1") return;
  const roots = (env.KUMIRO_ALLOWED_ROOTS ?? "").split(path.delimiter).filter((r) => r.length > 0);
  if (roots.length === 0) throw new Error("path allowlist enabled but no allowed roots configured");
  const resolved = path.resolve(cwd);
  for (const r of roots) {
    const rel = path.relative(path.resolve(r), resolved);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return;
  }
  throw new Error("agent cwd is outside allowed roots");
}
