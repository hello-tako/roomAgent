import type { Context, MiddlewareHandler, Next } from "hono";
import {
  LEGACY_FLAG_TO_RELEASE_BUNDLE,
  PRODUCT_RELEASE_FLAGS,
  PRODUCT_RELEASE_FLAG_GROUPS,
  ULTRA_FLAGS,
  isUltraFlagEnabled,
  type ProductReleaseFlagName,
  type UltraFlagName,
} from "@ai-company/domain";

export {
  LEGACY_FLAG_TO_RELEASE_BUNDLE,
  PRODUCT_RELEASE_FLAGS,
  PRODUCT_RELEASE_FLAG_GROUPS,
  ULTRA_FLAGS,
  isUltraFlagEnabled,
  type ProductReleaseFlagName,
  type UltraFlagName,
};

type ApiVars = { Bindings: Env; Variables: { requestId: string } };

/** Hono middleware gating a route behind a Wave/Product feature flag (404 FEATURE_DISABLED when off). */
export function requireUltraFlag(flag: string): MiddlewareHandler<ApiVars> {
  return async (c: Context<ApiVars>, next: Next): Promise<Response | void> => {
    if (!isUltraFlagEnabled(c.env, flag)) {
      return c.json(
        {
          error: {
            code: "FEATURE_DISABLED",
            message: "Feature is disabled.",
            request_id: c.get("requestId"),
          },
        },
        404,
      );
    }
    await next();
  };
}
