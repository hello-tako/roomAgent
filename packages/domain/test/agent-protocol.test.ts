import { describe, expect, it } from "vitest";
import { parseAgentEnvelope } from "../src/agent-protocol";

describe("agent protocol", () => {
  it("accepts a typed envelope and rejects cross-tenant or malformed refs", () => {
    const envelope = {
      protocol_version: 1,
      agent_id: "emp_0123456789abcdef0123456789abcdef",
      capability: "coding.execute",
      task_id: "task_0123456789abcdef0123456789abcdef",
      trace_id: "corr_0123456789abcdef0123456789abcdef",
      tenant_id: "org_0123456789abcdef0123456789abcdef",
      workspace_id: "org_0123456789abcdef0123456789abcdef",
      authz: {
        actor_type: "employee",
        actor_id: "emp_0123456789abcdef0123456789abcdef",
        scopes: ["task.read"],
      },
      idempotency_key: "agent-task-1",
      artifact_refs: [],
      state: "queued",
      deadline_at: "2026-12-12T00:00:00.000Z",
      attempt: 1,
      payload: { objective: "compile" },
    };
    expect(parseAgentEnvelope(envelope)?.capability).toBe("coding.execute");
    expect(parseAgentEnvelope({ ...envelope, workspace_id: "org_bad" })).toBeNull();
    expect(
      parseAgentEnvelope({ ...envelope, artifact_refs: [{ artifact_id: "art_bad" }] }),
    ).toBeNull();
  });
});
