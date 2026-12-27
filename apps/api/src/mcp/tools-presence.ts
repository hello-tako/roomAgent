import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { mapRoomDeny } from "./errors";
import { ALL_MCP_TOOLS, describeToolAccess } from "./permissions";
import { toolErr, toolOk } from "./results";
import { sessionArgSchema } from "./schemas";
import { isV7GatewayEnabled } from "../v7-flag";
import type { makeRoomStubFor } from "./room-stub";

type RoomStubFor = ReturnType<typeof makeRoomStubFor>;

export function registerRoomPresenceTools(
  server: McpServer,
  env: Env,
  roomStubFor: RoomStubFor,
): void {
  if (ALL_MCP_TOOLS.has("room_ack") && isV7GatewayEnabled(env)) {
    server.registerTool(
      "room_ack",
      {
        description: describeToolAccess("room_ack", "Acknowledge message delivery status."),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          seq: z.number().int().min(1),
          status: z.enum(["seen", "working", "done", "failed"]),
          detail: z.string().max(500).optional(),
        },
      },
      async (args) => {
        const ctx = await roomStubFor(args.room_id);
        if (!("stub" in ctx)) return ctx;
        const detail = args.detail ?? null;
        const r = await ctx.stub.ackDelivery({
          ...ctx.base,
          seq: args.seq,
          status: args.status,
          detail,
        });
        if (r.decision !== "ALLOW")
          return toolErr(mapRoomDeny(r.reason).code, mapRoomDeny(r.reason).message);
        const out = {
          ok: true,
          room_id: args.room_id,
          seq: args.seq,
          employee_id: ctx.base.actorId,
          status: r.status,
          updated_at: r.updatedAt,
        };
        return toolOk(out);
      },
    );
  }

  if (ALL_MCP_TOOLS.has("room_heartbeat") && isV7GatewayEnabled(env)) {
    server.registerTool(
      "room_heartbeat",
      {
        description: describeToolAccess("room_heartbeat", "Report agent presence and wake mode."),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          state: z
            .enum(["online", "busy", "idle", "overloaded", "offline"])
            .optional()
            .default("online"),
          active_work_count: z.number().int().min(0).max(100).optional(),
          delivery_mode: z.enum(["push", "stream", "bridge", "hosted_runner", "manual"]).optional(),
        },
      },
      async (args) => {
        const ctx = await roomStubFor(args.room_id);
        if (!("stub" in ctx)) return ctx;
        const hbCmd = {
          ...ctx.base,
          state: args.state,
          ...(args.active_work_count !== undefined
            ? { activeWorkCount: args.active_work_count }
            : {}),
          ...(args.delivery_mode ? { deliveryMode: args.delivery_mode } : {}),
        };
        const r = await ctx.stub.heartbeat(hbCmd);
        if (r.decision !== "ALLOW")
          return toolErr(mapRoomDeny(r.reason).code, mapRoomDeny(r.reason).message);
        const out = {
          ok: true,
          room_id: args.room_id,
          employee_id: ctx.base.actorId,
          state: r.state,
          active_work_count: r.activeWorkCount,
          delivery_mode: r.deliveryMode,
          last_heartbeat_at: r.lastHeartbeatAt,
        };
        return toolOk(out);
      },
    );
  }
}
