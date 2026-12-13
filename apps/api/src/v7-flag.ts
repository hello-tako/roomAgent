import type { Context, Next } from "hono";
import { flagOn } from "./billing-plans";

type EnvWithV7 = Env & { V7_GATEWAY_ENABLED?: string };

/**
 * Returns true only when V7_GATEWAY_ENABLED is explicitly enabled ("1" / "true").
 * Defaults to OFF so production stays safely on V6 until explicitly enabled.
 */
export function isV7GatewayEnabled(env: Env): boolean {
  return flagOn((env as EnvWithV7).V7_GATEWAY_ENABLED);
}

export async function requireV7Gateway(
  c: Context<{ Bindings: Env; Variables: { requestId: string } }>,
  next: Next,
): Promise<Response | void> {
  if (!isV7GatewayEnabled(c.env)) {
    return c.json(
      {
        error: {
          code: "FEATURE_DISABLED",
          message: "V7 gateway feature is disabled.",
          request_id: c.get("requestId"),
        },
      },
      404,
    );
  }
  await next();
}
