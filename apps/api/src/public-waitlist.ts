import type { Hono } from "hono";
import { themes, tokens } from "../../../packages/brand/src/tokens";
import { bumped, digest, limitedBody } from "./platform-control";
type App = Hono<{ Bindings: Env; Variables: { requestId: string } }>;
export function registerWaitlist(app: App) {
  app.post("/public/waitlist", async (c) => {
    const env = c.env as Env & {
      TURNSTILE_SECRET_KEY?: string;
      LANDING_ORIGIN?: string;
      WAITLIST_RATE_SALT?: string;
    };
    const origin = env.LANDING_ORIGIN;
    if (!env.TURNSTILE_SECRET_KEY || !env.WAITLIST_RATE_SALT || !origin)
      return c.json({ error: "Waitlist unavailable" }, 503);
    if (c.req.header("origin") !== origin) return c.json({ error: "Origin not permitted" }, 403);
    const ip = c.req.header("cf-connecting-ip") || "unknown";
    const key = "wait:" + (await digest(env.WAITLIST_RATE_SALT + ":" + ip));
    if ((await bumped(env.DB, "wait:all", 120)) || (await bumped(env.DB, key, 5, 10)))
      return c.json({ error: "Try again later" }, 429);
    const raw = await limitedBody(c.req.raw);
    if (raw === null) return c.json({ error: "Request too large" }, 413);
    const form =
      c.req.header("content-type")?.split(";")[0] === "application/x-www-form-urlencoded";
    let obj: Record<string, unknown>;
    try {
      obj = form ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw);
    } catch {
      return c.json({ error: "Invalid request" }, 400);
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj))
      return c.json({ error: "Invalid request" }, 400);
    const clean = (v: unknown, max: number) =>
      typeof v === "string" &&
      v.trim().length <= max &&
      !Array.from(v).some((ch) => {
        const n = ch.charCodeAt(0);
        return (n < 32 && ![9, 10, 13].includes(n)) || n === 127;
      })
        ? v.trim()
        : null;
    const email = clean(obj.email, 254)?.toLowerCase(),
      company = clean(obj.company ?? "", 120),
      note = clean(obj.note ?? "", 1000),
      token = clean(obj.turnstile_token ?? obj["cf-turnstile-response"], 2048);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || company === null || note === null)
      return c.json({ error: "Invalid request" }, 400);
    const accepted = () =>
      form
        ? c.html(
            `<!doctype html><html lang='en'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><meta name='color-scheme' content='light'><meta name='theme-color' content='${themes.light.bg}'><title>Request received</title></head><body style='margin:0;padding:24px;background:${themes.light.bg};color:${themes.light.text};font-family:${tokens.body};'><main style='max-width:520px;margin:40px auto;padding:24px;background:${themes.light.surface};border:1px solid ${themes.light.border};border-radius:${tokens.radius};'><h1 style='margin:0 0 8px;font-family:${tokens.display};color:${themes.light.text};'>Request received</h1><p style='margin:0;color:${themes.light.textSecondary};'>Thank you for your interest in Kumiro.</p></main></body></html>`,
            202,
          )
        : c.json({ accepted: true }, 202);
    if (obj.website) return accepted();
    if (!token) return c.json({ error: "Verification required" }, 403);
    let verified: boolean;
    try {
      const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        body: new URLSearchParams({
          secret: env.TURNSTILE_SECRET_KEY,
          response: token,
          ...(ip === "unknown" ? {} : { remoteip: ip }),
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return c.json({ error: "Verification unavailable" }, 503);
      const data = (await res.json()) as { success?: boolean; hostname?: string; action?: string };
      verified =
        data.success === true &&
        data.hostname === new URL(origin).hostname &&
        data.action === "waitlist";
    } catch {
      return c.json({ error: "Verification unavailable" }, 503);
    }
    if (!verified) return c.json({ error: "Verification failed" }, 403);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO platform_waitlist(id,email,company,note,created_at) VALUES(?,?,?,?,?) ON CONFLICT(email) DO NOTHING",
      ).bind(crypto.randomUUID(), email, company, note, new Date().toISOString()),
      env.DB.prepare("DELETE FROM platform_rate_window WHERE window<?").bind(
        Math.floor(Date.now() / 60000) - 60,
      ),
    ]);
    return accepted();
  });
}
