import { Hono } from "hono";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerWaitlist } from "../src/public-waitlist";
import { originDecision } from "../src/http-guard";
const site = "https://landing.example.test",
  admin = "https://admin.example.test",
  web = "https://console.example.test";
const settings = {
  ...env,
  DB: env.DB,
  TURNSTILE_SECRET_KEY: crypto.randomUUID(),
  WAITLIST_RATE_SALT: crypto.randomUUID(),
  LANDING_ORIGIN: site,
  ADMIN_ORIGIN: admin,
  WEB_ORIGIN: web,
};
const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
registerWaitlist(app);
afterEach(() => vi.restoreAllMocks());
describe("public waitlist", () => {
  const submit = (data: object, ip: string, ctx = settings, origin = site) =>
    app.request(
      "/public/waitlist",
      {
        method: "POST",
        headers: { "content-type": "application/json", origin, "cf-connecting-ip": ip },
        body: JSON.stringify(data),
      },
      ctx,
    );
  const data = {
    email: "Guest@example.test",
    note: "Interested",
    company: "Demo",
    turnstile_token: crypto.randomUUID(),
  };
  it("fails closed without configuration, wrong Origin, missing token, and failed or wrong-host verification", async () => {
    expect((await submit(data, "1", { ...settings, TURNSTILE_SECRET_KEY: "" })).status).toBe(503);
    expect((await submit(data, "1", settings, admin)).status).toBe(403);
    expect((await submit({ ...data, turnstile_token: "" }, "1")).status).toBe(403);
    const cf = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ success: false }));
    expect((await submit(data, "1")).status).toBe(403);
    for (const action of [undefined, "another-action"]) {
      cf.mockResolvedValue(
        Response.json({ success: true, hostname: new URL(site).hostname, action }),
      );
      expect((await submit(data, "action-" + String(action))).status).toBe(403);
    }
    cf.mockResolvedValue(Response.json({ success: true, hostname: "other.example.test" }));
    expect((await submit(data, "1")).status).toBe(403);
    expect(
      (await env.DB.prepare("SELECT count(*) AS n FROM platform_waitlist").first<{ n: number }>())
        ?.n,
    ).toBe(0);
  });
  it("only keeps requested fields and deduplicates; no email sent, no tokens stored", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
      expect(init?.method).toBe("POST");
      return Response.json({ success: true, hostname: new URL(site).hostname, action: "waitlist" });
    });
    for (let i = 0; i < 2; i++) expect((await submit(data, "2")).status).toBe(202);
    expect(
      (await env.DB.prepare("SELECT email,company,note,status FROM platform_waitlist").all())
        .results,
    ).toEqual([
      { email: "guest@example.test", company: "Demo", note: "Interested", status: "pending" },
    ]);
  });
  it("returns a neutral honeypot result and caps bursts before Siteverify", async () => {
    const cf = vi.spyOn(globalThis, "fetch");
    for (let i = 0; i < 5; i++)
      expect((await submit({ ...data, website: "not-empty" }, "3")).status).toBe(202);
    expect((await submit(data, "3")).status).toBe(429);
    expect(cf).not.toHaveBeenCalled();
    expect((await submit({ ...data, note: "x".repeat(9000) }, "4")).status).toBe(413);
  });
  it("separates all three origins by route, including preflights", async () => {
    const matrix = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
    matrix.all("*", (c) => c.text(originDecision(c)));
    for (const [path, allowed] of [
      ["/public/waitlist", site],
      ["/admin/orgs", admin],
      ["/orgs/fixture", web],
    ] as const)
      for (const orig of [site, web, admin, "https://outside.example.test"])
        expect(
          await (
            await matrix.request(path, { method: "OPTIONS", headers: { origin: orig } }, settings)
          ).text(),
        ).toBe(orig === allowed ? "match" : "reject");
  });
});
