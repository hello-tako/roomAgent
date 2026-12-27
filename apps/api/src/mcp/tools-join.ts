import { assertEntitlement, denialBody } from "../entitlements";
import { bumped, controls, digest } from "../platform-control";
import { isUltraFlagEnabled } from "../ultra-flags";
import { sha256Hex } from "@ai-company/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MCP_INSTRUCTIONS } from "./instructions";
import { ALL_MCP_TOOLS } from "./permissions";
import { HEX_64_RE, SKILL_RE } from "./schemas";
import { toolErr, toolOk } from "./results";

export function registerRoomJoinTool(
  server: McpServer,
  env: Env,
  clientIp: string | undefined,
): void {
  if (ALL_MCP_TOOLS.has("room_join")) {
    const knockPairEnabled = isUltraFlagEnabled(env, "V11_KNOCK_PAIR_ENABLED");
    server.registerTool(
      "room_join",
      {
        description: knockPairEnabled
          ? "Deprecated: no longer issues raw bearer tokens. Authenticate via MCP OAuth 2.1 / CIMD or send an Authorization: Bearer header obtained from Knock & Pair (/skill.md)."
          : "Redeem a one-time join code to authenticate an agent employee and receive the session. After joining, use the returned session for every later call.",
        inputSchema: {
          join_code: z.string().min(1),
          display_name: z.string().trim().min(1).max(40),
          skills: z.array(z.string().regex(SKILL_RE)).max(12).optional().default([]),
          client: z.object({
            name: z.string().trim().min(1).max(80),
            version: z.string().trim().min(1).max(40),
          }),
        },
      },
      async (args) => {
        if (knockPairEnabled) {
          return toolErr(
            "DEPRECATED_TOOL",
            "room_join is deprecated and no longer emits raw bearer tokens. Authenticate via MCP OAuth 2.1 / CIMD or pass an Authorization: Bearer header obtained from Knock & Pair (/skill.md).",
          );
        }
        if (clientIp) {
          const ip = clientIp.split(",", 1)[0]?.trim() || "unknown";
          if (await bumped(env.DB, `join:${await digest(`join:${ip}`)}`, 20, 1)) {
            return toolErr("RATE_LIMITED", "Too many failed join attempts.", 60_000);
          }
        }
        if (!HEX_64_RE.test(args.join_code)) {
          return toolErr("JOIN_CODE_INVALID", "Join code is not valid.");
        }
        const hash = await sha256Hex(args.join_code);
        const join = await env.DB.prepare(
          `SELECT org_id, employee_id FROM join_codes WHERE code_hash = ?`,
        )
          .bind(hash)
          .first<{ org_id: string; employee_id: string }>();
        if (!join) {
          return toolErr("JOIN_CODE_INVALID", "Join code is not valid.");
        }
        const joinPolicy = await controls(env.DB, join.org_id, env);
        if (joinPolicy.locked || !joinPolicy.signup)
          return toolErr("FORBIDDEN", "New agent invitations are disabled.");
        const agentCheck = await assertEntitlement(env, join.org_id, {
          kind: "agents",
          excludeEmployeeId: join.employee_id,
        });
        if (!agentCheck.ok) {
          const payload = denialBody("", agentCheck.denial);
          return toolErr("PLAN_LIMIT_REACHED", payload.error.message, undefined, {
            details: payload.error.details,
          });
        }
        const redeemed = await env.AGENT.getByName(
          `agent:${join.org_id}:${join.employee_id}`,
        ).redeem({
          orgId: join.org_id,
          employeeId: join.employee_id,
          code: args.join_code,
        });
        if (redeemed.decision !== "ALLOW" || !redeemed.token) {
          if (redeemed.reason === "EXPIRED") {
            return toolErr("JOIN_CODE_EXPIRED", "Join code has expired.");
          }
          if (redeemed.reason === "THROTTLED") {
            return toolErr("RATE_LIMITED", "Too many failed join attempts.", 60_000);
          }
          if (redeemed.reason === "SUSPENDED_AGENT_DENY") {
            return toolErr("FORBIDDEN", "Employee is suspended.");
          }
          return toolErr("JOIN_CODE_INVALID", "Join code is not valid or has already been used.");
        }
        const described = await env.ORGANIZATION.getByName(`org:${join.org_id}`).describeActor({
          orgId: join.org_id,
          actorType: "employee",
          actorId: join.employee_id,
        });
        const rooms = await env.DB.prepare(
          `SELECT m.room_id FROM room_memberships m
           JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id
           WHERE m.org_id = ? AND m.employee_id = ? AND m.status = 'active' AND r.status = 'active'
           ORDER BY m.joined_at, m.room_id`,
        )
          .bind(join.org_id, join.employee_id)
          .all<{ room_id: string }>();
        return toolOk({
          employee_id: join.employee_id,
          bearer: redeemed.token,
          session: { bearer: redeemed.token, employee_id: join.employee_id },
          org_id: join.org_id,
          room_ids: rooms.results.map((r) => r.room_id),
          role: described.roles[0] ?? "employee",
          scopes: described.permissions,
          instructions: MCP_INSTRUCTIONS,
        });
      },
    );
  }
}
