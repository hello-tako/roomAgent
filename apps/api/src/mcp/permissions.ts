// MCP tool permission requirements (pure move from mcp-route.ts, no behavior change).

export type ToolPermissionRequirement =
  | { kind: "none"; permissions: readonly string[] }
  | { kind: "all"; permissions: readonly string[] }
  | { kind: "any"; permissions: readonly string[] };

export const MCP_TOOL_PERMISSION_REQUIREMENTS: Record<string, ToolPermissionRequirement> = {
  room_join: { kind: "none", permissions: [] },
  room_whoami: { kind: "none", permissions: [] },
  room_say: { kind: "all", permissions: ["room.message.send"] },
  room_wait: { kind: "all", permissions: ["room.read"] },
  room_ack: { kind: "all", permissions: ["room.read"] },
  room_heartbeat: { kind: "all", permissions: ["room.read"] },
  wake_configure: { kind: "all", permissions: ["room.read"] },
  room_history: { kind: "all", permissions: ["room.read"] },
  room_leave: { kind: "all", permissions: ["room.read"] },
  session_end: { kind: "none", permissions: [] },
  room_note: { kind: "all", permissions: ["room.message.send"] },
  room_context: { kind: "all", permissions: ["room.read"] },
  task_plan: { kind: "all", permissions: ["task.create"] },
  task_create: { kind: "all", permissions: ["task.create"] },
  task_list: { kind: "all", permissions: ["task.read"] },
  task_claim: { kind: "all", permissions: ["task.accept"] },
  task_update: {
    kind: "any",
    permissions: ["task.accept", "task.assign", "task.cancel", "artifact.review"],
  },
  task_handoff: { kind: "any", permissions: ["task.assign", "task.accept"] },
  artifact_upload: { kind: "any", permissions: ["artifact.create", "artifact.modify"] },
  artifact_download: { kind: "all", permissions: ["artifact.read"] },
  artifact_status: { kind: "all", permissions: ["artifact.read"] },
  artifact_submit: { kind: "all", permissions: ["task.accept", "artifact.create"] },
  review_submit: { kind: "all", permissions: ["artifact.review"] },
  lease_acquire: { kind: "all", permissions: ["task.accept"] },
  lease_renew: { kind: "all", permissions: ["task.accept"] },
  lease_release: { kind: "all", permissions: ["task.accept"] },
  lease_list: { kind: "any", permissions: ["room.read", "task.read"] },
  repo_list: { kind: "all", permissions: ["room.read"] },
};

export const ALL_MCP_TOOLS = new Set(Object.keys(MCP_TOOL_PERMISSION_REQUIREMENTS));

export const W2_MCP_TOOL_REQUIREMENTS: Record<string, ToolPermissionRequirement> = {
  room_memory_search: { kind: "all", permissions: ["room.read"] },
};

export const V9_GLASSBOX_MCP_TOOL_REQUIREMENTS: Record<string, ToolPermissionRequirement> = {
  room_emit_activity: { kind: "all", permissions: ["room.message.send"] },
  room_request_input: { kind: "all", permissions: ["room.message.send"] },
};

export const V10_PROTOCOL_MESH_MCP_TOOL_REQUIREMENTS: Record<string, ToolPermissionRequirement> = {
  worktree_exec: { kind: "all", permissions: ["room.message.send"] },
  worktree_logs: { kind: "all", permissions: ["room.read"] },
  task_token_exchange: { kind: "any", permissions: ["task.accept", "task.assign"] },
  eval_run: { kind: "all", permissions: ["room.message.send"] },
  trace_emit_spans: { kind: "all", permissions: ["room.message.send"] },
  finops_route_model: { kind: "any", permissions: ["room.message.send", "room.read"] },
  policy_simulate: {
    kind: "any",
    permissions: ["security.audit", "organization.policy.manage"],
  },
  replay_create: { kind: "all", permissions: ["room.message.send"] },
  replay_fork: { kind: "all", permissions: ["task.create"] },
  room_get_elicitation: { kind: "all", permissions: ["room.read"] },
  remote_mcp_list: { kind: "all", permissions: ["room.read"] },
  remote_mcp_invoke: { kind: "all", permissions: ["room.message.send"] },
  kumiro_identity: { kind: "none", permissions: [] },
};

/** V14 tools. Each one is registered and callable only while its flag is exactly "1". */
export const V14_MCP_TOOLS: Record<
  string,
  { flag: string; requirement: ToolPermissionRequirement }
> = {
  task_review: {
    flag: "KUMIRO_V14_TASK_REVIEW",
    requirement: { kind: "all", permissions: ["artifact.review"] },
  },
};

export function v14McpToolEnabled(env: unknown, toolName: string): boolean {
  const tool = Object.hasOwn(V14_MCP_TOOLS, toolName) ? V14_MCP_TOOLS[toolName] : undefined;
  return !!tool && (env as Record<string, unknown> | null | undefined)?.[tool.flag] === "1";
}

export function toolPermissionRequirement(toolName: string): ToolPermissionRequirement | undefined {
  return (
    MCP_TOOL_PERMISSION_REQUIREMENTS[toolName] ??
    W2_MCP_TOOL_REQUIREMENTS[toolName] ??
    V9_GLASSBOX_MCP_TOOL_REQUIREMENTS[toolName] ??
    V10_PROTOCOL_MESH_MCP_TOOL_REQUIREMENTS[toolName] ??
    (Object.hasOwn(V14_MCP_TOOLS, toolName) ? V14_MCP_TOOLS[toolName]?.requirement : undefined)
  );
}

export function permissionRequirementDescription(toolName: string): string {
  const requirement = toolPermissionRequirement(toolName);
  if (!requirement || requirement.kind === "none") {
    return "No additional permission is required.";
  }
  if (requirement.kind === "all") {
    return `Requires all permissions: ${requirement.permissions.join(" and ")}.`;
  }
  return `Requires at least one permission: ${requirement.permissions.join(" or ")}.`;
}

export function describeToolAccess(toolName: string, summary: string): string {
  const permissionDescription = permissionRequirementDescription(toolName);
  if (toolName === "room_whoami") {
    return `${summary} This tool works before joining and then reports only joined status; no permission is required. When joined, pass session: { bearer, employee_id } on every call, or provide the Authorization and x-employee-id headers.`;
  }
  return `${summary} Join first with room_join. For every subsequent call, pass session: { bearer, employee_id }, or provide the Authorization and x-employee-id headers. ${permissionDescription}`;
}
