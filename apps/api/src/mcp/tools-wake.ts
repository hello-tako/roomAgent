import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isV7GatewayEnabled } from "../v7-flag";
import { subscribeMcpEvents, unsubscribeMcpEvents } from "../v11-mcp-events";
import { mapRoomDeny } from "./errors";
import { ALL_MCP_TOOLS, describeToolAccess } from "./permissions";
import { toolErr, toolOk } from "./results";
import { sessionArgSchema } from "./schemas";
import type { makeRoomStubFor } from "./room-stub";
import type { AuthenticatedEmployee } from "./scope";

export function registerWakeConfigureTool(
  server: McpServer,
  env: Env,
  employee: AuthenticatedEmployee | null,
  roomStubFor: ReturnType<typeof makeRoomStubFor>,
): void {
  if (ALL_MCP_TOOLS.has("wake_configure") && isV7GatewayEnabled(env)) {
    server.registerTool(
      "wake_configure",
      {
        description: describeToolAccess(
          "wake_configure",
          "Configure this employee's wake mode. Webhook mode uses the verified MCP event subscription path.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          mode: z.enum(["pull_only", "webhook"]),
          callback_url: z.string().url().optional(),
          events: z.array(z.string()).min(1).max(10).optional(),
          ttl_seconds: z.number().int().min(300).max(604800).optional(),
          secret: z.string().min(16).optional(),
        },
      },
      async (args) => {
        const ctx = await roomStubFor(args.room_id);
        if (!("stub" in ctx)) return ctx;
        if (args.mode === "pull_only") {
          const existing = await env.DB.prepare(
            `SELECT id FROM v11_mcp_event_subscriptions
           WHERE org_id = ? AND room_id = ? AND employee_id = ? AND status = 'active'`,
          )
            .bind(employee!.orgId, args.room_id, employee!.employeeId)
            .all<{ id: string }>();
          await Promise.all(
            (existing.results ?? []).map((row) =>
              unsubscribeMcpEvents(env, {
                orgId: employee!.orgId,
                employeeId: employee!.employeeId,
                subscriptionId: row.id,
              }),
            ),
          );
          const heartbeat = await ctx.stub.heartbeat({
            ...ctx.base,
            state: "online",
            deliveryMode: "stream",
          });
          if (heartbeat.decision !== "ALLOW")
            return toolErr(
              mapRoomDeny(heartbeat.reason).code,
              mapRoomDeny(heartbeat.reason).message,
            );
          return toolOk({ ok: true, room_id: args.room_id, mode: "pull_only" });
        }
        if (!args.callback_url)
          return toolErr("VALIDATION", "callback_url is required for webhook mode.");
        const result = await subscribeMcpEvents(env, {
          orgId: employee!.orgId,
          roomId: args.room_id,
          employeeId: employee!.employeeId,
          callbackUrl: args.callback_url,
          events: args.events ?? [
            "room.message.mentioned",
            "task.created",
            "task.assigned",
            "task.updated",
          ],
          ...(args.ttl_seconds === undefined ? {} : { ttlSeconds: args.ttl_seconds }),
          ...(args.secret === undefined ? {} : { secret: args.secret }),
        });
        if (!result.ok)
          return toolErr(
            result.status === 400 ? "VALIDATION" : "FORBIDDEN",
            result.message,
            undefined,
            {
              reason: result.code,
            },
          );
        return toolOk({
          ok: true,
          room_id: args.room_id,
          mode: "webhook",
          subscription_id: result.subscription_id,
          events: result.events,
          callback_url: result.callback_url,
          refresh_before: result.refresh_before,
          secret: result.secret,
        });
      },
    );
  }
}
