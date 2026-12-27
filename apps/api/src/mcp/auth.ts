import { isId } from "@ai-company/domain";
import { isGatewayBearerToken, resolveGatewayPrincipal } from "../gateway-auth";
import {
  isDpopTaskTokenAuthorization,
  tryResolveDpopTaskTokenPrincipal,
} from "../v10-protocol-mesh";
import { HEX_64_RE } from "./schemas";
import type { AuthenticatedEmployee } from "./scope";

export interface SessionFallback {
  bearer: string;
  employeeId: string;
}

export function extractSessionFallback(parsed: Record<string, unknown>): {
  present: boolean;
  value: SessionFallback | null;
} {
  if (parsed.method !== "tools/call") {
    return { present: false, value: null };
  }
  const params = parsed.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return { present: false, value: null };
  }
  const args = (params as Record<string, unknown>).arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { present: false, value: null };
  }
  const argRecord = args as Record<string, unknown>;
  if (!("session" in argRecord) || argRecord.session === undefined) {
    return { present: false, value: null };
  }
  const raw = argRecord.session;
  delete argRecord.session;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { present: true, value: null };
  }
  const sessionRecord = raw as Record<string, unknown>;
  const bearer =
    typeof sessionRecord.bearer === "string"
      ? sessionRecord.bearer
      : typeof sessionRecord.token === "string"
        ? sessionRecord.token
        : "";
  const employeeId = typeof sessionRecord.employee_id === "string" ? sessionRecord.employee_id : "";
  if (!HEX_64_RE.test(bearer) || !isId(employeeId, "emp")) {
    return { present: true, value: null };
  }
  return { present: true, value: { bearer, employeeId } };
}

export async function resolveMcpEmployee(
  env: Env,
  authorization: string | undefined,
  headerEmployeeId: string | undefined,
  fallback: { present: boolean; value: SessionFallback | null },
  request?: Request,
): Promise<
  | { state: "unjoined" }
  | { state: "invalid"; code?: string; message?: string }
  | { state: "forbidden"; code: string; message: string }
  | { state: "joined"; employee: AuthenticatedEmployee }
> {
  const hasAuthHeader = authorization !== undefined && authorization.length > 0;
  const hasEmpHeader = headerEmployeeId !== undefined && headerEmployeeId.length > 0;

  if (isDpopTaskTokenAuthorization(authorization)) {
    if (!request) {
      return {
        state: "invalid",
        code: "DPOP_PROOF_INVALID",
        message: "Request context is required for DPoP authentication.",
      };
    }
    const dpop = await tryResolveDpopTaskTokenPrincipal(env, request);
    if (dpop !== null) {
      if (dpop.decision !== "ALLOW") {
        return dpop.status === 403
          ? { state: "forbidden", code: dpop.reason, message: dpop.message }
          : { state: "invalid", code: dpop.reason, message: dpop.message };
      }
      return {
        state: "joined",
        employee: {
          orgId: dpop.orgId,
          employeeId: dpop.actorId,
          displayName: dpop.displayName,
          token: authorization!.trim(),
          sessionId: dpop.tokenId,
          roles: dpop.roles,
          permissions: dpop.permissions,
          authKind: "gateway_token",
          dpopBinding: dpop.binding,
        },
      };
    }
  }

  const bearerCandidate = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length).trim()
    : "";
  if (isGatewayBearerToken(bearerCandidate)) {
    const gw = await resolveGatewayPrincipal(env, authorization);
    if (gw.decision !== "ALLOW" || gw.actorType !== "employee") {
      if (gw.decision === "ALLOW" && gw.actorType === "human") {
        return {
          state: "forbidden",
          code: "EMPLOYEE_TOKEN_REQUIRED",
          message: "MCP requires an employee credential.",
        };
      }
      if (
        gw.decision !== "ALLOW" &&
        (gw.reason === "SUSPENDED_AGENT_DENY" ||
          gw.reason === "ORG_LOCKED" ||
          gw.reason === "SCOPE_ATTENUATED_DENIED")
      ) {
        return {
          state: "forbidden",
          code: gw.reason,
          message:
            gw.reason === "SUSPENDED_AGENT_DENY"
              ? "Agent is suspended."
              : gw.reason === "ORG_LOCKED"
                ? "Organization is locked."
                : "Token scope does not permit this request.",
        };
      }
      return { state: "invalid" };
    }
    return {
      state: "joined",
      employee: {
        orgId: gw.orgId,
        employeeId: gw.actorId,
        displayName: gw.displayName,
        token: bearerCandidate,
        sessionId: gw.tokenId,
        roles: gw.roles,
        permissions: gw.permissions,
        authKind: "gateway_token",
        roomId: gw.roomId,
      },
    };
  }

  let token: string;
  let employeeId: string;
  if (hasAuthHeader || hasEmpHeader) {
    if (!authorization?.startsWith("Bearer ") || !headerEmployeeId) {
      return { state: "invalid" };
    }
    token = bearerCandidate;
    employeeId = headerEmployeeId.trim();
  } else if (fallback.present) {
    if (!fallback.value) {
      return { state: "invalid" };
    }
    token = fallback.value.bearer;
    employeeId = fallback.value.employeeId;
  } else {
    return { state: "unjoined" };
  }

  if (!HEX_64_RE.test(token) || !isId(employeeId, "emp")) {
    return { state: "invalid" };
  }

  const employeeRow = await env.DB.prepare(
    `SELECT org_id, display_name FROM employees WHERE id = ?`,
  )
    .bind(employeeId)
    .first<{ org_id: string; display_name: string }>();
  if (!employeeRow || !isId(employeeRow.org_id, "org")) {
    return { state: "invalid" };
  }
  const orgId = employeeRow.org_id;

  const verified = await env.AGENT.getByName(`agent:${orgId}:${employeeId}`).verify({
    orgId,
    employeeId,
    token,
    scope: "",
  });
  if (verified.decision !== "ALLOW" || !verified.sessionId) {
    if (verified.reason === "SUSPENDED_AGENT_DENY" || verified.reason === "NO_SCOPE") {
      return {
        state: "forbidden",
        code: verified.reason,
        message: "Agent session is not permitted.",
      };
    }
    return { state: "invalid" };
  }

  const described = await env.ORGANIZATION.getByName(`org:${orgId}`).describeActor({
    orgId,
    actorType: "employee",
    actorId: employeeId,
  });
  if (described.decision !== "ALLOW") {
    return {
      state: "forbidden",
      code: described.reason ?? "FORBIDDEN",
      message: "Actor is not permitted in this organization.",
    };
  }

  return {
    state: "joined",
    employee: {
      orgId,
      employeeId,
      displayName: employeeRow.display_name,
      token,
      sessionId: verified.sessionId,
      roles: described.roles,
      permissions: new Set(described.permissions),
    },
  };
}
