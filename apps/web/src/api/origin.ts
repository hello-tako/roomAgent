import { BRAND_URLS, SURFACE } from "../shared/constants";

const BFF_CONSOLE_HOSTS = new Set(["console.kumiro.dev", "console-staging.kumiro.dev"]);
const DEFAULT_CONSOLE_ORIGIN = "https://console.kumiro.dev";

/** True when the console runs in a browser host backed by the same-origin `/api/*` BFF proxy. */
export function isBffConsoleBrowser(): boolean {
  const envMap = import.meta.env as Record<string, string | undefined>;
  if (envMap.VITE_USE_BFF_PROXY === "0") return false;
  if (typeof window === "undefined") return false;
  const hostname = typeof window.location?.hostname === "string" ? window.location.hostname : "";
  if (BFF_CONSOLE_HOSTS.has(hostname)) return true;
  return SURFACE === "console" && hostname.length > 0 && envMap.VITE_USE_BFF_PROXY === "1";
}

/** Resolves the API base: `"/api"` on same-origin BFF console hosts, else `BRAND_URLS.API_URL`. */
export function resolveConsoleApiUrl(): string {
  return isBffConsoleBrowser() ? "/api" : BRAND_URLS.API_URL;
}

export const CONSOLE_API_URL: string = resolveConsoleApiUrl();

/** Callers supply a relative, same-API path; never forward a session to a URL in data. */
export function apiHref(path: string, base: string = resolveConsoleApiUrl()): string {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\"))
    throw new Error("Expected an API path");
  if (base.startsWith("/")) {
    if (base.startsWith("//") || base.includes("\\")) throw new Error("Invalid API base");
    const rawOrigin =
      typeof window !== "undefined" && typeof window.location?.origin === "string"
        ? window.location.origin
        : "";
    const fallbackOrigin = rawOrigin && rawOrigin !== "null" ? rawOrigin : DEFAULT_CONSOLE_ORIGIN;
    const originUrl = new URL(fallbackOrigin);
    const prefix = base.replace(/\/+$/, "");
    const url = new URL(`${prefix}${path}`, originUrl.origin);
    if (url.origin !== originUrl.origin) throw new Error("Invalid API origin");
    return url.href;
  }
  const baseUrl = new URL(base);
  const prefix = baseUrl.pathname.replace(/\/+$/, "");
  const url = new URL(`${prefix}${path}`, baseUrl.origin);
  if (url.origin !== baseUrl.origin) throw new Error("Invalid API origin");
  return url.href;
}
