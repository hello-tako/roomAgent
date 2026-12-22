import { describe, expect, it } from "vitest";
import { enforcementEnabled } from "../src/entitlements";
import {
  LEGACY_FLAG_TO_RELEASE_BUNDLE,
  PRODUCT_RELEASE_FLAGS,
  PRODUCT_RELEASE_FLAG_GROUPS,
  ULTRA_FLAGS,
  isUltraFlagEnabled,
} from "../src/ultra-flags";
import { isV7GatewayEnabled } from "../src/v7-flag";
import { isW1PrivacyLifecycleEnabled } from "../src/w1-privacy";
import { isW1SecurityHardeningEnabled } from "../src/w1-security";

describe("V14-004 10 Product Release Flags consolidation", () => {
  it("exposes exactly 10 product release flags, all default-off", () => {
    const keys = Object.keys(PRODUCT_RELEASE_FLAGS);
    expect(keys).toHaveLength(10);
    for (const key of keys) {
      expect(PRODUCT_RELEASE_FLAGS[key as keyof typeof PRODUCT_RELEASE_FLAGS]).toBe("0");
      expect(ULTRA_FLAGS[key as keyof typeof ULTRA_FLAGS]).toBe("0");
    }
  });

  it("inherits legacy flags from their Product Release Flag bundle and fails closed on any defined non-1 value", () => {
    for (const [bundle, legacyFlags] of Object.entries(PRODUCT_RELEASE_FLAG_GROUPS)) {
      for (const legacy of legacyFlags) {
        expect(LEGACY_FLAG_TO_RELEASE_BUNDLE[legacy]).toBe(bundle);
        expect(isUltraFlagEnabled({}, legacy)).toBe(false);
        expect(isUltraFlagEnabled({ [bundle]: "1" }, legacy)).toBe(true);
        // Any explicit non-"1" value must override parent bundle "1" (fail-closed)
        for (const explicitOff of ["0", "false", "", "off"]) {
          expect(isUltraFlagEnabled({ [bundle]: "1", [legacy]: explicitOff }, legacy)).toBe(false);
        }
        // Explicit "1" must enable even when parent bundle is "0"
        expect(isUltraFlagEnabled({ [bundle]: "0", [legacy]: "1" }, legacy)).toBe(true);
      }
    }
  });

  it("never silently enables explicit opt-in commercial/residency flags from any bundle", () => {
    const allBundlesOn = Object.fromEntries(
      Object.keys(PRODUCT_RELEASE_FLAGS).map((k) => [k, "1"]),
    );
    for (const optInFlag of [
      "BILLING_OVERAGE_ENABLED",
      "BILLING_EXTENDED_PLANS_ENABLED",
      "DATA_RESIDENCY_ENABLED",
      "MARKETPLACE_REVSHARE_ENABLED",
    ]) {
      expect(LEGACY_FLAG_TO_RELEASE_BUNDLE[optInFlag]).toBeUndefined();
      expect(isUltraFlagEnabled(allBundlesOn, optInFlag)).toBe(false);
      expect(isUltraFlagEnabled({ ...allBundlesOn, [optInFlag]: "1" }, optInFlag)).toBe(true);
    }
  });

  it("wires security, privacy, gateway, and entitlements helpers consistently to release bundles without split-brain", () => {
    expect(isV7GatewayEnabled({})).toBe(false);
    expect(isV7GatewayEnabled({ CORE_GATEWAY_ENABLED: "1" })).toBe(true);
    expect(isV7GatewayEnabled({ CORE_GATEWAY_ENABLED: "1", V7_GATEWAY_ENABLED: "0" })).toBe(false);
    expect(isV7GatewayEnabled({ CORE_GATEWAY_ENABLED: "1", V7_GATEWAY_ENABLED: "false" })).toBe(
      false,
    );
    expect(isV7GatewayEnabled({ V7_GATEWAY_ENABLED: "1" })).toBe(true);

    expect(isW1SecurityHardeningEnabled({ CORE_GATEWAY_ENABLED: "1" } as unknown as Env)).toBe(
      true,
    );
    expect(
      isW1SecurityHardeningEnabled({
        CORE_GATEWAY_ENABLED: "1",
        W1_SECURITY_HARDENING_ENABLED: "0",
      } as unknown as Env),
    ).toBe(false);
    expect(isW1PrivacyLifecycleEnabled({ CORE_GATEWAY_ENABLED: "1" } as unknown as Env)).toBe(true);

    expect(enforcementEnabled({})).toBe(false);
    expect(enforcementEnabled({ COMMERCIAL_BILLING_ENABLED: "1" })).toBe(true);
    expect(enforcementEnabled({ COMMERCIAL_BILLING_ENABLED: "1", BILLING_ENABLED: "0" })).toBe(
      false,
    );
    expect(enforcementEnabled({ COMMERCIAL_BILLING_ENABLED: "1", BILLING_ENABLED: "false" })).toBe(
      false,
    );
    expect(
      enforcementEnabled({ COMMERCIAL_BILLING_ENABLED: "1", W7_ENTITLEMENTS_V2_ENABLED: "0" }),
    ).toBe(false);
    expect(enforcementEnabled({ BILLING_ENABLED: "0", W7_ENTITLEMENTS_V2_ENABLED: "1" })).toBe(
      true,
    );
  });
});
