import { brandEnvironment, brandUrls } from "../../../../packages/domain/src/brand";
export const CONSOLE_API_URL = brandUrls(
  brandEnvironment(import.meta.env.VITE_BRAND_ENV, import.meta.env.DEV),
).API_URL;
/** Callers supply a relative, same-API path; never forward a session to a URL in data. */
export function apiHref(path: string) {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\"))
    throw new Error("Expected an API path");
  const url = new URL(path, CONSOLE_API_URL);
  if (url.origin !== CONSOLE_API_URL) throw new Error("Invalid API origin");
  return url.href;
}
export function socketHref(path: string) {
  const url = new URL(apiHref(path));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}
