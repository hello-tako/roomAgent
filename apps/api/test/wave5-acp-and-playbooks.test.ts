import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createStudio, organizationStub } from "./helpers";

describe("Wave 5: ACP 2-way protocol, Bot Templates 1-Click Quick-Connect & Daily Playbooks", () => {
  it("discovers ACP capabilities, provisions a Muse bot via 1-click quick-connect, and runs full ACP 2-way JSON-RPC flow", async () => {
    const studio = await createStudio("Wave 5 Studio");
    const foreign = await createStudio("Foreign Studio");
    const room = await studio.store.createRoom(studio.org.id, {
      name: "daily-briefing",
      departmentId: null,
    });

    // 1. Public discovery endpoints
    const capRes = await exports.default.fetch("https://api.kumiro.test/acp/v1/capabilities");
    expect(capRes.status).toBe(200);
    const caps = (await capRes.json()) as { protocol: string; methods: string[] };
    expect(caps.protocol).toBe("acp");
    expect(caps.methods).toContain("session/prompt");
    expect(caps.methods).toContain("fs/list_leases");

    const tplRes = await exports.default.fetch(
      "https://api.kumiro.test/v1/bot-templates?category=daily_work",
    );
    expect(tplRes.status).toBe(200);
    const tplJson = (await tplRes.json()) as { templates: Array<{ id: string }> };
    const tplIds = tplJson.templates.map((t) => t.id);
    expect(tplIds).toContain("muse");
    expect(tplIds).toContain("grokbot");
    expect(tplIds).toContain("cue");

    // 2. Human owner session
    const human = await organizationStub(studio.org.id).issueHumanSession({
      orgId: studio.org.id,
      actorType: "human",
      actorId: studio.org.createdByUserId,
      ttlSeconds: 3600,
    });
    if (human.decision !== "ALLOW" || !human.token) {
      throw new Error(`Human session failed: ${human.reason}`);
    }

    // 3. 1-Click Quick-Connect for Muse via MCP (and also verify ACP works with the same scoped PAT)
    const qcRes = await exports.default.fetch(
      `https://api.kumiro.test/v1/orgs/${studio.org.id}/bots/quick-connect`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${human.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          template_id: "muse",
          display_name: "Muse Writer",
          room_id: room.id,
          protocol: "mcp",
        }),
      },
    );
    expect(qcRes.status).toBe(201);
    const qc = (await qcRes.json()) as {
      employee: { id: string; display_name: string; role: string };
      room_id: string;
      token: string;
      scopes: string[];
      protocol: string;
      connection: { endpoint: string; mcp_json?: string; acp_config?: Record<string, unknown> };
    };
    expect(qc.employee.role).toBe("employee");
    expect(qc.room_id).toBe(room.id);
    expect(qc.token).toMatch(/^kmr_bot_[0-9a-f]{64}$/);
    // Least privilege: never grants owner-only permissions
    expect(qc.scopes).not.toContain("override.security");
    expect(qc.scopes).not.toContain("runtime.bind");
    expect(qc.connection.mcp_json).toContain("/mcp");

    // 4. Full ACP 2-way JSON-RPC flow using the newly minted Bot PAT
    const acpCall = async (
      orgId: string,
      id: number,
      method: string,
      params: Record<string, unknown>,
    ) =>
      exports.default.fetch(`https://api.kumiro.test/orgs/${orgId}/acp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${qc.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });

    const initRes = await acpCall(studio.org.id, 1, "initialize", {});
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as {
      result: { protocolVersion: string; principal: { actor_id: string } };
    };
    expect(initBody.result.protocolVersion).toBe("2026-01");
    expect(initBody.result.principal.actor_id).toBe(qc.employee.id);

    const sessRes = await acpCall(studio.org.id, 2, "session/new", {
      room_id: room.id,
      mode: "daily",
    });
    expect(sessRes.status).toBe(200);
    const sessBody = (await sessRes.json()) as { result: { sessionId: string; mode: string } };
    expect(sessBody.result.sessionId).toMatch(/^acp_/);
    expect(sessBody.result.mode).toBe("daily");

    const promptRes = await acpCall(studio.org.id, 3, "session/prompt", {
      sessionId: sessBody.result.sessionId,
      room_id: room.id,
      prompt: [{ type: "text", text: "Draft Q4 product launch brief" }],
      create_task: true,
    });
    expect(promptRes.status).toBe(200);
    const promptBody = (await promptRes.json()) as {
      result: { stopReason: string; message_seq: number; task_id: string | null };
    };
    expect(promptBody.result.stopReason).toBe("end_turn");
    expect(promptBody.result.message_seq).toBeGreaterThan(0);
    expect(promptBody.result.task_id).toMatch(/^task_/);

    const evRes = await acpCall(studio.org.id, 4, "session/events", {
      room_id: room.id,
      after_seq: 0,
    });
    expect(evRes.status).toBe(200);
    const evBody = (await evRes.json()) as { result: { events: unknown[] } };
    expect(evBody.result.events.length).toBeGreaterThan(0);

    const leaseRes = await acpCall(studio.org.id, 5, "fs/list_leases", { room_id: room.id });
    expect(leaseRes.status).toBe(200);

    // 5. Cross-tenant isolation: token from studio.org.id must be rejected on foreign.org.id
    const crossRes = await acpCall(foreign.org.id, 6, "initialize", {});
    expect(crossRes.status).toBe(404);
  });

  it("lists built-in playbooks and executes a multi-step DAG playbook inside a room", async () => {
    const studio = await createStudio("Playbook Studio");
    const room = await studio.store.createRoom(studio.org.id, {
      name: "research-desk",
      departmentId: null,
    });

    const listRes = await exports.default.fetch("https://api.kumiro.test/v1/playbooks");
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { playbooks: Array<{ id: string }> };
    expect(listJson.playbooks.map((p) => p.id)).toContain("research-brief-pipeline");

    const human = await organizationStub(studio.org.id).issueHumanSession({
      orgId: studio.org.id,
      actorType: "human",
      actorId: studio.org.createdByUserId,
      ttlSeconds: 3600,
    });
    if (human.decision !== "ALLOW" || !human.token) {
      throw new Error(`Human session failed: ${human.reason}`);
    }

    const runRes = await exports.default.fetch(
      `https://api.kumiro.test/v1/orgs/${studio.org.id}/rooms/${room.id}/playbooks/research-brief-pipeline/run`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${human.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ context: "Evaluate ACP adoption in 2026" }),
      },
    );
    expect(runRes.status).toBe(201);
    const runBody = (await runRes.json()) as {
      playbook_id: string;
      tasks: Array<{ key: string; task_id: string; state: string }>;
      announcement_seq: number | null;
    };
    expect(runBody.playbook_id).toBe("research-brief-pipeline");
    expect(runBody.tasks).toHaveLength(2);
    expect(runBody.tasks[0]?.key).toBe("research");
    expect(runBody.tasks[1]).toMatchObject({ key: "brief", state: "BLOCKED" });
    expect(runBody.announcement_seq).toBeGreaterThan(0);
  });
});
