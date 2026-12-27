/** V14 P2: targeted wake for an unmentioned human message (behind KUMIRO_V14_TARGETED_WAKE). */

export const LEAD_ROLE_CODES = ["lead", "manager", "coordinator"] as const;

export function targetedWakeEnabled(flag: string | undefined): boolean {
  return flag === "1";
}

/**
 * Wake order for an unmentioned human message: room lead first, then the assignee of any
 * referenced task. Returns [] when neither exists so the caller keeps its legacy audience.
 * `members` must be ordered deterministically by the caller.
 */
export function pickUnmentionedWakeTargets(input: {
  memberIds: readonly string[];
  leadIds: ReadonlySet<string>;
  assigneeIds: readonly string[];
  eligible: (id: string) => boolean;
  limit?: number;
}): string[] {
  const out: string[] = [];
  const push = (id: string) => {
    if (!out.includes(id)) out.push(id);
  };
  const lead = input.memberIds.find((id) => input.leadIds.has(id) && input.eligible(id));
  if (lead) push(lead);
  const members = new Set(input.memberIds);
  for (const id of input.assigneeIds) {
    if (members.has(id) && input.eligible(id)) push(id);
  }
  return out.slice(0, input.limit ?? 10);
}
