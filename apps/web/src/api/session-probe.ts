import { SURFACE } from "../shared/constants";
import { apiHref, isBffConsoleBrowser } from "./origin";
import {
  getStoredSession,
  readReferralCode,
  rememberReferralCode,
  saveSession,
  subscribeSession,
  type SessionUser,
  type StoredSession,
  type WorkspaceSummary,
} from "./session";

export { readReferralCode, rememberReferralCode, subscribeSession };
export type { SessionUser, WorkspaceSummary };

/** Reads the non-sensitive `kumiro_signed_in=1` hint cookie (contains no session token). */
export function hasSignedInHintCookie(): boolean {
  if (typeof document === "undefined" || typeof document.cookie !== "string") return false;
  return document.cookie.split(";").some((part) => part.trim() === "kumiro_signed_in=1");
}

interface AuthMePayload {
  org_id?: unknown;
  expires_at?: unknown;
  totp_required?: unknown;
  user?: { id?: unknown; email?: unknown; display_name?: unknown; provider?: unknown };
  workspaces?: Array<{
    id?: unknown;
    name?: unknown;
    slug?: unknown;
    status?: unknown;
    role?: unknown;
  }>;
}

let inFlightProbe: Promise<StoredSession | null> | null = null;

async function probeCookieSession(): Promise<StoredSession | null> {
  if (inFlightProbe) return inFlightProbe;
  inFlightProbe = (async () => {
    try {
      const response = await fetch(apiHref("/auth/me"), {
        credentials: "include",
        cache: "no-store",
      });
      if (!response.ok) return null;
      const data = (await response.json().catch(() => null)) as AuthMePayload | null;
      if (
        !data ||
        typeof data.org_id !== "string" ||
        typeof data.expires_at !== "string" ||
        !data.user ||
        typeof data.user.id !== "string" ||
        !Array.isArray(data.workspaces)
      ) {
        return null;
      }
      const provider: SessionUser["provider"] =
        data.user.provider === "google" || data.user.provider === "github"
          ? data.user.provider
          : "email";
      const workspaces: WorkspaceSummary[] = data.workspaces
        .filter((w): w is NonNullable<typeof w> => !!w && typeof w.id === "string")
        .map((w) => ({
          id: w.id as string,
          name: typeof w.name === "string" ? w.name : "Workspace",
          slug: typeof w.slug === "string" && w.slug ? w.slug : (w.id as string),
          status: typeof w.status === "string" ? w.status : "active",
          role: w.role === "owner" ? "owner" : w.role === "admin" ? "admin" : "member",
        }));
      const hydrated: StoredSession = {
        orgId: data.org_id,
        token: "",
        expiresAt: data.expires_at,
        totpRequired: data.totp_required === true,
        user: {
          id: data.user.id,
          email: typeof data.user.email === "string" ? data.user.email : "",
          display_name: typeof data.user.display_name === "string" ? data.user.display_name : "",
          provider,
        },
        workspaces,
      };
      saveSession(hydrated);
      return hydrated;
    } catch {
      return null;
    } finally {
      inFlightProbe = null;
    }
  })();
  return inFlightProbe;
}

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
  if (s) return { user: s.user, workspaces: s.workspaces, activeWorkspaceId: s.orgId };
  if (
    SURFACE === "console" &&
    typeof window !== "undefined" &&
    typeof fetch === "function" &&
    (isBffConsoleBrowser() || hasSignedInHintCookie())
  ) {
    const hydrated = await probeCookieSession();
    if (hydrated) {
      return {
        user: hydrated.user,
        workspaces: hydrated.workspaces,
        activeWorkspaceId: hydrated.orgId,
      };
    }
  }
  return null;
}
