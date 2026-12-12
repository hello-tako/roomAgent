const PREFERRED_JOIN_SCOPES = [
  "room.read",
  "room.message.send",
  "task.read",
  "task.accept",
  "task.create",
  "artifact.read",
  "artifact.create",
  "artifact.review",
  "task.assign",
  "artifact.modify",
  "artifact.approve",
  "security.audit",
  "security.approve",
  "task.cancel",
] as const;

export function can(permissions: readonly string[], code: string): boolean {
  return permissions.includes(code);
}

export function joinScopes(held: readonly string[]): string[] {
  const allowed = new Set(held);
  return PREFERRED_JOIN_SCOPES.filter((scope) => allowed.has(scope)).slice(0, 8);
}
export function actionRights(permissions: readonly string[], owner: boolean) {
  const has = (code: string) => owner || permissions.includes(code);
  return {
    unblock: has("task.assign"),
    cancel: has("task.cancel"),
    reset: has("organization.policy.manage"),
  };
}
