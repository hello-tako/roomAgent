import { isId } from "@ai-company/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { mapRoomDeny } from "./errors";
import { formatEventForMcp } from "./events";
import { ALL_MCP_TOOLS, describeToolAccess } from "./permissions";
import { toolErr, toolOk } from "./results";
import { sessionArgSchema } from "./schemas";
import { isAuthenticatedEmployee, verifyEmployeeScope, type AuthenticatedEmployee } from "./scope";

export function registerRoomHistoryTool(
  server: McpServer,
  env: Env,
  employee: AuthenticatedEmployee | null,
): void {
  if (ALL_MCP_TOOLS.has("room_history")) {
    server.registerTool(
      "room_history",
      {
        description: describeToolAccess(
          "room_history",
          "Read recent or older events from a room in chronological order.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          before_seq: z.number().int().min(0).optional(),
          limit: z.number().int().min(1).max(100).optional().default(50),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const log = await env.ROOM.getByName(`room:${employee.orgId}:${args.room_id}`).history({
          orgId: employee.orgId,
          roomId: args.room_id,
          actorType: "employee",
          actorId: employee.employeeId,
          beforeSeq: args.before_seq ?? null,
          limit: args.limit,
        });
        if (log.decision !== "ALLOW") {
          const mapped = mapRoomDeny(log.reason);
          return toolErr(mapped.code, mapped.message);
        }
        return toolOk({
          events: log.events.map(formatEventForMcp),
        });
      },
    );
  }
}
