import { isId } from "@ai-company/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isUltraFlagEnabled } from "../ultra-flags";
import { moderateEmployeeMessageIfNeeded } from "../v11-moderation";
import { recordServerUsageMeters } from "../w7-metering-billing";
import { mapRoomDeny } from "./errors";
import { parseJsonArray } from "./events";
import { ALL_MCP_TOOLS, describeToolAccess } from "./permissions";
import { toolErr, toolOk } from "./results";
import { IDEMPOTENCY_RE, sessionArgSchema } from "./schemas";
import { isAuthenticatedEmployee, verifyEmployeeScope, type AuthenticatedEmployee } from "./scope";

export function registerRoomSayTool(
  server: McpServer,
  env: Env,
  employee: AuthenticatedEmployee | null,
): void {
  if (ALL_MCP_TOOLS.has("room_say")) {
    server.registerTool(
      "room_say",
      {
        description: describeToolAccess(
          "room_say",
          "Post a message to a room with an idempotency key.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          text: z.string().min(1).max(2000),
          mentions: z.array(z.string().min(1).max(80)).max(10).optional(),
          reply_to_seq: z.number().int().min(1).optional(),
          task_id: z.string().min(1).optional(),
          attachments: z
            .array(
              z.object({
                artifact_id: z.string().min(1),
                version: z.number().int().min(1),
                filename: z.string().min(1).max(200).optional(),
                media_type: z.string().min(1).max(120).optional(),
                size: z.number().int().min(0).optional(),
              }),
            )
            .max(5)
            .optional(),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        if (args.task_id !== undefined && !isId(args.task_id, "task")) {
          return toolErr("VALIDATION", "task_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }

        // Verify each attachment references an existing artifact version the sender can read
        let verifiedAttachments: Array<Record<string, unknown>> | null = null;
        if (args.attachments && args.attachments.length > 0) {
          verifiedAttachments = [];
          const artifactStub = env.ARTIFACT.getByName(`artifacts:${employee.orgId}`);
          for (const att of args.attachments) {
            if (!isId(att.artifact_id, "art")) {
              return toolErr("VALIDATION", "Attachment artifact_id is not valid.");
            }
            const checked = await artifactStub.read({
              orgId: employee.orgId,
              actorType: "employee",
              actorId: employee.employeeId,
              artifactId: att.artifact_id,
              version: att.version,
              metadataOnly: true,
            });
            if (checked.decision !== "ALLOW") {
              return toolErr(
                "FORBIDDEN",
                "Attachment references an artifact that is not readable by the sender.",
              );
            }
            verifiedAttachments.push({
              artifact_id: checked.artifactId,
              version: checked.version,
              filename: checked.filename ?? att.filename ?? "artifact",
              media_type: checked.mediaType ?? att.media_type ?? "application/octet-stream",
              size: checked.size ?? att.size ?? 0,
            });
          }
        }

        const moderation = await moderateEmployeeMessageIfNeeded(env, {
          orgId: employee.orgId,
          roomId: args.room_id,
          employeeId: employee.employeeId,
          employeeName: employee.displayName,
          body: args.text,
          metadata: {
            source: "mcp_room_say",
            idempotency_key: args.idempotency_key,
            ...(args.mentions?.length ? { mentions: args.mentions } : {}),
            ...(args.reply_to_seq !== undefined ? { reply_to_seq: args.reply_to_seq } : {}),
            ...(args.task_id !== undefined ? { task_id: args.task_id } : {}),
            ...(verifiedAttachments ? { attachments: verifiedAttachments } : {}),
          },
        });
        if (moderation.action === "deny") {
          return toolErr(
            moderation.code === "NOT_MEMBER"
              ? "FORBIDDEN"
              : moderation.code === "INVALID_INPUT"
                ? "VALIDATION"
                : moderation.code,
            moderation.message,
          );
        }
        if (moderation.action === "queued") {
          return toolOk({
            status: moderation.status,
            pending_message_id: moderation.id,
            created_at: moderation.created_at,
          });
        }

        const posted = await env.ROOM.getByName(
          `room:${employee.orgId}:${args.room_id}`,
        ).postMessage({
          orgId: employee.orgId,
          roomId: args.room_id,
          actorType: "employee",
          actorId: employee.employeeId,
          body: args.text,
          idempotencyKey: args.idempotency_key,
          strictIdempotency: true,
          mentionsJson: args.mentions?.length ? JSON.stringify(args.mentions) : null,
          replyToSeq: args.reply_to_seq ?? null,
          taskId: args.task_id ?? null,
          attachmentsJson: verifiedAttachments ? JSON.stringify(verifiedAttachments) : null,
        });
        if (posted.decision !== "ALLOW" || !posted.event) {
          const mapped = mapRoomDeny(posted.reason);
          return toolErr(mapped.code, mapped.message, posted.retryAfterMs);
        }
        if (!posted.duplicate && isUltraFlagEnabled(env, "W7_METERING_V2_ENABLED")) {
          await recordServerUsageMeters(env, employee.orgId, { agent_messages: 1 }).catch(() => {});
        }
        return toolOk({
          seq: posted.event.seq,
          event_id: posted.event.event_id,
          mentions: parseJsonArray<string>(posted.event.data.mentions_json) ?? [],
        });
      },
    );
  }
}
