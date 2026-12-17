/**
 * Human console session metadata.
 *
 * Authentication relies on the HttpOnly `__Host-kumiro_session` cookie (plus `__Host-kumiro_csrf`
 * double-submit header) over the same-origin `/api/*` BFF proxy. Raw bearer tokens are NEVER
 * written to `sessionStorage` or `localStorage` — only non-secret display/workspace metadata is
 * cached in `sessionStorage` for instant hydration, while any caller-supplied in-memory `token`
 * (e.g. unit tests) stays strictly in memory.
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
  totpRequired?: boolean;
}

type PersistedSessionMeta = Omit<StoredSession, "token">;

export const LEGAL_TERMS_VERSION = "2026-12-17";
export const LEGAL_PRIVACY_VERSION = "2026-12-17";

export interface AuthHandoff {
  plan?: string;
  seats?: number;
  ref?: string;
  next?: string;
  source?: "signup" | "login";
  termsAccepted?: boolean;
  termsVersion?: string;
  privacyVersion?: string;
}

const KEY = "kumiro.session.v1";
const PROVIDER_KEY = "kumiro.oauth.provider";
const HANDOFF_KEY = "kumiro.auth.handoff.v1";
const REF_KEY = "kumiro.ref";
const REF_RE = /^[A-Za-z0-9_-]{2,64}$/;

let current: StoredSession | null = null;
let loaded = false;
const listeners = new Set<() => void>();
const unauthorizedListeners = new Set<() => void>();
const totpRequiredListeners = new Set<() => void>();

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

function validMeta(raw: unknown): raw is PersistedSessionMeta & { token?: unknown } {
  if (!raw || typeof raw !== "object") return false;
  const s = raw as Partial<StoredSession>;
  return (
    typeof s.orgId === "string" &&
    typeof s.expiresAt === "string" &&
    !!s.user &&
    typeof s.user === "object" &&
    Array.isArray(s.workspaces)
  );
}

function toPersistedMeta(s: StoredSession): PersistedSessionMeta {
  return {
    orgId: s.orgId,
    expiresAt: s.expiresAt,
    user: s.user,
    workspaces: s.workspaces,
    ...(s.totpRequired !== undefined ? { totpRequired: s.totpRequired } : {}),
  };
}

export function getStoredSession(now = Date.now()): StoredSession | null {
  if (!loaded) {
    loaded = true;
    try {
      const raw = storage()?.getItem(KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      if (validMeta(parsed)) {
        // Never restore or retain a bearer token from sessionStorage (even from pre-T019 entries).
        current = {
          orgId: parsed.orgId,
          token: "",
          expiresAt: parsed.expiresAt,
          user: parsed.user,
          workspaces: parsed.workspaces,
          ...(typeof parsed.totpRequired === "boolean"
            ? { totpRequired: parsed.totpRequired }
            : {}),
        };
        if ("token" in parsed && parsed.token) {
          storage()?.setItem(KEY, JSON.stringify(toPersistedMeta(current)));
        }
      } else {
        current = null;
        if (raw !== null && raw !== undefined) {
          storage()?.removeItem(KEY);
        }
      }
    } catch {
      current = null;
      try {
        storage()?.removeItem(KEY);
      } catch {
        // ignore
      }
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
  current = { ...next, token: next.token ?? "" };
  loaded = true;
  try {
    storage()?.setItem(KEY, JSON.stringify(toPersistedMeta(current)));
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

export function onTotpRequired(listener: () => void): () => void {
  totpRequiredListeners.add(listener);
  return () => {
    totpRequiredListeners.delete(listener);
  };
}

/** Marks the active session as awaiting TOTP without clearing it, and notifies route guards. */
export function notifyTotpRequired(): void {
  const s = getStoredSession();
  if (s && s.totpRequired !== true) {
    current = { ...s, totpRequired: true };
    try {
      storage()?.setItem(KEY, JSON.stringify(toPersistedMeta(current)));
    } catch {
      // ignore
    }
    emit();
  }
  for (const l of totpRequiredListeners) l();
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

export function rememberReferralCode(ref: string | null | undefined): void {
  const trimmed = typeof ref === "string" ? ref.trim() : "";
  if (!trimmed || !REF_RE.test(trimmed)) return;
  try {
    storage()?.setItem(REF_KEY, trimmed);
  } catch {
    // ignore
  }
}

export function readReferralCode(): string | null {
  try {
    const v = storage()?.getItem(REF_KEY)?.trim() ?? "";
    return REF_RE.test(v) ? v : null;
  } catch {
    return null;
  }
}

export function saveAuthHandoff(handoff: AuthHandoff): void {
  if (handoff.ref) rememberReferralCode(handoff.ref);
  try {
    storage()?.setItem(HANDOFF_KEY, JSON.stringify(handoff));
  } catch {
    // ignore
  }
}

export function readAuthHandoff(): AuthHandoff | null {
  try {
    const raw = storage()?.getItem(HANDOFF_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as AuthHandoff)
      : null;
  } catch {
    return null;
  }
}

export function clearAuthHandoff(): void {
  try {
    storage()?.removeItem(HANDOFF_KEY);
  } catch {
    // ignore
  }
}
