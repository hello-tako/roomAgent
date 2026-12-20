import { describe, expect, it } from "vitest";
import {
  PLAN_CODES,
  PLAN_CURRENCY,
  PLAN_LIMITS,
  PLAN_PRICES_CENTS,
  PLAN_REFUND_DAYS,
  PLAN_SEATS,
  PLAN_TIER,
  PLAN_TRIAL_DAYS,
  TEAM_MAX_SEATS,
  TEAM_MIN_SEATS,
  isPaidPlan,
  isPlanCode,
  parseLimits,
  planForProduct,
  productForPlan,
  uniqueDodoProductAssignment,
} from "../../../apps/api/src/billing-plans";
import {
  BILLING_CURRENCY,
  PLAN_LIST,
  PLAN_TIERS,
  PLANS,
  clampSeats,
  computePlanTotalCents,
  effectiveLimit,
  formatStorageBytes,
  formatUsd,
  normalizePlanTier,
  planFeatureCodes,
  resolveEffectiveLimits,
  toPublicPlanSummary,
} from "../src/index";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const TIB = 1024 * GIB;

describe("canonical plan catalog (packages/domain/src/plans.ts)", () => {
  it("defines exact canonical values for free, pro, and team in USD", () => {
    expect(BILLING_CURRENCY).toBe("USD");
    expect(PLAN_TIERS).toEqual(["free", "pro", "team"]);
    expect(PLAN_LIST.map((p) => p.tier)).toEqual(["free", "pro", "team"]);
    expect(Object.isFrozen(PLANS)).toBe(true);
    expect(Object.isFrozen(PLAN_LIST)).toBe(true);
    for (const plan of PLAN_LIST) {
      expect(Object.isFrozen(plan)).toBe(true);
      expect(Object.isFrozen(plan.features)).toBe(true);
      expect(Object.isFrozen(plan.perSeat)).toBe(true);
      expect(plan.currency).toBe("USD");
    }

    expect(PLANS.free).toMatchObject({
      tier: "free",
      name: "Free",
      seatBased: false,
      monthlyPriceUsd: 0,
      yearlyPriceUsd: 0,
      trialDays: 0,
      refundDays: 0,
      minSeats: 1,
      maxSeats: 1,
      maxWorkspacesPerUser: 1,
      maxActiveRooms: 3,
      maxActiveAgents: 3,
      maxRepos: 1,
      historyDays: 14,
      maxToolCallsPerMonth: 1000,
      maxStorageBytes: 100 * MIB,
      maxByokRunsPerMonth: 300,
      maxStarterAgentTurnsPerMonth: 30,
      currency: "USD",
      features: {
        roomMemory: true,
        approveMerge: false,
        auditLog: false,
        roles: false,
        emailToRoomAddresses: 1,
        packs: 2,
        integrations: 2,
      },
    });

    expect(PLANS.pro).toMatchObject({
      tier: "pro",
      name: "Pro",
      seatBased: false,
      monthlyPriceUsd: 8,
      yearlyPriceUsd: 80,
      trialDays: 14,
      refundDays: 14,
      minSeats: 1,
      maxSeats: 1,
      maxWorkspacesPerUser: 3,
      maxActiveRooms: 10,
      maxActiveAgents: 10,
      maxRepos: 5,
      historyDays: 90,
      maxToolCallsPerMonth: 25000,
      maxStorageBytes: 5 * GIB,
      maxByokRunsPerMonth: 5000,
      maxStarterAgentTurnsPerMonth: 100,
      currency: "USD",
      features: {
        roomMemory: true,
        approveMerge: true,
        auditLog: false,
        roles: false,
        emailToRoomAddresses: 5,
        packs: 4,
        integrations: 10,
      },
    });

    expect(PLANS.team).toMatchObject({
      tier: "team",
      name: "Team",
      seatBased: true,
      monthlyPriceUsd: 20,
      yearlyPriceUsd: 200,
      trialDays: 14,
      refundDays: 14,
      minSeats: 2,
      maxSeats: 200,
      maxWorkspacesPerUser: 10,
      maxActiveRooms: 50,
      maxActiveAgents: 25,
      maxRepos: null,
      historyDays: 365,
      maxToolCallsPerMonth: 100000,
      maxStorageBytes: 25 * GIB,
      maxByokRunsPerMonth: 25000,
      maxStarterAgentTurnsPerMonth: 200,
      currency: "USD",
      features: {
        roomMemory: true,
        approveMerge: true,
        auditLog: true,
        roles: true,
        emailToRoomAddresses: 25,
        packs: null,
        integrations: null,
      },
    });

    // Explicit regression guards for prior discrepancies.
    expect(PLANS.free.features.approveMerge).toBe(false);
    expect(PLANS.pro.features.approveMerge).toBe(true);
    expect(PLANS.free.features.auditLog).toBe(false);
    expect(PLANS.pro.features.auditLog).toBe(false);
    expect(PLANS.team.features.auditLog).toBe(true);
  });

  it("normalizes plan tiers and plan codes fail-closed to free", () => {
    expect(normalizePlanTier("free")).toBe("free");
    expect(normalizePlanTier("pro")).toBe("pro");
    expect(normalizePlanTier("pro_monthly")).toBe("pro");
    expect(normalizePlanTier("PRO_YEARLY")).toBe("pro");
    expect(normalizePlanTier("  pro-yearly  ")).toBe("pro");
    expect(normalizePlanTier("team")).toBe("team");
    expect(normalizePlanTier("team_monthly")).toBe("team");
    expect(normalizePlanTier("TEAM_YEARLY")).toBe("team");
    expect(normalizePlanTier("team-monthly")).toBe("team");
    expect(normalizePlanTier("enterprise")).toBe("free");
    expect(normalizePlanTier("unknown")).toBe("free");
    expect(normalizePlanTier("")).toBe("free");
    expect(normalizePlanTier(null)).toBe("free");
    expect(normalizePlanTier(undefined)).toBe("free");
    expect(normalizePlanTier(123)).toBe("free");
  });

  it("clamps seats to each tier's [minSeats, maxSeats] range", () => {
    expect(clampSeats("free", 0)).toBe(1);
    expect(clampSeats("free", 5)).toBe(1);
    expect(clampSeats("pro", -2)).toBe(1);
    expect(clampSeats("pro", 10)).toBe(1);
    expect(clampSeats("team", 1)).toBe(2);
    expect(clampSeats("team", 0)).toBe(2);
    expect(clampSeats("team", -10)).toBe(2);
    expect(clampSeats("team", 2)).toBe(2);
    expect(clampSeats("team", 3.9)).toBe(3);
    expect(clampSeats("team", 200)).toBe(200);
    expect(clampSeats("team", 201)).toBe(200);
    expect(clampSeats("team", Number.NaN)).toBe(2);
    expect(clampSeats("team", Number.POSITIVE_INFINITY)).toBe(2);
  });

  it("resolves effective limits and scales all per-seat Team limits while keeping nulls null", () => {
    expect(resolveEffectiveLimits("team", 3)).toEqual({
      tier: "team",
      seats: 3,
      maxWorkspacesPerUser: 10,
      maxActiveRooms: 150,
      maxActiveAgents: 75,
      maxRepos: null,
      historyDays: 365,
      maxToolCallsPerMonth: 300000,
      maxStorageBytes: 75 * GIB,
      maxByokRunsPerMonth: 75000,
      maxStarterAgentTurnsPerMonth: 600,
      emailToRoomAddresses: 75,
      packs: null,
      integrations: null,
      features: {
        roomMemory: true,
        approveMerge: true,
        auditLog: true,
        roles: true,
      },
    });

    // Below minSeats clamps to 2 on Team.
    expect(resolveEffectiveLimits("team", 1)).toMatchObject({
      seats: 2,
      maxActiveRooms: 100,
      maxActiveAgents: 50,
      maxToolCallsPerMonth: 200000,
      maxStorageBytes: 50 * GIB,
      maxByokRunsPerMonth: 50000,
      maxStarterAgentTurnsPerMonth: 400,
      emailToRoomAddresses: 50,
      maxRepos: null,
    });

    // Non-seat-based plans clamp to 1 and do not multiply limits.
    expect(resolveEffectiveLimits("pro", 8)).toMatchObject({
      seats: 1,
      maxWorkspacesPerUser: 3,
      maxActiveRooms: 10,
      maxActiveAgents: 10,
      maxRepos: 5,
      maxToolCallsPerMonth: 25000,
      maxStorageBytes: 5 * GIB,
      maxByokRunsPerMonth: 5000,
      maxStarterAgentTurnsPerMonth: 100,
      emailToRoomAddresses: 5,
    });

    expect(effectiveLimit(PLANS.team, 3)).toEqual(resolveEffectiveLimits("team", 3));
    expect(effectiveLimit("free", 4)).toEqual(resolveEffectiveLimits("free", 1));
  });

  it("computes total plan price in cents using clamped seat counts", () => {
    expect(computePlanTotalCents("free", "monthly", 1)).toBe(0);
    expect(computePlanTotalCents("free", "yearly", 5)).toBe(0);
    expect(computePlanTotalCents("pro", "monthly", 1)).toBe(800);
    expect(computePlanTotalCents("pro", "yearly", 1)).toBe(8000);
    expect(computePlanTotalCents("pro", "monthly", 10)).toBe(800);
    expect(computePlanTotalCents("team", "monthly", 1)).toBe(4000);
    expect(computePlanTotalCents("team", "monthly", 3)).toBe(6000);
    expect(computePlanTotalCents("team", "yearly", 3)).toBe(60000);
    expect(computePlanTotalCents("team", "yearly", 500)).toBe(4000000);
  });

  it("formats USD amounts and storage byte counts cleanly", () => {
    expect(formatUsd(0)).toBe("$0");
    expect(formatUsd(-0)).toBe("$0");
    expect(formatUsd(8)).toBe("$8");
    expect(formatUsd(80)).toBe("$80");
    expect(formatUsd(200)).toBe("$200");
    expect(formatUsd(1200)).toBe("$1,200");
    expect(formatUsd(8.5)).toBe("$8.50");
    expect(formatUsd(-12.34)).toBe("-$12.34");

    expect(formatStorageBytes(0)).toBe("0 B");
    expect(formatStorageBytes(-10)).toBe("0 B");
    expect(formatStorageBytes(512)).toBe("512 B");
    expect(formatStorageBytes(2048)).toBe("2 KB");
    expect(formatStorageBytes(100 * MIB)).toBe("100 MB");
    expect(formatStorageBytes(5 * GIB)).toBe("5 GB");
    expect(formatStorageBytes(25 * GIB)).toBe("25 GB");
    expect(formatStorageBytes(1.5 * GIB)).toBe("1.5 GB");
    expect(formatStorageBytes(TIB)).toBe("1 TB");
  });

  it("maintains 100% parity between PLANS, toPublicPlanSummary, and apps/api/src/billing-plans.ts", () => {
    expect(PLAN_CURRENCY).toBe(BILLING_CURRENCY);
    expect(TEAM_MIN_SEATS).toBe(PLANS.team.minSeats);
    expect(TEAM_MAX_SEATS).toBe(PLANS.team.maxSeats);
    expect(TEAM_MIN_SEATS).toBe(2);
    expect(TEAM_MAX_SEATS).toBe(200);

    expect(planFeatureCodes("free")).toEqual(["room_memory"]);
    expect(planFeatureCodes("pro")).toEqual(["approve_merge", "room_memory"]);
    expect(planFeatureCodes("team")).toEqual([
      "approve_merge",
      "room_memory",
      "roles",
      "audit_log",
    ]);

    for (const code of PLAN_CODES) {
      expect(isPlanCode(code)).toBe(true);
      expect(isPaidPlan(code)).toBe(code !== "free");
      const tier = PLAN_TIER[code];
      expect(tier).toBe(normalizePlanTier(code));

      const plan = PLANS[tier];
      const summary = toPublicPlanSummary(tier);

      expect(summary.code).toBe(tier);
      expect(summary.tier).toBe(tier);
      expect(summary.currency).toBe(plan.currency);
      expect(summary.seat_based).toBe(plan.seatBased);
      expect(summary.min_seats).toBe(plan.minSeats);
      expect(summary.max_seats).toBe(plan.maxSeats);
      expect(summary.trial_days).toBe(plan.trialDays);
      expect(summary.refund_days).toBe(plan.refundDays);
      expect(summary.monthly_price_cents).toBe(plan.monthlyPriceUsd * 100);
      expect(summary.yearly_price_cents).toBe(plan.yearlyPriceUsd * 100);
      expect(summary.features).toEqual({
        room_memory: plan.features.roomMemory,
        approve_merge: plan.features.approveMerge,
        audit_log: plan.features.auditLog,
        roles: plan.features.roles,
        email_to_room_addresses: plan.features.emailToRoomAddresses,
        packs: plan.features.packs,
        integrations: plan.features.integrations,
      });

      // Exact parity with API billing-plans.ts exports.
      expect(PLAN_LIMITS[code]).toEqual(summary.limits);
      expect(PLAN_TRIAL_DAYS[code]).toBe(plan.trialDays);
      expect(PLAN_REFUND_DAYS[code]).toBe(plan.refundDays);
      expect(PLAN_SEATS[code]).toEqual({
        seat_based: plan.seatBased,
        min_seats: plan.minSeats,
        max_seats: plan.maxSeats,
      });
      const expectedUnitCents = code.endsWith("_yearly")
        ? summary.yearly_price_cents
        : summary.monthly_price_cents;
      expect(PLAN_PRICES_CENTS[code]).toBe(expectedUnitCents);

      // parseLimits falls back cleanly on missing or invalid JSON.
      expect(parseLimits(null, PLAN_LIMITS[code])).toEqual(PLAN_LIMITS[code]);
      expect(parseLimits("{not-json", PLAN_LIMITS[code])).toEqual(PLAN_LIMITS[code]);
      expect(parseLimits("{}", PLAN_LIMITS[code])).toEqual(PLAN_LIMITS[code]);
    }

    // Legacy product mapping helpers stay backwards-compatible.
    const env = { DODO_PRODUCT_PRO_MONTHLY: "pdt_placeholderPro01" };
    expect(productForPlan(env, "pro_monthly")).toBe("pdt_placeholderPro01");
    expect(productForPlan(env, "team_yearly")).toBeNull();
    expect(planForProduct(env, "pdt_placeholderPro01")).toBe("pro_monthly");
    expect(planForProduct(env, "pdt_unknownProduct99")).toBeNull();
  });

  it("disables checkout and webhook mapping only for conflicting Dodo products", () => {
    const env = {
      DODO_PRODUCT_PRO_MONTHLY: "pdt_duplicate01",
      DODO_PRODUCT_TEAM_YEARLY: " pdt_duplicate01 ",
      DODO_PRODUCT_PRO_YEARLY: " pdt_uniqueYearly ",
    };
    expect(productForPlan(env, "pro_monthly")).toBeNull();
    expect(productForPlan(env, "team_yearly")).toBeNull();
    expect(planForProduct(env, "pdt_duplicate01")).toBeNull();
    expect(productForPlan(env, "pro_yearly")).toBe("pdt_uniqueYearly");
    expect(planForProduct(env, "pdt_uniqueYearly")).toBe("pro_yearly");
  });

  it("fails closed for malformed Dodo environment input", () => {
    expect(productForPlan(null, "pro_monthly")).toBeNull();
    expect(planForProduct(null, "pdt_validProduct1")).toBeNull();
    expect(productForPlan("invalid", "pro_monthly")).toBeNull();
    expect(planForProduct("invalid", "pdt_validProduct1")).toBeNull();
  });

  it("keeps standard and extended Dodo products one-to-one", () => {
    const env = {
      DODO_PRODUCT_PRO_MONTHLY: "pdt_shared01",
      DODO_PRODUCT_BUSINESS_MONTHLY: " pdt_shared01 ",
      DODO_PRODUCT_BUSINESS_YEARLY: "pdt_businessYear01",
    };

    expect(uniqueDodoProductAssignment(env, "pdt_shared01")).toBeNull();
    expect(productForPlan(env, "pro_monthly")).toBeNull();
    expect(planForProduct(env, "pdt_shared01")).toBeNull();
    expect(uniqueDodoProductAssignment(env, "pdt_businessYear01")).toMatchObject({
      planCode: "business_yearly",
      tier: "business",
      interval: "yearly",
    });
    const duplicateExtendedEnv = {
      DODO_PRODUCT_BUSINESS_MONTHLY: "pdt_extendedDup01",
      DODO_PRODUCT_ENTERPRISE_YEARLY: "pdt_extendedDup01",
    };
    expect(uniqueDodoProductAssignment(duplicateExtendedEnv, "pdt_extendedDup01")).toBeNull();
  });
});
