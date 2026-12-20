import { isUltraFlagEnabled } from "./ultra-flags";

export type Controls = { locked: number; signup: number; memory: number; dag: number };

const PLATFORM_CONTROL_CACHE_TTL_MS = 10_000;
const PLATFORM_CONTROL_CACHE_MAX_ENTRIES = 500;
const platformControlCache = new Map<string, { value: Controls; expiresAt: number }>();

/** Derives a plain-string cache namespace from environment/database tags without retaining bindings. */
export function resolveCacheNamespace(env: unknown): string {
  const rec = env && typeof env === "object" ? (env as Record<string, unknown>) : null;
  const envName =
    (typeof rec?.ENV === "string" && rec.ENV.trim()) ||
    (typeof rec?.ENVIRONMENT === "string" && rec.ENVIRONMENT.trim()) ||
    "default";
  const dbName =
    (typeof rec?.D1_DATABASE_NAME === "string" && rec.D1_DATABASE_NAME.trim()) ||
    (typeof rec?.DATABASE_NAME === "string" && rec.DATABASE_NAME.trim()) ||
    (typeof rec?.DB_NAME === "string" && rec.DB_NAME.trim()) ||
    (typeof rec?.D1_DATABASE_ID === "string" && rec.D1_DATABASE_ID.trim()) ||
    (typeof rec?.DATABASE_ID === "string" && rec.DATABASE_ID.trim()) ||
    "DB";
  return `${envName}:${dbName}`;
}

/** Clears the in-isolate platform_org_controls cache (all orgs or a single org across namespaces). */
export function clearPlatformControlCache(org?: string): void {
  if (org !== undefined) {
    const suffix = `\0${org}`;
    for (const key of [...platformControlCache.keys()]) {
      if (key.endsWith(suffix)) {
        platformControlCache.delete(key);
      }
    }
    return;
  }
  platformControlCache.clear();
}

export async function controls(db: D1Database, org: string, env?: unknown): Promise<Controls> {
  const useCache = isUltraFlagEnabled(env, "V9_EDGE_PERF_ENABLED");
  const cacheKey = useCache ? `${resolveCacheNamespace(env)}\0${org}` : "";
  if (useCache) {
    const now = Date.now();
    const hit = platformControlCache.get(cacheKey);
    if (hit && hit.expiresAt > now) {
      return { ...hit.value };
    }
    if (hit) {
      platformControlCache.delete(cacheKey);
    }
  }
  const resolved = (await db
    .prepare("SELECT locked,signup,memory,dag FROM platform_org_controls WHERE org_id=?")
    .bind(org)
    .first<Controls>()) ?? { locked: 0, signup: 1, memory: 1, dag: 1 };
  const snapshot: Controls = {
    locked: resolved.locked,
    signup: resolved.signup,
    memory: resolved.memory,
    dag: resolved.dag,
  };
  if (useCache) {
    if (
      platformControlCache.size >= PLATFORM_CONTROL_CACHE_MAX_ENTRIES &&
      !platformControlCache.has(cacheKey)
    ) {
      const oldestKey = platformControlCache.keys().next().value;
      if (oldestKey !== undefined) {
        platformControlCache.delete(oldestKey);
      }
    }
    platformControlCache.set(cacheKey, {
      value: snapshot,
      expiresAt: Date.now() + PLATFORM_CONTROL_CACHE_TTL_MS,
    });
  }
  return { ...snapshot };
}
export async function digest(value: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(hash)].map((n) => n.toString(16).padStart(2, "0")).join("");
}
export async function bumped(db: D1Database, key: string, cap: number, minutes = 1) {
  const minute = Math.floor(Date.now() / 60000),
    window = minute - (minute % minutes);
  const res = await db
    .prepare(
      "INSERT INTO platform_rate_window(bucket,window,hits) VALUES(?,?,1) ON CONFLICT(bucket,window) DO UPDATE SET hits=hits+1 WHERE hits<=? RETURNING hits",
    )
    .bind(key, window, cap)
    .first<{ hits: number }>();
  return !res || res.hits > cap;
}
export async function limitedBody(req: Request, max = 8192): Promise<string | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (!Number.isFinite(declared) || declared > max) return null;
  if (!req.body) return "";
  const reader = req.body.getReader(),
    pieces: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if ((size += value.length) > max) {
      await reader.cancel();
      return null;
    }
    pieces.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const a of pieces) {
    all.set(a, offset);
    offset += a.length;
  }
  return new TextDecoder().decode(all);
}
export async function recordHealth(db: D1Database, type: "signature_errors" | "api_errors") {
  const hour = Math.floor(Date.now() / 3600000);
  await db.batch([
    db
      .prepare(
        `INSERT INTO platform_health_hour(hour,${type}) VALUES(?,1) ON CONFLICT(hour) DO UPDATE SET ${type}=${type}+1`,
      )
      .bind(hour),
    db.prepare("DELETE FROM platform_health_hour WHERE hour < ?").bind(hour - 48),
  ]);
}
