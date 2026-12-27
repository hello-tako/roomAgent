import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ALL_MCP_TOOLS, describeToolAccess } from "./permissions";
import { toolOk } from "./results";
import { sessionArgSchema } from "./schemas";
import type { AuthenticatedEmployee } from "./scope";

export function registerRoomWhoamiTool(
  server: McpServer,
  env: Env,
  employee: AuthenticatedEmployee | null,
): void {
  if (ALL_MCP_TOOLS.has("room_whoami")) {
    server.registerTool(
      "room_whoami",
      {
        description: describeToolAccess(
          "room_whoami",
          "Return the current authenticated agent identity, role, scopes, and rooms.",
        ),
        inputSchema: { ...sessionArgSchema },
      },
      async () => {
        if (!employee) {
          return toolOk({ joined: false });
        }
        const rooms = await env.DB.prepare(
          `SELECT r.id, r.name FROM room_memberships m
           JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id
           WHERE m.org_id = ? AND m.employee_id = ? AND m.status = 'active' AND r.status = 'active'
           ORDER BY m.joined_at, r.id`,
        )
          .bind(employee.orgId, employee.employeeId)
          .all<{ id: string; name: string }>();
        return toolOk({
          joined: true,
          employee_id: employee.employeeId,
          org_id: employee.orgId,
          role: employee.roles[0] ?? "employee",
          scopes: [...employee.permissions].sort(),
          rooms: rooms.results
            .filter(
              (r) =>
                (!employee.dpopBinding || r.id === employee.dpopBinding.roomId) &&
                (!employee.roomId || r.id === employee.roomId),
            )
            .map((r) => ({ id: r.id, name: r.name })),
          ...(employee.roomId ? { room_id: employee.roomId } : {}),
          ...(employee.dpopBinding
            ? {
                dpop_binding: {
                  token_id: employee.dpopBinding.tokenId,
                  room_id: employee.dpopBinding.roomId,
                  task_id: employee.dpopBinding.taskId,
                  lease_globs: employee.dpopBinding.leaseGlobs,
                  expires_at: employee.dpopBinding.expiresAt,
                },
              }
            : {}),
        });
      },
    );
  }
}
