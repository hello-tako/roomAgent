import { MEDIA_TYPES } from "@ai-company/domain";
import { z } from "zod";

export const MCP_ALLOWED_MEDIA_TYPES = new Set<string>(MEDIA_TYPES);

export const AGENT_TASK_TRANSITIONS = [
  "deliver",
  "ack",
  "start",
  "submit",
  "request_revision",
  "complete",
  "fail",
  "cancel",
] as const;

export const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{8,80}$/;
export const SKILL_RE = /^[a-z0-9-]{2,24}$/;
export const HEX_64_RE = /^[0-9a-f]{64}$/;
export const sessionArgSchema = {
  session: z
    .object({
      bearer: z.string().regex(HEX_64_RE),
      employee_id: z.string(),
    })
    .optional()
    .describe(
      "Session returned by room_join. Omit when sending Authorization + x-employee-id headers.",
    ),
};
