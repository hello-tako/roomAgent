import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isId } from "@ai-company/domain";
import { assertEntitlement, denialBody } from "../entitlements";
import { cancelWaiterSafely } from "../sse-stream";
import { isV7GatewayEnabled } from "../v7-flag";
import { mapRoomDeny } from "./errors";
import { formatEventForMcp, isRelevantEvent } from "./events";
import { ALL_MCP_TOOLS, describeToolAccess } from "./permissions";
import { toolErr, toolOk } from "./results";
import { sessionArgSchema } from "./schemas";
import { isAuthenticatedEmployee, verifyEmployeeScope, type AuthenticatedEmployee } from "./scope";
import { MAX_WAITERS_PER_ROOM, MIN_POLL_INTERVAL_MS, activeWaitersByRoom } from "./waiters";

export function registerRoomWaitTool(
  server: McpServer,
  env: Env,
  employee: AuthenticatedEmployee | null,
  requestSignal?: AbortSignal,
): void {
  if (ALL_MCP_TOOLS.has("room_wait")) {
    const roomWaitV7 = isV7GatewayEnabled(env);
    server.registerTool(
      "room_wait",
      {
        description: describeToolAccess(
          "room_wait",
          "Wait for new events in a room after since_seq, returning immediately if events exist.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          since_seq: z.number().int().min(0),
          timeout_ms: z
            .number()
            .int()
            .min(1000)
            .max(roomWaitV7 ? 50_000 : 25_000)
            .optional()
            .default(roomWaitV7 ? 25_000 : 20_000),
          only_relevant: z.boolean().optional().default(true),
          auto_seen: z.boolean().optional().default(false),
          max_events: z.number().int().min(1).max(100).optional().default(50),
        },
      },
      async (args, extra) => {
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
        const waiterKey = `${employee.orgId}:${args.room_id}`;
        let roomWaiters = activeWaitersByRoom.get(waiterKey);
        if ((roomWaiters?.size ?? 0) >= MAX_WAITERS_PER_ROOM) {
          return toolErr("RATE_LIMITED", "Room waiter limit reached.", 1000);
        }
        const localWaiterToken = crypto.randomUUID();
        if (!roomWaiters) {
          roomWaiters = new Set<string>();
          activeWaitersByRoom.set(waiterKey, roomWaiters);
        }
        roomWaiters.add(localWaiterToken);
        try {
          const assignedTasks = args.only_relevant
            ? new Set(
                (
                  await env.DB.prepare(
                    `SELECT id FROM tasks WHERE org_id = ? AND room_id = ? AND assignee_id = ?`,
                  )
                    .bind(employee.orgId, args.room_id, employee.employeeId)
                    .all<{ id: string }>()
                ).results.map((row) => row.id),
              )
            : new Set<string>();

          const v7 = isV7GatewayEnabled(env);
          const cappedTimeout = Math.min(args.timeout_ms, v7 ? 50_000 : 25_000);
          const deadline = Date.now() + cappedTimeout;
          let cursor = args.since_seq;
          let lastCallAt = 0;

          const sigs = [requestSignal, extra?.signal].filter((s): s is AbortSignal => Boolean(s));
          const isAborted = () => sigs.some((s) => s.aborted);

          const raceAbort = async <T>(
            p: Promise<T>,
            onAbort?: () => void,
          ): Promise<{ aborted: true } | { aborted: false; value: T }> => {
            if (isAborted()) {
              onAbort?.();
              return { aborted: true };
            }
            if (sigs.length === 0) return { aborted: false, value: await p };
            const handlers: Array<{ s: AbortSignal; fn: () => void }> = [];
            try {
              const abortedP = new Promise<{ aborted: true }>((resolve) => {
                const fn = () => {
                  onAbort?.();
                  resolve({ aborted: true });
                };
                for (const s of sigs) {
                  s.addEventListener("abort", fn, { once: true });
                  handlers.push({ s, fn });
                }
              });
              return await Promise.race([
                p.then((value) => ({ aborted: false as const, value })),
                abortedP,
              ]);
            } finally {
              for (const h of handlers) h.s.removeEventListener("abort", h.fn);
            }
          };

          while (!isAborted()) {
            const now = Date.now();
            if (lastCallAt > 0) {
              const sinceLast = now - lastCallAt;
              if (sinceLast < MIN_POLL_INTERVAL_MS) {
                const sleepMs = Math.min(
                  MIN_POLL_INTERVAL_MS - sinceLast,
                  Math.max(0, deadline - now),
                );
                if (sleepMs > 0) {
                  const sl = await raceAbort(
                    new Promise<void>((resolve) => setTimeout(resolve, sleepMs)),
                  );
                  if (sl.aborted) break;
                }
              }
            }
            if (isAborted()) break;
            const remaining = Math.max(100, deadline - Date.now());
            lastCallAt = Date.now();
            const roomStub = env.ROOM.getByName(`room:${employee.orgId}:${args.room_id}`);
            const wait = {
              orgId: employee.orgId,
              roomId: args.room_id,
              actorType: "employee" as const,
              actorId: employee.employeeId,
              waiterId: crypto.randomUUID(),
            };
            const waitedRes = await raceAbort(
              roomStub.waitEvents({
                ...wait,
                sinceSeq: cursor,
                timeoutMs: remaining,
                maxEvents: args.max_events,
              }),
              () =>
                void cancelWaiterSafely("room_wait", wait.waiterId, () =>
                  roomStub.cancelWaiter(wait),
                ),
            );
            if (waitedRes.aborted) break;
            const waited = waitedRes.value;
            if (waited.decision !== "ALLOW") {
              const mapped = mapRoomDeny(waited.reason);
              return toolErr(
                mapped.code,
                mapped.message,
                mapped.code === "RATE_LIMITED" ? 1000 : undefined,
              );
            }
            const filtered = args.only_relevant
              ? waited.events.filter((ev) =>
                  isRelevantEvent(ev, employee.employeeId, assignedTasks),
                )
              : waited.events;

            if (
              waited.truncated ||
              filtered.length > 0 ||
              Date.now() >= deadline ||
              waited.events.length === 0
            ) {
              if (filtered.length > 0) {
                const metered = await assertEntitlement(env, employee.orgId, {
                  kind: "tool_calls",
                  consume: true,
                });
                if (!metered.ok) {
                  const payload = denialBody("", metered.denial);
                  return toolErr("PLAN_LIMIT_REACHED", payload.error.message, undefined, {
                    plan: metered.denial.plan_code,
                    limit: metered.denial.limit,
                    used: metered.denial.used,
                    reset_at: metered.denial.reset_at,
                    details: payload.error.details,
                  });
                }
              }
              if (v7 && args.auto_seen && filtered.length > 0) {
                const stub = env.ROOM.getByName(`room:${employee.orgId}:${args.room_id}`);
                const msgs = filtered.filter((ev) => ev.type === "message.created");
                const base = {
                  orgId: employee.orgId,
                  roomId: args.room_id,
                  actorType: "employee" as const,
                  actorId: employee.employeeId,
                  status: "seen" as const,
                };
                await Promise.allSettled(
                  msgs.map((ev) => stub.ackDelivery({ ...base, seq: ev.seq })),
                );
              }
              const payload: Record<string, unknown> = {
                events: filtered.map(formatEventForMcp),
                next_seq: waited.nextSeq,
                room_state: waited.roomState,
                truncated: waited.truncated,
              };
              if (waited.truncated) {
                payload.hint =
                  "Missed events exceeded replay window; call room_context or room_history to resync.";
              }
              return toolOk(payload);
            }
            cursor = waited.nextSeq;
          }
          return toolOk({
            events: [],
            next_seq: cursor,
            room_state: "active",
            truncated: false,
            aborted: true,
          });
        } finally {
          const tracked = activeWaitersByRoom.get(waiterKey);
          if (tracked) {
            tracked.delete(localWaiterToken);
            if (tracked.size === 0) {
              activeWaitersByRoom.delete(waiterKey);
            }
          }
        }
      },
    );
  }
}
