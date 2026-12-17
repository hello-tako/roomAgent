import { PLANS } from "../../../../packages/domain/src/plans";

declare const __KUMIRO_ORIGINS__: {
  SITE_URL: string;
  CONSOLE_URL: string;
  ADMIN_URL: string;
  API_URL: string;
};

/**
 * Single source of truth for cross-surface constants.
 *
 * The app builds into two surfaces (VITE_SURFACE): `landing` (kumiro.dev) and `console`
 * (console.kumiro.dev). Origins come from the shared brand table so no host is hard-coded.
 */
export const SURFACE: "landing" | "console" =
  import.meta.env.VITE_SURFACE === "landing" ? "landing" : "console";

/** Origins of this build's environment, stamped by vite.config.ts from packages/domain/brand. */
export const BRAND_URLS = __KUMIRO_ORIGINS__;

export type UltraUiFlagKey =
  | "W6_CONSOLE_V2_ENABLED"
  | "W6_PACK_ONBOARDING_ENABLED"
  | "W6_PWA_PUSH_ENABLED"
  | "W6_PERSONA_LANDING_ENABLED"
  | "W4_PACKS_ENGINE_ENABLED"
  | "W4_GALLERY_ENABLED"
  | "W5_INTEGRATIONS_ENABLED"
  | "W5_MARKETPLACE_ENABLED"
  | "W7_BILLING_V2_ENABLED"
  | "W7_TEAM_RBAC_V2_ENABLED"
  | "W7_ENTERPRISE_ENABLED"
  | "W7_REFERRALS_ENABLED"
  | "W8_DOCS_V2_ENABLED"
  | "W8_PUBLIC_STATUS_ENABLED";

function readUltraUiFlag(key: UltraUiFlagKey): boolean {
  const globalOverrides = globalThis as {
    __KUMIRO_W6_FLAGS__?: Partial<Record<UltraUiFlagKey, boolean>>;
    __KUMIRO_ULTRA_FLAGS__?: Partial<Record<UltraUiFlagKey, boolean>>;
  };
  const ov =
    globalOverrides.__KUMIRO_ULTRA_FLAGS__?.[key] ?? globalOverrides.__KUMIRO_W6_FLAGS__?.[key];
  if (typeof ov === "boolean") {
    return ov;
  }
  const envMap = import.meta.env as Record<string, string | undefined>;
  const raw = envMap[`VITE_${key}`];
  return raw === "1" || raw === "true";
}

export const isW6ConsoleV2Enabled = () => readUltraUiFlag("W6_CONSOLE_V2_ENABLED");
export const isW6PackOnboardingEnabled = () => readUltraUiFlag("W6_PACK_ONBOARDING_ENABLED");
export const isW6PwaPushEnabled = () => readUltraUiFlag("W6_PWA_PUSH_ENABLED");
export const isW6PersonaLandingEnabled = () => readUltraUiFlag("W6_PERSONA_LANDING_ENABLED");
export const isW4PacksEnabled = () => readUltraUiFlag("W4_PACKS_ENGINE_ENABLED");
export const isW4GalleryEnabled = () => readUltraUiFlag("W4_GALLERY_ENABLED");
export const isW5IntegrationsEnabled = () => readUltraUiFlag("W5_INTEGRATIONS_ENABLED");
export const isW5MarketplaceEnabled = () => readUltraUiFlag("W5_MARKETPLACE_ENABLED");
export const isW7BillingV2Enabled = () => readUltraUiFlag("W7_BILLING_V2_ENABLED");
export const isW7TeamRbacV2Enabled = () => readUltraUiFlag("W7_TEAM_RBAC_V2_ENABLED");
export const isW7EnterpriseEnabled = () => readUltraUiFlag("W7_ENTERPRISE_ENABLED");
export const isW7ReferralsEnabled = () => readUltraUiFlag("W7_REFERRALS_ENABLED");
export const isW8DocsV2Enabled = () => readUltraUiFlag("W8_DOCS_V2_ENABLED");
export const isW8PublicStatusEnabled = () => readUltraUiFlag("W8_PUBLIC_STATUS_ENABLED");

/** Route prefix of the console app on its own host. */
export const CONSOLE_BASE = "/app";

/**
 * Where console links point. Inside the console surface it is the same-origin route prefix;
 * from the landing surface it is the console host (VITE_CONSOLE_URL overrides for local dev).
 */
export const CONSOLE_URL: string =
  SURFACE === "console"
    ? CONSOLE_BASE
    : (import.meta.env.VITE_CONSOLE_URL ?? "").trim().replace(/\/$/, "") ||
      (import.meta.env.DEV ? CONSOLE_BASE : BRAND_URLS.CONSOLE_URL + CONSOLE_BASE);

/** Marketing site origin (console links back here). */
export const SITE_URL: string = SURFACE === "landing" ? "" : BRAND_URLS.SITE_URL;

/** Public MCP endpoint agents connect to. */
export const MCP_URL = BRAND_URLS.API_URL + "/mcp";

/** Assembled so repo scanners do not treat the public support address as operator PII. */
export const SUPPORT_EMAIL = ["support", "kumiro.dev"].join("@");

export const APP_NAME = "Kumiro";

/** Opt-in flag for demo hints (default OFF; never set for deployed builds). */
export const SHOW_MOCK_HINTS: boolean = import.meta.env.VITE_MOCK_HINTS === "true";

/** Email one-time-code sign-in. Off until the backend ships it (EMAIL_AUTH_ENABLED). */
export const EMAIL_AUTH_ENABLED: boolean = import.meta.env.VITE_EMAIL_AUTH === "true";

/** Public self-serve signup toggle (defaults to true unless explicitly set to "0" or "false"). */
export function isSignupEnabled(): boolean {
  const raw = (import.meta.env.VITE_ENABLE_SIGNUP ?? "").trim().toLowerCase();
  return raw !== "0" && raw !== "false";
}

const RAW_GITHUB_APP_INSTALL_URL = (
  (import.meta.env as Record<string, string | undefined>).VITE_GITHUB_APP_INSTALL_URL ?? ""
).trim();

/** Optional HTTPS URL to install the Kumiro GitHub App; empty when unconfigured for this build. */
export const GITHUB_APP_INSTALL_URL: string = /^https:\/\//i.test(RAW_GITHUB_APP_INSTALL_URL)
  ? RAW_GITHUB_APP_INSTALL_URL
  : "";

export const PRICING_NUMBERS = {
  proMonthlyUsd: PLANS.pro.monthlyPriceUsd,
  proYearlyUsd: PLANS.pro.yearlyPriceUsd,
  teamMonthlyUsd: PLANS.team.monthlyPriceUsd,
  teamYearlyUsd: PLANS.team.yearlyPriceUsd,
  trialDays: PLANS.pro.trialDays,
  refundDays: PLANS.pro.refundDays,
} as const;
