import { isId } from "@ai-company/domain";
import { assertTokenRoomScope } from "../gateway-auth";
import { originDecision } from "../http-guard";
import { clampSseDurationMs, createRoomSseResponse, parseSseCursor } from "../sse-stream";
import { isV7GatewayEnabled } from "../v7-flag";
import { resolveMcpEmployee } from "./auth";
import { formatEventForMcp } from "./events";
import { jsonRpcError } from "./results";
import { verifyEmployeeScope } from "./scope";
import { buildMcpWwwAuthenticate, type ApiCtx } from "./www-authenticate";

/** GET /mcp: SSE stream of room events (V7 gateway). Moved verbatim from mcp-route.ts. */
export async function handleMcpGetSse(c: ApiCtx): Promise<Response> {
  if (originDecision(c) === "reject")
    return jsonRpcError(null, -32001, "Origin is not allowed.", 403);
  if (!(c.req.header("accept") ?? "").toLowerCase().includes("text/event-stream"))
    return jsonRpcError(null, -32000, "Accept text/event-stream is required.", 406);
  const auth = await resolveMcpEmployee(
    c.env,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    { present: false, value: null },
    c.req.raw,
  );
  if (auth.state === "forbidden")
    return jsonRpcError(null, -32003, auth.message, 403, { code: auth.code });
  if (auth.state !== "joined") {
    const res = jsonRpcError(
      null,
      -32001,
      auth.state === "invalid" && auth.message ? auth.message : "A valid MCP session is required.",
      401,
      auth.state === "invalid" && auth.code ? { code: auth.code } : undefined,
    );
    if (isV7GatewayEnabled(c.env)) {
      res.headers.set("www-authenticate", buildMcpWwwAuthenticate(c));
    }
    return res;
  }
  const actor = auth.employee;
  const sc = await verifyEmployeeScope(c.env, actor, "room.read");
  if (!sc.ok) return jsonRpcError(null, -32001, sc.message, 403);
  const active = await c.env.DB.prepare(
    "SELECT 1 AS ok FROM employees e JOIN organizations o ON o.id=e.org_id WHERE e.id=? AND e.org_id=? AND e.status='active' AND o.status='active' AND NOT EXISTS(SELECT 1 FROM platform_org_controls c WHERE c.org_id=o.id AND c.locked=1)",
  )
    .bind(actor.employeeId, actor.orgId)
    .first();
  if (!active)
    return jsonRpcError(null, -32001, "Organization or agent is locked or inactive.", 403);
  await c.env.AGENT.getByName(`agent:${actor.orgId}:${actor.employeeId}`).observeActivity({
    orgId: actor.orgId,
    employeeId: actor.employeeId,
  });
  let targetRoomId = c.req.query("room_id")?.trim() ?? "";
  if (targetRoomId && !isId(targetRoomId, "room"))
    return jsonRpcError(null, -32602, "room_id is not valid.", 400);
  if (actor.dpopBinding) {
    if (targetRoomId && targetRoomId !== actor.dpopBinding.roomId) {
      return jsonRpcError(
        null,
        -32003,
        "DPoP ephemeral task token is strictly scoped to its bound room.",
        403,
        { code: "SCOPE_ATTENUATED_DENIED" },
      );
    }
    targetRoomId = actor.dpopBinding.roomId;
  }
  if (actor.roomId) {
    const roomScope = assertTokenRoomScope(actor.roomId, targetRoomId || null);
    if (!roomScope.ok) {
      return jsonRpcError(null, -32003, roomScope.message, roomScope.status, {
        code: roomScope.code,
      });
    }
    targetRoomId = actor.roomId;
  }
  if (!targetRoomId) {
    const sql = `SELECT room_id FROM room_memberships WHERE org_id = ? AND employee_id = ? AND status = 'active' ORDER BY joined_at ASC LIMIT 1`;
    targetRoomId =
      (await c.env.DB.prepare(sql).bind(actor.orgId, actor.employeeId).first<{ room_id: string }>())
        ?.room_id ?? "";
  }
  if (!targetRoomId) return jsonRpcError(null, -32004, "No active room membership found.", 404);
  const sinceSeq = parseSseCursor(c.req.header("last-event-id"), c.req.query("since_seq"));
  const roomStub = c.env.ROOM.getByName(`room:${actor.orgId}:${targetRoomId}`);
  const base = {
    orgId: actor.orgId,
    roomId: targetRoomId,
    actorType: "employee" as const,
    actorId: actor.employeeId,
  };
  const snap = await roomStub.snapshot(base);
  if (snap.decision !== "ALLOW") {
    const st = snap.reason === "TENANT_BOUNDARY" ? 404 : 403;
    return jsonRpcError(null, -32001, "Room access denied.", st);
  }
  const readyPayload = {
    room_id: targetRoomId,
    employee_id: actor.employeeId,
    since_seq: sinceSeq,
  };
  return createRoomSseResponse({
    poll: (s, t, waiterId) =>
      roomStub.waitEvents({ ...base, sinceSeq: s, timeoutMs: t, maxEvents: 50, waiterId }),
    onCancelWaiter: (waiterId) => roomStub.cancelWaiter({ ...base, waiterId }),
    sinceSeq,
    maxDurationMs: clampSseDurationMs(c.req.query("max_duration_ms")),
    signal: c.req.raw.signal,
    readyPayload,
    formatEvent: (ev) => ({
      eventName: "message",
      data: {
        jsonrpc: "2.0",
        method: "notifications/kumiro.room_event",
        params: { room_id: targetRoomId, event: formatEventForMcp(ev) },
      },
    }),
  });
}
