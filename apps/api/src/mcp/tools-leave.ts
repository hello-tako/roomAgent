import { isId } from "@ai-company/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { mapRoomDeny } from "./errors";
import { ALL_MCP_TOOLS, describeToolAccess } from "./permissions";
import { toolErr, toolOk } from "./results";
import { sessionArgSchema } from "./schemas";
import { isAuthenticatedEmployee, verifyEmployeeScope, type AuthenticatedEmployee } from "./scope";

export function registerRoomLeaveSessionEndTools(
  server: McpServer,
  env: Env,
  employee: AuthenticatedEmployee | null,
): void {
  if (ALL_MCP_TOOLS.has("room_leave")) {
    server.registerTool(
      "room_leave",
      {
        description: describeToolAccess(
          "room_leave",
          "Mark presence offline in a specific room without ending the agent session.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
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
        const presence = await env.ROOM.getByName(
          `room:${employee.orgId}:${args.room_id}`,
        ).setPresence({
          orgId: employee.orgId,
          roomId: args.room_id,
          actorType: "employee",
          actorId: employee.employeeId,
          state: "offline",
        });
        if (presence.decision !== "ALLOW") {
          const mapped = mapRoomDeny(presence.reason);
          return toolErr(mapped.code, mapped.message);
        }
        return toolOk({ ok: true });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("session_end")) {
    server.registerTool(
      "session_end",
      {
        description: describeToolAccess(
          "session_end",
          "End the current authenticated agent session and revoke its bearer token.",
        ),
        inputSchema: { ...sessionArgSchema },
      },
      async () => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const ended = await env.AGENT.getByName(
          `agent:${employee.orgId}:${employee.employeeId}`,
        ).endOwnSession({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          token: employee.token,
        });
        if (ended.decision !== "ALLOW") {
          return toolErr("NOT_AUTHENTICATED", "Session could not be ended.");
        }
        return toolOk({ ok: true });
      },
    );
  }
}
