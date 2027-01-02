// V14 F3 piece 2: D1 store for repo<->room bindings (flag KUMIRO_V14_GITHUB_APP, default off).
import { isGitHubAppEnabled, normalizeRepoFullName } from "./github-room-bind";

interface Stmt {
  bind(...v: unknown[]): Stmt;
  run(): Promise<unknown>;
  all<T = unknown>(): Promise<{ results?: T[] }>;
}
interface D1Like {
  prepare(sql: string): Stmt;
}

function dbOf(env: unknown): D1Like | null {
  if (!isGitHubAppEnabled((env ?? {}) as { KUMIRO_V14_GITHUB_APP?: string })) return null;
  return (env as { DB?: D1Like }).DB ?? null;
}

/** Binds repo to room. Returns the normalised repo, or null when off, invalid, or D1 failed. Idempotent. */
export async function bindRepoToRoom(
  env: unknown,
  room: string,
  repoInput: string,
  now: number,
): Promise<string | null> {
  const db = dbOf(env);
  const repo = normalizeRepoFullName(repoInput);
  if (!db || !repo || !room) return null;
  try {
    await db
      .prepare(
        "INSERT OR IGNORE INTO v14_github_room_bindings (room, repo, created_at) VALUES (?, ?, ?)",
      )
      .bind(room, repo, now)
      .run();
    return repo;
  } catch {
    return null;
  }
}

/** Removes a binding; true when the statement ran. */
export async function unbindRepoFromRoom(
  env: unknown,
  room: string,
  repoInput: string,
): Promise<boolean> {
  const db = dbOf(env);
  const repo = normalizeRepoFullName(repoInput);
  if (!db || !repo) return false;
  try {
    await db
      .prepare("DELETE FROM v14_github_room_bindings WHERE room = ? AND repo = ?")
      .bind(room, repo)
      .run();
    return true;
  } catch {
    return false;
  }
}

/** A room allowed to receive a GitHub event, with the org needed to address its RoomDO. */
export interface BoundRoom {
  orgId: string;
  roomId: string;
}

const INSTALLATION_ID = /^\d{1,20}$/;

/**
 * Rooms that may receive an event for `repo` delivered under `installationId`. A binding row alone is
 * not enough: the room and its org must be active and the org must have linked the repo (org_repos)
 * under that same, non-revoked installation. Otherwise any org could bind someone else's repo and
 * read its events. Returns [] when off, unbound, not linked, or on error.
 */
export async function listBoundRoomsForEvent(
  env: unknown,
  repoInput: string,
  installationId: string,
): Promise<BoundRoom[]> {
  const db = dbOf(env);
  const repo = normalizeRepoFullName(repoInput);
  if (!db || !repo || !INSTALLATION_ID.test(installationId)) return [];
  try {
    const res = await db
      .prepare(
        `SELECT b.room AS room_id, r.org_id AS org_id
           FROM v14_github_room_bindings b
           JOIN rooms r ON r.id = b.room AND r.status = 'active'
           JOIN organizations g ON g.id = r.org_id AND g.status = 'active'
           JOIN org_repos o
             ON o.org_id = r.org_id AND o.repo_full_name = b.repo AND o.installation_id = ?
           JOIN github_installations i
             ON i.org_id = o.org_id AND i.installation_id = o.installation_id AND i.revoked_at IS NULL
          WHERE b.repo = ?
          ORDER BY b.room
          LIMIT 100`,
      )
      .bind(installationId, repo)
      .all<{ room_id: string; org_id: string }>();
    return (res.results ?? []).map((r) => ({ orgId: r.org_id, roomId: r.room_id }));
  } catch {
    return [];
  }
}
