import { expect, test } from "@playwright/test";
test("first room: copied configuration is not proof, wrong actor stays unverified, fresh matching signal is verified", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  const org = { id: "org_fixture", name: "Example org", status: "active" };
  const agent = {
    id: "emp_fixture",
    display_name: "Example employee",
    status: "active",
    online: false,
    created_at: "2026-01-01T00:00:00Z",
  };
  const room = {
    id: "room_fixture",
    name: "example-room",
    status: "active",
    created_at: agent.created_at,
    department_id: null,
  };
  let created = false,
    phase = 0;
  const writes: string[] = [];
  await page.route("**/*", async (route) => {
    const req = route.request(),
      url = new URL(req.url()),
      p = url.pathname,
      method = req.method();
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return route.abort();
    if (!p.startsWith("/orgs/") && p !== "/local/product-fixture") return route.continue();
    const headers = {
      "access-control-allow-origin": req.headers().origin || "http://127.0.0.1:5173",
      "access-control-allow-credentials": "true",
      "access-control-allow-headers":
        req.headers()["access-control-request-headers"] ||
        "content-type, authorization, x-idempotency-key",
      "access-control-allow-methods": "GET, POST, OPTIONS",
    };
    const ok = (body: unknown, status = 200) =>
      route.fulfill({
        status,
        headers,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    if (method === "OPTIONS") return ok({});
    if (method === "POST") writes.push(p);
    if (p === "/local/product-fixture")
      return ok({
        organization: org,
        human: {
          user_id: "usr_fixture",
          display_name: "Example owner",
          session_id: "fixture-only",
          token: "not-a-real-session",
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        },
        departments: [],
        employees: [agent],
        rooms: [],
      });
    if (p.endsWith("/me"))
      return ok({ owner: true, organization: org, permissions: [], display_name: "Example owner" });
    if (p.endsWith("/github/repos"))
      return ok({
        repositories: [
          {
            repo_full_name: "example/repo",
            installation_id: "100",
            installation_revoked: 0,
            default_branch: "main",
          },
        ],
      });
    if (p.endsWith("/rooms") && method === "POST") {
      created = true;
      return ok(room, 201);
    }
    if (p.endsWith("/rooms")) return ok({ items: created ? [room] : [], next_cursor: null });
    if (p.endsWith("/employees")) return ok({ items: [agent], next_cursor: null });
    if (p.endsWith("/employees/" + agent.id))
      return ok({ ...agent, permissions: ["room.read", "room.message.send"] });
    if (p.endsWith("/members")) return ok({ room_id: room.id, employee_id: agent.id });
    if (p.endsWith("/join-codes"))
      return ok({
        join_id: "join_fixture",
        code: "synthetic-invite-only",
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      });
    const head = phase === 0 ? 5 : 5 + phase;
    if (p.endsWith("/rooms/" + room.id))
      return ok({
        room,
        members: [
          {
            employee_id: agent.id,
            display_name: agent.display_name,
            status: "active",
            joined_at: agent.created_at,
          },
        ],
        head_seq: head,
        presence: [{ employee_id: agent.id, state: "online" }],
        task_counts: [],
      });
    if (p.endsWith("/rooms/" + room.id + "/events"))
      return ok({
        head_seq: head,
        events: [
          {
            v: 1,
            type: "presence.updated",
            event_id: "evt_fixture",
            seq: head,
            data: {
              employee_id: phase === 1 ? "different-agent" : agent.id,
              state: "online",
              at: new Date().toISOString(),
            },
          },
        ],
      });
    return ok({ items: [], leases: [], next_cursor: null });
  });
  await page.goto("/");
  await page.getByTestId("nav-onboarding").click();
  await page.setViewportSize({ width: 375, height: 812 });
  const wizard = page.getByTestId("onboarding-wizard");
  await wizard.getByRole("button", { name: "Continue to repository" }).click();
  await wizard.getByRole("button", { name: "Use example/repo" }).click();
  await wizard.getByLabel("New room name").fill(room.name);
  await wizard.getByRole("button", { name: "Create room", exact: true }).click();
  await wizard.getByRole("button", { name: "Generate one-time join code" }).click();
  await wizard.getByRole("button", { name: "Continue to connection instructions" }).click();
  const before = writes.length;
  await wizard.getByRole("button", { name: "Copy Codex command" }).click();
  await expect(wizard.getByText("Not checked yet")).toBeVisible();
  phase = 1;
  await wizard.getByRole("button", { name: "Check connection" }).click();
  await expect(wizard.getByText("Evidence is stale", { exact: true })).toBeVisible();
  phase = 2;
  await wizard.getByRole("button", { name: "Check again" }).click();
  await expect(wizard.getByText("Room presence verified", { exact: true })).toBeVisible();
  await expect(wizard).not.toContainText("synthetic-invite-only");
  expect(writes.length).toBe(before);
});
