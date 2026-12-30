/** V14 P4: format a path-lease conflict as a room system message (behind KUMIRO_V14_LEASE_CONFLICT_MSG). Pure helpers. */

export function leaseConflictMessageEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

export interface LeaseConflictHolder {
  employeeId?: string;
  taskId?: string;
  paths?: string[];
}

export const LEASE_CONFLICT_MAX_HOLDERS = 5;
export const LEASE_CONFLICT_MAX_PATHS = 5;

function clean(s: string): string {
  return s
    .replace(/[\r\n`]+/g, " ")
    .trim()
    .slice(0, 120);
}

/**
 * Build a short, single-block system message. Returns null when there is
 * nothing to say (no holders and no requested paths).
 */
export function formatLeaseConflictMessage(input: {
  requesterName: string;
  requestedPaths: string[];
  holders: LeaseConflictHolder[];
  nameOf?: (employeeId: string) => string | undefined;
}): string | null {
  const req = input.requestedPaths.map(clean).filter(Boolean);
  if (req.length === 0 && input.holders.length === 0) return null;
  const shownReq = req.slice(0, LEASE_CONFLICT_MAX_PATHS);
  const moreReq = req.length - shownReq.length;
  const holders = input.holders.slice(0, LEASE_CONFLICT_MAX_HOLDERS).map((h) => {
    const who = h.employeeId ? (input.nameOf?.(h.employeeId) ?? h.employeeId) : "another agent";
    const task = h.taskId ? ` (task ${clean(h.taskId)})` : "";
    const paths = (h.paths ?? []).map(clean).filter(Boolean).slice(0, LEASE_CONFLICT_MAX_PATHS);
    return `${clean(who)}${task}${paths.length ? ` on ${paths.join(", ")}` : ""}`;
  });
  const moreHolders = input.holders.length - holders.length;
  const head = `Path lease conflict: ${clean(input.requesterName) || "an agent"} asked for ${
    shownReq.length ? shownReq.join(", ") + (moreReq > 0 ? ` and ${moreReq} more` : "") : "paths"
  }.`;
  const tail = holders.length
    ? ` Held by ${holders.join("; ")}${moreHolders > 0 ? ` and ${moreHolders} more` : ""}. Wait for release or split the paths.`
    : " Wait for release or split the paths.";
  return head + tail;
}
