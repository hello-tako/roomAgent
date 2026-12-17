import { isId } from "@ai-company/domain";
import type { Hono } from "hono";
import {
  assertTokenRoomScope,
  isGatewayBearerToken,
  resolveGatewayPrincipal,
} from "./gateway-auth";
import { isUltraFlagEnabled } from "./ultra-flags";
import { isV7GatewayEnabled } from "./v7-flag";
import { isDpopTaskTokenAuthorization } from "./v10-protocol-mesh";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type App = Hono<EnvVars>;

export function registerAgentStreamRoutes(app: App): void {
  app.get("/orgs/:orgId/agents/:employeeId/stream", async (c) => {
    const requestId = c.get("requestId");
    const orgId = c.req.param("orgId");
    const employeeId = c.req.param("employeeId");

    if (!isId(orgId, "org") || !isId(employeeId, "emp")) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Employee was not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }

    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      return c.json(
        {
          error: {
            code: "UPGRADE_REQUIRED",
            message: "WebSocket upgrade is required.",
            request_id: requestId,
          },
        },
        426,
      );
    }

    const headerEmployee = c.req.header("x-employee-id");
    if (headerEmployee && headerEmployee !== employeeId) {
      return c.json(
        {
          error: {
            code: "EMPLOYEE_MISMATCH",
            message: "Employee header does not match stream target.",
            request_id: requestId,
          },
        },
        403,
      );
    }

    const authHeader = c.req.header("authorization") ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const isRuntimeHex = /^[0-9a-f]{64}$/.test(token);
    const isGatewayBearer = isGatewayBearerToken(token);
    const isDpop = isDpopTaskTokenAuthorization(authHeader);
    if (!isRuntimeHex && !isGatewayBearer && !isDpop) {
      return c.json(
        {
          error: {
            code: "NOT_AUTHENTICATED",
            message: "A valid runtime session bearer token is required.",
            request_id: requestId,
          },
        },
        401,
      );
    }

    const rawResume = c.req.query("resume_from");
    if (rawResume !== undefined && rawResume !== "") {
      if (!/^\d+$/.test(rawResume) || !Number.isSafeInteger(Number(rawResume))) {
        return c.json(
          {
            error: {
              code: "INVALID_INPUT",
              message: "resume_from must be a non-negative integer.",
              request_id: requestId,
            },
          },
          400,
        );
      }
    }

    const rawRoomId = c.req.query("room_id");
    const requestedRoomId = rawRoomId !== undefined ? rawRoomId.trim() : "";
    if (requestedRoomId && !isId(requestedRoomId, "room")) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "room_id must be a valid room identifier.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    const employeeRow = await c.env.DB.prepare(
      `SELECT id FROM employees WHERE org_id = ? AND id = ?`,
    )
      .bind(orgId, employeeId)
      .first<{ id: string }>();
    if (!employeeRow) {
      return c.json(
        {
          error: {
            code: "TENANT_BOUNDARY",
            message: "Employee was not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }

    const stub = c.env.AGENT.getByName(`agent:${orgId}:${employeeId}`);
    if (isRuntimeHex) {
      const verified = await stub.verify({
        orgId,
        employeeId,
        token,
        scope: "",
      });
      if (verified.decision === "DENY" || !verified.sessionId) {
        const status =
          verified.reason === "TENANT_BOUNDARY"
            ? 404
            : verified.reason === "SUSPENDED_AGENT_DENY" || verified.reason === "NO_SCOPE"
              ? 403
              : 401;
        return c.json(
          {
            error: {
              code: verified.reason,
              message: "Runtime session was rejected.",
              request_id: requestId,
            },
          },
          status,
        );
      }

      if (c.req.raw.headers.has("x-kumiro-stream-grant")) {
        const headers = new Headers(c.req.raw.headers);
        headers.delete("x-kumiro-stream-grant");
        return stub.fetch(new Request(c.req.url, { method: c.req.method, headers }));
      }
      return stub.fetch(c.req.raw);
    }

    const gatewayAllowed = isDpop
      ? isUltraFlagEnabled(c.env, "V10_PROTOCOL_MESH_ENABLED")
      : isV7GatewayEnabled(c.env);
    if (!gatewayAllowed) {
      return c.json(
        {
          error: {
            code: "NOT_AUTHENTICATED",
            message: "A valid runtime session bearer token is required.",
            request_id: requestId,
          },
        },
        401,
      );
    }

    const principal = await resolveGatewayPrincipal(c.env, authHeader, orgId, "room.read", {
      request: c.req.raw,
      ...(requestedRoomId ? { roomId: requestedRoomId } : {}),
    });
    if (principal.decision !== "ALLOW") {
      const status =
        principal.reason === "TENANT_BOUNDARY"
          ? 404
          : principal.reason === "NO_SCOPE" ||
              principal.reason === "SUSPENDED_AGENT_DENY" ||
              principal.reason === "SCOPE_ATTENUATED_DENIED" ||
              principal.reason === "TOKEN_ROOM_SCOPE_MISMATCH"
            ? 403
            : 401;
      return c.json(
        {
          error: {
            code: principal.reason,
            message:
              principal.reason === "TOKEN_ROOM_SCOPE_MISMATCH"
                ? "Token is scoped to a different room."
                : "Gateway token was rejected.",
            request_id: requestId,
          },
        },
        status,
      );
    }
    if (requestedRoomId) {
      const roomScope = assertTokenRoomScope(principal.roomId, requestedRoomId);
      if (!roomScope.ok) {
        return c.json(
          {
            error: {
              code: roomScope.code,
              message: roomScope.message,
              request_id: requestId,
            },
          },
          403,
        );
      }
    }
    if (principal.orgId !== orgId) {
      return c.json(
        {
          error: {
            code: "TENANT_BOUNDARY",
            message: "Employee was not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }
    if (principal.actorType !== "employee" || principal.actorId !== employeeId) {
      return c.json(
        {
          error: {
            code: "EMPLOYEE_MISMATCH",
            message: "Token subject does not match stream target.",
            request_id: requestId,
          },
        },
        403,
      );
    }
    if (!principal.permissions.has("room.read")) {
      return c.json(
        {
          error: {
            code: "NO_SCOPE",
            message: "Token lacks required room.read scope.",
            request_id: requestId,
          },
        },
        403,
      );
    }

    let expiresAt: string | null;
    if (principal.dpopBinding) {
      expiresAt = principal.dpopBinding.expiresAt;
    } else {
      const tokRow = await c.env.DB.prepare(
        `SELECT expires_at FROM gateway_tokens WHERE org_id = ? AND id = ? AND revoked_at IS NULL LIMIT 1`,
      )
        .bind(orgId, principal.tokenId)
        .first<{ expires_at: string | null }>();
      if (!tokRow) {
        return c.json(
          {
            error: {
              code: "SESSION_INVALID",
              message: "Gateway token was rejected.",
              request_id: requestId,
            },
          },
          401,
        );
      }
      expiresAt = tokRow.expires_at;
    }

    if (principal.tokenKind === "dpop_ephemeral_task" && !principal.dpopBinding) {
      return c.json(
        {
          error: {
            code: "SESSION_INVALID",
            message: "Gateway token was rejected.",
            request_id: requestId,
          },
        },
        401,
      );
    }

    const boundRoomId = principal.dpopBinding?.roomId ?? principal.roomId ?? requestedRoomId;
    const granted = await stub.registerStreamGrant({
      orgId,
      employeeId,
      tokenId: principal.tokenId,
      tokenKind: principal.tokenKind,
      expiresAt,
      ...(boundRoomId ? { roomId: boundRoomId } : {}),
      ...(principal.dpopBinding ? { taskId: principal.dpopBinding.taskId } : {}),
    });
    if (granted.decision !== "ALLOW" || !granted.grant) {
      return c.json(
        {
          error: {
            code: granted.reason,
            message: "Could not authorize agent stream.",
            request_id: requestId,
          },
        },
        granted.reason === "TENANT_BOUNDARY" ? 404 : 401,
      );
    }

    const headers = new Headers(c.req.raw.headers);
    headers.delete("authorization");
    headers.set("x-kumiro-stream-grant", granted.grant);
    return stub.fetch(new Request(c.req.url, { method: c.req.method, headers }));
  });
}
