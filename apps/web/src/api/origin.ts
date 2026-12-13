import { BRAND_URLS } from "../shared/constants";

export const CONSOLE_API_URL = BRAND_URLS.API_URL;

/** Callers supply a relative, same-API path; never forward a session to a URL in data. */
export function apiHref(path: string, base: string = CONSOLE_API_URL) {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\"))
    throw new Error("Expected an API path");
  const url = new URL(path, base);
  if (url.origin !== new URL(base).origin) throw new Error("Invalid API origin");
  return url.href;
}
