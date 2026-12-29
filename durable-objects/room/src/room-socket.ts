// Pure WebSocket-attachment readers split out of room-do.ts (V14 S4). No behavior change.
import { isId } from "@ai-company/domain";

export interface SocketAttachment {
  authenticated: boolean;
  authDeadlineAt: number;
  expiresAt?: number;
  employeeId?: string;
  sessionId?: string;
  actorType?: "human";
  userId?: string;
}

export interface AuthenticatedSocketAttachment extends SocketAttachment {
  authenticated: true;
  expiresAt?: number;
  employeeId: string;
  sessionId: string;
}

export function readSocketAttachment(ws: WebSocket): SocketAttachment | null {
  const value: unknown = ws.deserializeAttachment();
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Partial<SocketAttachment>;
  if (
    typeof record.authenticated !== "boolean" ||
    typeof record.authDeadlineAt !== "number" ||
    !Number.isFinite(record.authDeadlineAt)
  ) {
    return null;
  }
  return {
    authenticated: record.authenticated,
    authDeadlineAt: record.authDeadlineAt,
    ...(typeof record.expiresAt === "number" && Number.isFinite(record.expiresAt)
      ? { expiresAt: record.expiresAt }
      : {}),
    ...(typeof record.employeeId === "string" ? { employeeId: record.employeeId } : {}),
    ...(typeof record.sessionId === "string" ? { sessionId: record.sessionId } : {}),
    ...(record.actorType === "human" ? { actorType: "human" as const } : {}),
    ...(typeof record.userId === "string" ? { userId: record.userId } : {}),
  };
}

export interface HumanSocketAttachment {
  authenticated: true;
  authDeadlineAt: number;
  expiresAt?: number;
  actorType: "human";
  userId: string;
  sessionId: string;
}

export function isHumanSessionId(value: unknown): value is string {
  return typeof value === "string" && (isId(value, "ses") || /^[0-9a-f]{64}$/.test(value));
}

export function readHumanAttachment(ws: WebSocket): HumanSocketAttachment | null {
  const attachment = readSocketAttachment(ws);
  if (!attachment?.authenticated || attachment.actorType !== "human") {
    return null;
  }
  if (typeof attachment.userId !== "string" || !isId(attachment.userId, "usr")) {
    return null;
  }
  if (!isHumanSessionId(attachment.sessionId)) {
    return null;
  }
  return {
    authenticated: true,
    authDeadlineAt: attachment.authDeadlineAt,
    ...(attachment.expiresAt !== undefined ? { expiresAt: attachment.expiresAt } : {}),
    actorType: "human",
    userId: attachment.userId,
    sessionId: attachment.sessionId,
  };
}

export function readAttachment(ws: WebSocket): AuthenticatedSocketAttachment | null {
  const attachment = readSocketAttachment(ws);
  if (!attachment || !attachment.authenticated) {
    return null;
  }
  if (typeof attachment.employeeId !== "string" || !isId(attachment.employeeId, "emp")) {
    return null;
  }
  if (typeof attachment.sessionId !== "string" || !isId(attachment.sessionId, "ses")) {
    return null;
  }
  return {
    authenticated: true,
    authDeadlineAt: attachment.authDeadlineAt,
    ...(attachment.expiresAt !== undefined ? { expiresAt: attachment.expiresAt } : {}),
    employeeId: attachment.employeeId,
    sessionId: attachment.sessionId,
  };
}
