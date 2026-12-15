import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, saveSession } from "../api/session";
import { W2RuntimePage } from "../console/W2RuntimePage";
import { I18nProvider } from "../shared/i18n";
import { ToastProvider } from "../shared/ui";
import { mountHost, type Host } from "./react-host";

vi.hoisted(() => {
  const document = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document });
});

const ORG_ID = "org_placeholder_w2_01";
const ROOM_ID = "room_placeholder_w2_01";

vi.mock("../console/ConsoleLayout", () => ({
  useConsole: () => ({
    orgId: ORG_ID,
    rooms: [
      {
        id: ROOM_ID,
        name: "runtime-ops",
        department_id: null,
        status: "active",
        created_at: "2026-12-16T00:00:00.000Z",
      },
    ],
    activeWorkspace: {
      id: ORG_ID,
      name: "Placeholder W2 Workspace",
      slug: "placeholder-w2-workspace",
      status: "active",
      role: "owner",
    },
  }),
}));

let host: ReturnType<typeof mountHost>;

function setField(container: Host, id: string, value: string) {
  const field = container
    .all()
    .find(
      (node) =>
        (node.tagName === "input" || node.tagName === "textarea") && node.attributes.id === id,
    );
  if (!field) throw new Error(`Missing field#${id}`);
  field.setAttribute("value", value);
  const event = new Event("input", { bubbles: true });
  Object.defineProperty(event, "target", { value: field });
  return act(async () => {
    container.dispatchEvent(event);
  });
}

function changeSelectById(container: Host, id: string, value: string) {
  const select = container
    .all()
    .find((node) => node.tagName === "select" && node.attributes.id === id);
  if (!select) throw new Error(`Missing select#${id}`);
  select.value = value;
  const event = new Event("change", { bubbles: true });
  Object.defineProperty(event, "target", { value: select });
  return act(async () => {
    container.dispatchEvent(event);
  });
}

function submitFormContaining(container: Host, buttonText: string) {
  const button = container.button(buttonText);
  const form = container
    .all()
    .find((node) => node.tagName === "form" && node.all().includes(button));
  if (!form) throw new Error(`Missing form for ${buttonText}`);
  const event = new Event("submit", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "target", { value: form });
  return act(async () => {
    container.dispatchEvent(event);
  });
}

async function flushUi() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function renderW2Page(initialTab?: "directory" | "dag" | "cost" | "schedules") {
  return act(async () => {
    host.root.render(
      <MemoryRouter>
        <I18nProvider>
          <ToastProvider>
            <W2RuntimePage initialTab={initialTab} />
          </ToastProvider>
        </I18nProvider>
      </MemoryRouter>,
    );
  });
}

const SAMPLE_PROFILES = [
  {
    id: "dir_claude_01",
    org_id: ORG_ID,
    slug: "claude-architect",
    display_name: "Claude Architect",
    provider: "anthropic",
    logo_slug: "claude",
    transport_mode: "mcp_oauth",
    skills: ["architecture", "typescript"],
    tools: ["room_board", "git_diff"],
    est_cost_per_1k_cents: 15,
    status: "active",
    endpoint_url: null,
  },
  {
    id: "dir_codex_02",
    org_id: ORG_ID,
    slug: "codex-builder",
    display_name: "Codex Builder",
    provider: "openai",
    logo_slug: "codex",
    transport_mode: "a2a",
    skills: ["testing", "refactoring"],
    tools: ["sandbox_exec"],
    est_cost_per_1k_cents: 12,
    status: "active",
    endpoint_url: "https://placeholder-a2a.kumiro.example",
  },
  {
    id: "dir_gemini_03",
    org_id: ORG_ID,
    slug: "gemini-reviewer",
    display_name: "Gemini Reviewer",
    provider: "google",
    logo_slug: "gemini",
    transport_mode: "hosted_runner",
    skills: ["security", "audit"],
    tools: ["room_memory_search"],
    est_cost_per_1k_cents: 8,
    status: "active",
    endpoint_url: null,
  },
];

beforeEach(() => {
  host = mountHost();
  saveSession({
    orgId: ORG_ID,
    token: "placeholder-w2-session",
    expiresAt: "2099-01-01T00:00:00Z",
    workspaces: [
      {
        id: ORG_ID,
        name: "Placeholder W2 Workspace",
        slug: "placeholder-w2-workspace",
        status: "active",
        role: "owner",
      },
    ],
    user: {
      id: "usr_placeholder_w2_01",
      display_name: "Placeholder User",
      email: "placeholder-user@kumiro.example",
      provider: "github",
    },
  });
});

afterEach(async () => {
  await act(async () => host.root.unmount());
  clearSession();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("W2RuntimePage", () => {
  it("renders a graceful feature-disabled banner on 404 FEATURE_DISABLED across all modules", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: { code: "FEATURE_DISABLED", message: "Feature is disabled." } },
          { status: 404 },
        ),
      ),
    );

    await renderW2Page("directory");
    await flushUi();
    expect(host.container.text()).toContain(
      "This W2 runtime module is disabled by workspace feature flags.",
    );

    await act(async () => {
      await host.container.click("DAG Planner");
    });
    expect(host.container.text()).toContain(
      "This W2 runtime module is disabled by workspace feature flags.",
    );

    await act(async () => {
      await host.container.click("Cost Guard & Approvals");
    });
    expect(host.container.text()).toContain(
      "This W2 runtime module is disabled by workspace feature flags.",
    );

    await act(async () => {
      await host.container.click("Schedules");
    });
    expect(host.container.text()).toContain(
      "This W2 runtime module is disabled by workspace feature flags.",
    );
  });

  it("renders and filters Agent Directory and installs an agent into the selected room", async () => {
    const calls: Array<{ path: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const u = new URL(url);
        const method = init.method ?? "GET";
        const body = init.body ? JSON.parse(String(init.body)) : null;
        calls.push({ path: u.pathname, method, body });

        if (u.pathname.endsWith("/agent-directory") && method === "GET") {
          return Response.json({ profiles: SAMPLE_PROFILES, total: SAMPLE_PROFILES.length });
        }
        if (u.pathname.endsWith(`/rooms/${ROOM_ID}/agent-directory/install`) && method === "POST") {
          return Response.json(
            {
              employee: {
                id: "emp_placeholder_installed_01",
                display_name: "Codex Builder",
                status: "active",
                role: "employee",
              },
              room_id: ROOM_ID,
              profile: SAMPLE_PROFILES[1],
              transport_mode: "a2a",
              delivery_mode: "a2a",
            },
            { status: 201 },
          );
        }
        if (u.pathname.endsWith("/dag-plans")) return Response.json({ plans: [] });
        if (u.pathname.endsWith("/cost/budgets")) return Response.json({ budgets: [] });
        if (u.pathname.endsWith("/cost/report")) return Response.json({ entries: [] });
        if (u.pathname.endsWith("/risky-approvals")) return Response.json({ approvals: [] });
        if (u.pathname.endsWith("/schedules")) return Response.json({ schedules: [] });
        throw new Error(`Unexpected request: ${method} ${u.pathname}`);
      }),
    );

    await renderW2Page("directory");
    await flushUi();

    expect(host.container.text()).toContain("Claude Architect");
    expect(host.container.text()).toContain("Codex Builder");
    expect(host.container.text()).toContain("Gemini Reviewer");

    await setField(host.container, "w2-dir-search", "sandbox_exec");
    expect(host.container.text()).toContain("Codex Builder");
    expect(host.container.text()).not.toContain("Claude Architect");

    await setField(host.container, "w2-dir-search", "");
    await changeSelectById(host.container, "w2-dir-provider", "openai");
    expect(host.container.text()).toContain("Codex Builder");
    expect(host.container.text()).not.toContain("Gemini Reviewer");

    await changeSelectById(host.container, "w2-dir-transport", "a2a");
    await host.container.click("Add to room");
    await flushUi();

    expect(calls).toContainEqual({
      path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/agent-directory/install`,
      method: "POST",
      body: { slug: "codex-builder" },
    });
    expect(host.container.text()).toContain("Added to room");
  });

  it("supports DAG plan materialization, Cost Guard budget bar, Risky Approvals, and Schedule creation", async () => {
    const calls: Array<{ path: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const u = new URL(url);
        const method = init.method ?? "GET";
        const body = init.body ? JSON.parse(String(init.body)) : null;
        calls.push({ path: u.pathname, method, body });

        if (u.pathname.endsWith("/agent-directory")) {
          return Response.json({ profiles: [], total: 0 });
        }
        if (u.pathname.endsWith("/dag-plans") && method === "GET") {
          return Response.json({ plans: [] });
        }
        if (u.pathname.endsWith("/dag-plans") && method === "POST") {
          return Response.json(
            {
              plan: {
                id: "dag_placeholder_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                goal: (body as { goal: string }).goal,
                lead_actor_type: "human",
                lead_actor_id: "usr_placeholder_w2_01",
                status: "draft",
                nodes: [
                  {
                    key: "step_1",
                    title: "Audit schema migrations",
                    objective: "Audit schema migrations",
                    depends_on: [],
                    assignee_id: "emp_placeholder_01",
                    deadline_iso: "2026-12-20T12:00:00Z",
                  },
                  {
                    key: "step_2",
                    title: "Run verification suite",
                    objective: "Run verification suite",
                    depends_on: ["step_1"],
                    assignee_id: "emp_placeholder_02",
                    deadline_iso: "2026-12-20T18:00:00Z",
                  },
                ],
                approved_by: null,
                approved_at: null,
                created_at: "2026-12-16T00:00:00Z",
                updated_at: "2026-12-16T00:00:00Z",
              },
            },
            { status: 201 },
          );
        }
        if (u.pathname.endsWith("/dag-plans/dag_placeholder_01") && method === "PUT") {
          return Response.json({
            plan: {
              id: "dag_placeholder_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              goal: "Ship W2 rollout",
              lead_actor_type: "human",
              lead_actor_id: "usr_placeholder_w2_01",
              status: "draft",
              nodes: (body as { nodes: unknown[] }).nodes,
              approved_by: null,
              approved_at: null,
              created_at: "2026-12-16T00:00:00Z",
              updated_at: "2026-12-16T00:01:00Z",
            },
          });
        }
        if (u.pathname.endsWith("/dag-plans/dag_placeholder_01/materialize") && method === "POST") {
          return Response.json({
            plan: {
              id: "dag_placeholder_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              goal: "Ship W2 rollout",
              lead_actor_type: "human",
              lead_actor_id: "usr_placeholder_w2_01",
              status: "materialized",
              nodes: [
                {
                  key: "step_1",
                  title: "Audit schema migrations and indexes",
                  objective: "Audit schema migrations and indexes",
                  depends_on: [],
                  assignee_id: "emp_placeholder_01",
                  deadline_iso: "2026-12-20T12:00:00Z",
                },
                {
                  key: "step_2",
                  title: "Run verification suite",
                  objective: "Run verification suite",
                  depends_on: ["step_1"],
                  assignee_id: "emp_placeholder_02",
                  deadline_iso: "2026-12-20T18:00:00Z",
                },
              ],
              approved_by: "usr_placeholder_w2_01",
              approved_at: "2026-12-16T00:01:00Z",
              created_at: "2026-12-16T00:00:00Z",
              updated_at: "2026-12-16T00:01:00Z",
            },
            tasks: [
              {
                id: "tsk_placeholder_01",
                key: "step_1",
                state: "QUEUED",
                assignee_id: "emp_placeholder_01",
              },
              { id: "tsk_placeholder_02", key: "step_2", state: "BLOCKED", assignee_id: null },
            ],
          });
        }
        if (u.pathname.endsWith("/cost/budgets") && method === "GET") {
          return Response.json({
            budgets: [
              {
                id: "bud_placeholder_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                employee_id: "*",
                monthly_limit_cents: 5000,
                daily_limit_cents: 1000,
                per_task_limit_cents: 250,
                spent_month_cents: 1200,
                spent_day_cents: 400,
                month_key: "2026-12",
                day_key: "2026-12-16",
                updated_at: "2026-12-16T00:00:00Z",
              },
            ],
          });
        }
        if (u.pathname.endsWith("/cost/report") && method === "GET") {
          return Response.json({
            entries: [
              {
                id: "led_placeholder_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                task_id: "tsk_placeholder_01",
                employee_id: "emp_placeholder_01",
                provider: "anthropic",
                model: "claude-sonnet",
                estimated_cents: 40,
                actual_cents: 35,
                input_tokens: 1800,
                output_tokens: 620,
                created_at: "2026-12-16T00:00:00Z",
              },
            ],
          });
        }
        if (u.pathname.endsWith("/risky-approvals") && method === "GET") {
          return Response.json({
            approvals: [
              {
                id: "rsk_placeholder_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                task_id: "tsk_placeholder_01",
                action_kind: "external_send",
                target: "Send release digest webhook",
                payload_json: "{}",
                estimated_cost_cents: 25,
                requested_by_type: "employee",
                requested_by_id: "emp_placeholder_01",
                status: "pending",
                channel: "console",
                decision_note: null,
                decided_by: null,
                decided_at: null,
                expires_at: "2026-12-17T00:00:00Z",
                created_at: "2026-12-16T00:00:00Z",
              },
              {
                id: "rsk_placeholder_02",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                task_id: "tsk_placeholder_02",
                action_kind: "delete",
                target: "Purge stale artifact cache",
                payload_json: "{}",
                estimated_cost_cents: 0,
                requested_by_type: "employee",
                requested_by_id: "emp_placeholder_02",
                status: "pending",
                channel: "slack",
                decision_note: null,
                decided_by: null,
                decided_at: null,
                expires_at: "2026-12-17T00:00:00Z",
                created_at: "2026-12-16T00:00:00Z",
              },
            ],
          });
        }
        if (u.pathname.endsWith("/risky-approvals/rsk_placeholder_01/decide")) {
          return Response.json({
            approval: {
              id: "rsk_placeholder_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              task_id: "tsk_placeholder_01",
              action_kind: "external_send",
              target: "Send release digest webhook",
              payload_json: "{}",
              estimated_cost_cents: 25,
              requested_by_type: "employee",
              requested_by_id: "emp_placeholder_01",
              status: "approved",
              channel: "console",
              decision_note: null,
              decided_by: "usr_placeholder_w2_01",
              decided_at: "2026-12-16T00:02:00Z",
              expires_at: "2026-12-17T00:00:00Z",
              created_at: "2026-12-16T00:00:00Z",
            },
          });
        }
        if (u.pathname.endsWith("/risky-approvals/rsk_placeholder_02/decide")) {
          return Response.json({
            approval: {
              id: "rsk_placeholder_02",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              task_id: "tsk_placeholder_02",
              action_kind: "delete",
              target: "Purge stale artifact cache",
              payload_json: "{}",
              estimated_cost_cents: 0,
              requested_by_type: "employee",
              requested_by_id: "emp_placeholder_02",
              status: "rejected",
              channel: "slack",
              decision_note: null,
              decided_by: "usr_placeholder_w2_01",
              decided_at: "2026-12-16T00:02:00Z",
              expires_at: "2026-12-17T00:00:00Z",
              created_at: "2026-12-16T00:00:00Z",
            },
          });
        }
        if (u.pathname.endsWith("/schedules") && method === "GET") {
          return Response.json({ schedules: [] });
        }
        if (u.pathname.endsWith("/schedules") && method === "POST") {
          return Response.json(
            {
              schedule: {
                id: "sch_placeholder_01",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                name: (body as { name: string }).name,
                cron_expr: (body as { cron_expr: string }).cron_expr,
                action_kind: (body as { action_kind: string }).action_kind,
                prompt: (body as { prompt: string }).prompt,
                max_cost_cents: (body as { max_cost_cents: number }).max_cost_cents,
                enabled: true,
                last_run_at: null,
                next_run_at: "2026-12-17T09:00:00Z",
                created_by: "usr_placeholder_w2_01",
                created_at: "2026-12-16T00:00:00Z",
                updated_at: "2026-12-16T00:00:00Z",
              },
            },
            { status: 201 },
          );
        }
        throw new Error(`Unexpected request: ${method} ${u.pathname}`);
      }),
    );

    // 1. DAG Planner
    await renderW2Page("dag");
    await flushUi();

    await setField(host.container, "w2-dag-goal", "Ship W2 rollout");
    await submitFormContaining(host.container, "Generate Plan");
    await flushUi();
    expect(host.container.text()).toContain("Plan Nodes (2)");

    await setField(host.container, "w2-node-obj-0", "Audit schema migrations and indexes");
    await host.container.click("Approve & Materialize DAG");
    await flushUi();

    expect(calls).toContainEqual(
      expect.objectContaining({
        path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/dag-plans/dag_placeholder_01`,
        method: "PUT",
      }),
    );
    expect(calls).toContainEqual(
      expect.objectContaining({
        path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/dag-plans/dag_placeholder_01/materialize`,
        method: "POST",
      }),
    );
    expect(host.container.text()).toContain("Materialized 2 DAG tasks");

    // 2. Cost Guard & Risky Approvals
    await host.container.click("Cost Guard & Approvals");
    await flushUi();
    expect(host.container.text()).toContain("$4.00 / $10.00 (40%)");
    expect(host.container.text()).toContain("$12.00 / $50.00 (24%)");
    expect(host.container.text()).toContain("claude-sonnet");
    expect(host.container.text()).toContain("Send release digest webhook");

    await host.container.click("Approve");
    await flushUi();
    expect(calls).toContainEqual({
      path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/risky-approvals/rsk_placeholder_01/decide`,
      method: "POST",
      body: { decision: "approved" },
    });

    await host.container.click("Reject");
    await flushUi();
    expect(calls).toContainEqual({
      path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/risky-approvals/rsk_placeholder_02/decide`,
      method: "POST",
      body: { decision: "rejected" },
    });

    // 3. Schedules
    await host.container.click("Schedules");
    await flushUi();
    await setField(host.container, "w2-sched-name", "Weekly executive report");
    await changeSelectById(host.container, "w2-sched-kind", "weekly_report");
    await setField(host.container, "w2-sched-cron", "0 9 * * 1");
    await setField(host.container, "w2-sched-cost", "75");
    await setField(host.container, "w2-sched-prompt", "Compile weekly room velocity & costs.");
    await submitFormContaining(host.container, "Create Schedule");
    await flushUi();

    expect(calls).toContainEqual({
      path: `/orgs/${ORG_ID}/rooms/${ROOM_ID}/schedules`,
      method: "POST",
      body: {
        name: "Weekly executive report",
        cron_expr: "0 9 * * 1",
        action_kind: "weekly_report",
        prompt: "Compile weekly room velocity & costs.",
        max_cost_cents: 75,
      },
    });
    expect(host.container.text()).toContain("Weekly executive report");
  });
});
