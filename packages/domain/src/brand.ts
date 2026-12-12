export const BRAND = "Kumiro";
export const origins = {
  local: {
    SITE_URL: "http://127.0.0.1:5174",
    CONSOLE_URL: "http://127.0.0.1:5173",
    ADMIN_URL: "http://127.0.0.1:5175",
    API_URL: "http://127.0.0.1:8787",
  },
  staging: {
    SITE_URL: "https://landing-staging.tungjp.store",
    CONSOLE_URL: "https://console-staging.tungjp.store",
    ADMIN_URL: "https://admin-staging.tungjp.store",
    API_URL: "https://api-staging.tungjp.store",
  },
  "staging-kumiro": {
    SITE_URL: "https://staging.kumiro.dev",
    CONSOLE_URL: "https://console-staging.kumiro.dev",
    ADMIN_URL: "https://admin-staging.kumiro.dev",
    API_URL: "https://api-staging.kumiro.dev",
  },
  "prod-kumiro": {
    SITE_URL: "https://kumiro.dev",
    CONSOLE_URL: "https://console.kumiro.dev",
    ADMIN_URL: "https://admin.kumiro.dev",
    API_URL: "https://api.kumiro.dev",
  },
} as const;
export type BrandEnvironment = keyof typeof origins;
export function brandUrls(env: BrandEnvironment) {
  return origins[env];
}

export function brandEnvironment(value: unknown, development = false): BrandEnvironment {
  if (
    value === "local" ||
    value === "staging" ||
    value === "staging-kumiro" ||
    value === "prod-kumiro"
  )
    return value;
  if (value !== undefined && value !== "") throw new Error("Unknown brand environment");
  return development ? "local" : "staging";
}
