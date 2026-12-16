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
  W4_PACKS_ENGINE_ENABLED: "0",
  W4_GALLERY_ENABLED: "0",
  W4_CUSTOM_PACKS_ENABLED: "0",
  W4_COMMERCE_APPROVAL_GATE_ENABLED: "0",
  W4_RESEARCH_CITATIONS_ENABLED: "0",
  W4_PACK_DEV_ENABLED: "0",
  W4_PACK_CREATOR_ENABLED: "0",
  W4_PACK_COMMERCE_ENABLED: "0",
  W4_PACK_RESEARCH_ENABLED: "0",
  W4_PACK_SUPPORT_ENABLED: "0",
  W4_PACK_AGENCY_ENABLED: "0",
  W4_PACK_EDUCATION_ENABLED: "0",
  W4_PACK_LOCALIZATION_ENABLED: "0",
  W5_CHAT_CONNECTORS_ENABLED: "0",
  W5_TOOL_CONNECTORS_ENABLED: "0",
  W5_PUBLIC_API_SDK_ENABLED: "0",
  W5_MARKETPLACE_ENABLED: "0",
  MARKETPLACE_REVSHARE_ENABLED: "0",
  W7_METERING_V2_ENABLED: "0",
  BILLING_OVERAGE_ENABLED: "0",
  W7_DODO_LIFECYCLE_ENABLED: "0",
  W7_ENTITLEMENTS_V2_ENABLED: "0",
  W7_TEAM_RBAC_V2_ENABLED: "0",
  BILLING_EXTENDED_PLANS_ENABLED: "0",
  W7_ENTERPRISE_ENABLED: "0",
  DATA_RESIDENCY_ENABLED: "0",
  W7_ADMIN_OPS_ENABLED: "0",
  W7_PRIVACY_ANALYTICS_ENABLED: "0",
  W7_REFERRALS_ENABLED: "0",
  W8_DOCS_V2_ENABLED: "0",
  W8_PUBLIC_STATUS_ENABLED: "0",
  W8_SYSTEM_EMAILS_ENABLED: "0",
  V9_EDGE_PERF_ENABLED: "0",
  V9_STREAMING_ENABLED: "0",
  V9_STARTER_AGENT_ENABLED: "0",
  V9_ONECLICK_CONNECT_ENABLED: "0",
  V9_GLASSBOX_STREAM_ENABLED: "0",
  V9_WEBAUTHN_STEPUP_ENABLED: "0",
  V9_AGENT_FIREWALL_V2_ENABLED: "0",
  V9_CLOUD_WORKTREES_ENABLED: "0",
  V9_ABAC_SIMULATOR_ENABLED: "0",
  V9_FINOPS_ROUTER_KMS_V2_ENABLED: "0",
  V9_DPOP_MERKLE_ADMIN2_ENABLED: "0",
  V9_ECOSYSTEM_2WAY_ENABLED: "0",
  V9_OTEL_EVAL_GATE_ENABLED: "0",
  V9_PUBLIC_REPLAY_PLG_ENABLED: "0",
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
