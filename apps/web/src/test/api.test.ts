import { describe, expect, it } from "vitest";
import {
  joinScopes,
  normalizeOrgBilling,
  normalizePlan,
  normalizeRoomEvent,
  oauthStartUrl,
  OAUTH_CALLBACK_PATH,
  safeNext,
  safePlan,
} from "../api/kumiro";
import { apiHref } from "../api/origin";

describe("OAuth start", () => {
  it("returns to the console callback under /app on the console origin", () => {
    const url = new URL(oauthStartUrl("github", "https://console.kumiro.dev"));
    expect(url.origin).toBe("https://api.kumiro.dev");
    expect(url.pathname).toBe("/oauth/github/start");
    const back = new URL(url.searchParams.get("return_to") ?? "");
    expect(back.origin).toBe("https://console.kumiro.dev");
    expect(back.pathname).toBe(OAUTH_CALLBACK_PATH);
    expect(OAUTH_CALLBACK_PATH).toBe("/app/auth/callback");
  });

  it("carries a known plan and a same-console next, nothing else", () => {
    const url = new URL(
      oauthStartUrl("google", "https://console.kumiro.dev", {
        plan: "team_yearly",
        next: "/app/billing",
      }),
    );
    const back = new URL(url.searchParams.get("return_to") ?? "");
    expect(back.searchParams.get("plan")).toBe("team_yearly");
    expect(back.searchParams.get("next")).toBe("/app/billing");
    const evil = new URL(
      oauthStartUrl("google", "https://console.kumiro.dev", {
        plan: "enterprise<script>",
        next: "https://evil.example/app",
      }),
    );
    const evilBack = new URL(evil.searchParams.get("return_to") ?? "");
    expect(evilBack.searchParams.has("plan")).toBe(false);
    expect(evilBack.searchParams.has("next")).toBe(false);
  });

  it("validates next and plan", () => {
    expect(safeNext("/app/rooms/room_1")).toBe("/app/rooms/room_1");
    const longConsentNext =
      `/app/oauth/mcp/consent?client_id=mcpo_1234567890abcdef1234567890abcdef` +
      `&redirect_uri=${encodeURIComponent("https://claude.ai/api/mcp/auth_callback")}` +
      `&code_challenge=${"a".repeat(86)}&code_challenge_method=S256` +
      `&scope=${encodeURIComponent("room.read room.message.send")}` +
      `&state=${"s".repeat(96)}`;
    expect(longConsentNext.length).toBeGreaterThan(300);
    expect(safeNext(longConsentNext)).toBe(longConsentNext);
    const consentOAuth = new URL(
      oauthStartUrl("google", "https://console.kumiro.dev", { next: longConsentNext }),
    );
    const consentBack = new URL(consentOAuth.searchParams.get("return_to") ?? "");
    expect(consentBack.searchParams.get("next")).toBe(longConsentNext);
    expect(safeNext("/app/oauth/mcp/consent\r\n")).toBeNull();
    expect(safeNext("/app/" + "x".repeat(2050))).toBeNull();
    expect(safeNext("//evil.example")).toBeNull();
    expect(safeNext("/app/auth/callback?x")).toBeNull();
    expect(safeNext("/elsewhere")).toBeNull();
    expect(safePlan("pro_monthly")).toBe("pro_monthly");
    expect(safePlan("free")).toBe("free");
    expect(safePlan("pro_weekly")).toBeNull();
  });

  it("never sends a session to a URL taken from data", () => {
    expect(() => apiHref("https://evil.example/orgs")).toThrow();
    expect(() => apiHref("//evil.example/orgs")).toThrow();
    expect(apiHref("/billing/plans")).toBe("https://api.kumiro.dev/billing/plans");
  });
});

describe("billing shapes", () => {
  it("normalizes the public plans list", () => {
    const team = normalizePlan({
      code: "team_monthly",
      tier: "team",
      interval: "month",
      seat_based: true,
      min_seats: 2,
      max_seats: 100,
      trial_days: 14,
      price: { amount_cents: 2000, currency: "USD" },
    });
    expect(team?.price_label).toBe("$20.00 / seat / month");
    expect(team?.trial_days).toBe(14);
    expect(
      normalizePlan({ code: "pro_yearly", interval: "year", price: { amount_cents: 8000 } })
        ?.price_label,
    ).toBe("$80.00 / year");
    expect(normalizePlan(null)).toBeNull();
  });

  it("normalizes an org billing summary", () => {
    const b = normalizeOrgBilling({
      billing_enabled: true,
      can_manage: true,
      plan: { code: "pro_monthly", status: "active", seats: 1 },
    });
    expect(b).toMatchObject({ plan_code: "pro_monthly", tier: "pro", status: "active" });
    expect(normalizeOrgBilling({}).plan_code).toBe("free");
  });
});

describe("room events", () => {
  it("maps the API event envelope onto the timeline shape", () => {
    const ev = normalizeRoomEvent(
      {
        type: "message.created",
        event_id: "evt_1",
        seq: 7,
        data: {
          actor_type: "human",
          actor_id: "usr_1",
          body: "hello",
          created_at: "2026-12-13T00:00:00Z",
        },
      },
      "room_1",
    );
    expect(ev).toMatchObject({
      id: "evt_1",
      seq: 7,
      room_id: "room_1",
      actor_type: "human",
      body: "hello",
    });
    const agent = normalizeRoomEvent(
      { type: "presence.changed", event_id: "evt_2", seq: 8, data: { employee_id: "emp_1" } },
      "room_1",
    );
    expect(agent.actor_type).toBe("agent");
    expect(agent.actor_id).toBe("emp_1");
    expect(agent.created_at).toBe("");
  });
});

describe("join codes", () => {
  it("requests only preferred scopes the agent holds", () => {
    expect(joinScopes(["task.read", "room.read", "made.up", "room.message.send"])).toEqual([
      "room.read",
      "room.message.send",
      "task.read",
    ]);
  });
});
