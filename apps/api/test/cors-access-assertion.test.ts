import { Hono } from "hono";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { applyCors, originDecision } from "../src/http-guard";

const web = "https://console.example.test";
const settings = { ...env, WEB_ORIGIN: web };

describe("console CORS", () => {
  it("lets the console forward its Access assertion on preflight, only from its origin", async () => {
    const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
    app.all("*", (c) => applyCors(c, originDecision(c)) ?? c.text("ok"));
    const ok = await app.request(
      "/access/organizations",
      {
        method: "OPTIONS",
        headers: { origin: web, "access-control-request-headers": "cf-access-jwt-assertion" },
      },
      settings,
    );
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-headers")).toContain("cf-access-jwt-assertion");
    expect(ok.headers.get("access-control-allow-credentials")).toBe("true");
    const other = await app.request(
      "/access/organizations",
      { method: "OPTIONS", headers: { origin: "https://outside.example.test" } },
      settings,
    );
    expect(other.status).toBe(403);
  });
});
