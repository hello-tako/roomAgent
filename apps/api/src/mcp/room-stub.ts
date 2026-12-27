import { isId } from "@ai-company/domain";
import { toolErr } from "./results";
import { isAuthenticatedEmployee, verifyEmployeeScope, type AuthenticatedEmployee } from "./scope";

export function makeRoomStubFor(env: Env, employee: AuthenticatedEmployee | null) {
  return async (roomId: string) => {
    if (!isAuthenticatedEmployee(employee))
      return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
    if (!isId(roomId, "room")) return toolErr("VALIDATION", "room_id is not valid.");
    const sc = await verifyEmployeeScope(env, employee, "room.read");
    if (!sc.ok) return toolErr(sc.code, sc.message);
    const base = {
      orgId: employee.orgId,
      roomId,
      actorType: "employee" as const,
      actorId: employee.employeeId,
    };
    return { base, stub: env.ROOM.getByName(`room:${employee.orgId}:${roomId}`) };
  };
}
