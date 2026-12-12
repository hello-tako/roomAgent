import { describe, expect, it } from "vitest";
import { jwtExpiry, normalizeOrgBilling, normalizePlan } from "./api";

describe("billing plan normalization", () => {
  it("reads the /billing/plans row shape", () => {
    const pro = normalizePlan({
      code: "pro_monthly",
      tier: "pro",
      interval: "month",
      seat_based: false,
      min_seats: 1,
      max_seats: 1,
      trial_days: 14,
      limits: { rooms: 10 },
      available: true,
      price: { amount_cents: 800, currency: "USD", tax_inclusive: false },
    });
    expect(pro).toMatchObject({
      code: "pro_monthly",
      name: "Pro monthly",
      price_label: "$8.00 / month",
      available: true,
      trial_days: 14,
    });
    const team = normalizePlan({
      code: "team_yearly",
      tier: "team",
      interval: "year",
      seat_based: true,
      min_seats: 2,
      max_seats: 100,
      available: false,
      price: { amount_cents: 20000, currency: "USD" },
    });
    expect(team).toMatchObject({ seat_based: true, min_seats: 2, available: false });
    expect(team?.price_label).toBe("$200.00 / seat / year");
    expect(
      normalizePlan({ code: "free", tier: "free", interval: "none", price: null }),
    ).toMatchObject({ name: "Free", price_label: null });
  });
  it("drops malformed rows", () => {
    expect(normalizePlan(null)).toBeNull();
    expect(normalizePlan({ name: "x" })).toBeNull();
  });
  it("reads the nested plan of /orgs/{org}/billing", () => {
    const billing = normalizeOrgBilling({
      billing_enabled: true,
      can_manage: true,
      plan: {
        code: "pro_monthly",
        tier: "pro",
        status: "trialing",
        seats: 1,
        current_period_end: null,
      },
      usage: { tool_calls: 3 },
    });
    expect(billing).toMatchObject({
      plan_code: "pro_monthly",
      tier: "pro",
      status: "trialing",
      seats: 1,
      can_manage: true,
      billing_enabled: true,
    });
    expect(normalizeOrgBilling({}).plan_code).toBe("free");
    expect(normalizeOrgBilling({}).can_manage).toBe(false);
  });
  it("reads a JWT expiry without trusting it", () => {
    const payload = btoa(JSON.stringify({ exp: 1_800_000_000 })).replaceAll("=", "");
    expect(jwtExpiry(`h.${payload}.s`)).toBe(1_800_000_000);
    expect(jwtExpiry("nope")).toBeNull();
  });
});
