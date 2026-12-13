/**
 * Human console session. The bearer is kept in memory and mirrored to `sessionStorage`
 * (this tab only, cleared when the tab closes) so a full-page return from the payment
 * provider or a reload does not force a new OAuth round trip. Never `localStorage`.
 */
export interface SessionUser {
  id: string;
  email: string;
  display_name: string;
  provider: "google" | "github" | "email";
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  slug: string;
  status: string;
  role: "owner" | "admin" | "member";
}

export interface StoredSession {
  orgId: string;
  token: string;
  expiresAt: string;
  user: SessionUser;
  workspaces: WorkspaceSummary[];
}

const KEY = "kumiro.session.v1";
const PROVIDER_KEY = "kumiro.oauth.provider";
let current: StoredSession | null = null;
let loaded = false;
const listeners = new Set<() => void>();
const unauthorizedListeners = new Set<() => void>();

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function sessionExpired(s: Pick<StoredSession, "expiresAt">, now = Date.now()): boolean {
  const t = Date.parse(s.expiresAt);
  return Number.isNaN(t) || t <= now;
}

function valid(raw: unknown): raw is StoredSession {
  if (!raw || typeof raw !== "object") return false;
  const s = raw as Partial<StoredSession>;
  return (
    typeof s.orgId === "string" &&
    typeof s.token === "string" &&
    typeof s.expiresAt === "string" &&
    !!s.user &&
    Array.isArray(s.workspaces)
  );
}

export function getStoredSession(now = Date.now()): StoredSession | null {
  if (!loaded) {
    loaded = true;
    try {
      const raw = storage()?.getItem(KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      current = valid(parsed) ? parsed : null;
    } catch {
      current = null;
    }
  }
  if (current && sessionExpired(current, now)) {
    clearSession();
    return null;
  }
  return current;
}

export function getHuman(): { orgId: string; token: string } | null {
  const s = getStoredSession();
  return s ? { orgId: s.orgId, token: s.token } : null;
}

function emit(): void {
  for (const l of listeners) l();
}

export function saveSession(next: StoredSession): void {
  current = next;
  loaded = true;
  try {
    storage()?.setItem(KEY, JSON.stringify(next));
  } catch {
    // Memory-only when storage is unavailable.
  }
  emit();
}

export function clearSession(): void {
  const had = current !== null;
  current = null;
  loaded = true;
  try {
    storage()?.removeItem(KEY);
  } catch {
    // ignore
  }
  if (had) emit();
}

export function subscribeSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function onUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

export function notifyUnauthorized(): void {
  clearSession();
  for (const l of unauthorizedListeners) l();
}

export function rememberOAuthProvider(provider: "google" | "github"): void {
  try {
    storage()?.setItem(PROVIDER_KEY, provider);
  } catch {
    // ignore
  }
}

export function rememberedOAuthProvider(): "google" | "github" | null {
  try {
    const v = storage()?.getItem(PROVIDER_KEY);
    return v === "google" || v === "github" ? v : null;
  } catch {
    return null;
  }
}
