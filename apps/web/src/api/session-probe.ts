import {
  getStoredSession,
  subscribeSession,
  type SessionUser,
  type WorkspaceSummary,
} from "./session";

export { subscribeSession };
export type { SessionUser, WorkspaceSummary };

/**
 * Lightweight session probe for the landing surface and console layout.
 * Kept isolated from `api/kumiro.ts` so marketing bundles never ship console API clients.
 */
export async function getSession(): Promise<{
  user: SessionUser;
  workspaces: WorkspaceSummary[];
  activeWorkspaceId: string;
} | null> {
  const s = getStoredSession();
  if (!s) return null;
  return { user: s.user, workspaces: s.workspaces, activeWorkspaceId: s.orgId };
}
