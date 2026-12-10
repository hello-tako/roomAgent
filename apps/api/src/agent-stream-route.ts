import { isId } from "@ai-company/domain";
import type { Hono } from "hono";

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
    if (!/^[0-9a-f]{64}$/.test(token)) {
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

    return stub.fetch(c.req.raw);
  });
}
