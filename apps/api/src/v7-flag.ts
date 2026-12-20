import type { Context, Next } from "hono";
import { isV7GatewayEnabled } from "@ai-company/domain";

export { isV7GatewayEnabled };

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
