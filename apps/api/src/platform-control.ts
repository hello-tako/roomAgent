export type Controls = { locked: number; signup: number; memory: number; dag: number };
export async function controls(db: D1Database, org: string): Promise<Controls> {
  return (
    (await db
      .prepare("SELECT locked,signup,memory,dag FROM platform_org_controls WHERE org_id=?")
      .bind(org)
      .first<Controls>()) ?? { locked: 0, signup: 1, memory: 1, dag: 1 }
  );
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
