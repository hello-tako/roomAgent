import { brandUrls, origins, type BrandEnvironment } from "../../../../packages/domain/src/brand";
import { resolveSiteUrl } from "../site-url";
export function config(env: Record<string, string | undefined>) {
  const name = env.VITE_BRAND_ENV || env.BRAND_ENV || "staging";
  if (!Object.hasOwn(origins, name)) throw new Error("Unknown landing brand environment");
  const preset = brandUrls(name as BrandEnvironment);
  const site = resolveSiteUrl(env.VITE_SITE_URL || env.SITE_URL || preset.SITE_URL);
  const api = resolveSiteUrl(env.VITE_API_URL || env.API_URL || preset.API_URL);
  const key = (env.PUBLIC_TURNSTILE_SITE_KEY || env.VITE_TURNSTILE_SITE_KEY || "").trim();
  if (key && !/^[A-Za-z0-9_-]{1,120}$/.test(key))
    throw new Error("Invalid public Turnstile site key");
  return { site, api, key };
}
export type SiteConfig = ReturnType<typeof config>;
