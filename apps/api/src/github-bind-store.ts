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

/** Room ids bound to the repo of a webhook event; [] when off, unbound, or on error. */
export async function listRoomsForRepo(env: unknown, repoInput: string): Promise<string[]> {
  const db = dbOf(env);
  const repo = normalizeRepoFullName(repoInput);
  if (!db || !repo) return [];
  try {
    const res = await db
      .prepare("SELECT room FROM v14_github_room_bindings WHERE repo = ? ORDER BY room LIMIT 100")
      .bind(repo)
      .all<{ room: string }>();
    return (res.results ?? []).map((r) => r.room);
  } catch {
    return [];
  }
}
