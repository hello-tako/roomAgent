import { describe, expect, it } from "vitest";
import { normalizePlan } from "./api";

describe("billing plan normalization", () => {
  it("accepts plan_code or code and formats cents", () => {
    const pro = normalizePlan({
      plan_code: "pro",
      name: "Pro",
      price_cents: 800,
      currency: "USD",
      interval: "mo",
    });
    expect(pro?.code).toBe("pro");
    expect(pro?.price_label).toContain("8");
    expect(normalizePlan({ code: "team" })?.seat_based).toBe(true);
  });
  it("drops malformed rows", () => {
    expect(normalizePlan(null)).toBeNull();
    expect(normalizePlan({ name: "x" })).toBeNull();
  });
});
