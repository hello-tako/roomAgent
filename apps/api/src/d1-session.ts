import { isUltraFlagEnabled } from "./ultra-flags";

export interface D1DatabaseSessionLike {
  prepare: D1Database["prepare"];
  batch: D1Database["batch"];
  getBookmark?: () => string | null;
}

export interface D1WithSessionLike {
  withSession?: (constraintOrBookmark?: string) => D1DatabaseSessionLike;
}

const SAFE_D1_BOOKMARK_RE = /^[A-Za-z0-9._:-]{4,256}$/;

/** Sanitizes a client-provided D1 bookmark header, defaulting to `"first-unconstrained"`. */
export function sanitizeD1Bookmark(bookmarkHeader?: string | null): string {
  if (typeof bookmarkHeader !== "string") {
    return "first-unconstrained";
  }
  const trimmed = bookmarkHeader.trim();
  return SAFE_D1_BOOKMARK_RE.test(trimmed) ? trimmed : "first-unconstrained";
}

/**
 * Opens a Cloudflare D1 Read Replication session when `V9_EDGE_PERF_ENABLED === "1"`
 * and `db.withSession` is available, falling back seamlessly to `db` otherwise.
 */
export function openReadDbSession(
  db: D1Database,
  env: unknown,
  bookmarkHeader?: string | null,
): {
  db: Pick<D1Database, "prepare" | "batch">;
  getBookmark: () => string | null;
  usedSession: boolean;
} {
  const candidate = db as unknown as D1WithSessionLike;
  if (
    isUltraFlagEnabled(env, "V9_EDGE_PERF_ENABLED") &&
    typeof candidate.withSession === "function"
  ) {
    const constraint = sanitizeD1Bookmark(bookmarkHeader);
    let session: D1DatabaseSessionLike | null = null;
    try {
      session = candidate.withSession(constraint);
    } catch {
      if (constraint !== "first-unconstrained") {
        try {
          session = candidate.withSession("first-unconstrained");
        } catch {
          session = null;
        }
      }
    }
    if (session) {
      const activeSession = session;
      return {
        db: activeSession,
        getBookmark: () => {
          try {
            return typeof activeSession.getBookmark === "function"
              ? (activeSession.getBookmark() ?? null)
              : null;
          } catch {
            return null;
          }
        },
        usedSession: true,
      };
    }
  }
  return {
    db,
    getBookmark: () => null,
    usedSession: false,
  };
}

/** Attaches `x-d1-bookmark` to the response when the read session produced a bookmark. */
export function applyD1BookmarkHeader(
  c: { header: (name: string, value: string) => void },
  session: { getBookmark: () => string | null },
): void {
  const bookmark = session.getBookmark();
  if (typeof bookmark === "string" && bookmark.length > 0) {
    c.header("x-d1-bookmark", bookmark);
  }
}
