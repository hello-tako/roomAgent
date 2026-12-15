import type { Context, MiddlewareHandler, Next } from "hono";

export const ULTRA_FLAGS = {
  W1_OBSERVABILITY_ADMIN_ENABLED: "0",
  W1_RATE_LIMIT_ENABLED: "0",
  W1_IMMUTABLE_AUDIT_ENABLED: "0",
  W1_PRIVACY_LIFECYCLE_ENABLED: "0",
  W1_SECURITY_HARDENING_ENABLED: "0",
  W2_AGENT_DIRECTORY_ENABLED: "0",
  W2_MCP_MODERN_ENABLED: "0",
  W2_MEMORY_SEARCH_ENABLED: "0",
  W2_DAG_PLANNER_ENABLED: "0",
  W2_COST_GUARD_ENABLED: "0",
  W2_RISKY_APPROVALS_ENABLED: "0",
  W2_SCHEDULES_ENABLED: "0",
  W2_CF_SANDBOX_ENABLED: "0",
  W3_CRDT_COLLAB_ENABLED: "0",
  W3_RICH_ARTIFACTS_ENABLED: "0",
  W3_ARTIFACT_REVIEW_ENABLED: "0",
  W3_THREADS_ENABLED: "0",
  W3_SHARE_EXPORT_ENABLED: "0",
  W6_CONSOLE_V2_ENABLED: "0",
  W6_PACK_ONBOARDING_ENABLED: "0",
  W6_PWA_PUSH_ENABLED: "0",
  W6_PERSONA_LANDING_ENABLED: "0",
} as const;

export type UltraFlagName = keyof typeof ULTRA_FLAGS;

type ApiVars = { Bindings: Env; Variables: { requestId: string } };

/** Returns true ONLY when the named Wave flag on env is strictly `"1"`. */
export function isUltraFlagEnabled(env: unknown, flag: string): boolean {
  if (!env || typeof env !== "object") {
    return false;
  }
  return (env as Record<string, unknown>)[flag] === "1";
}

/** Hono middleware gating a route behind a Wave feature flag (404 FEATURE_DISABLED when off). */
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
