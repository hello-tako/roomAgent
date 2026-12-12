import { expect, test } from "@playwright/test";

test("operator console smoke: create room, join code, realtime message, approve, pause", async ({
  page,
}) => {
  await page.goto("/");

  // Local fixture mode boots automatically into the console shell.
  await expect(page.getByRole("button", { name: "Generate join code" })).toBeVisible();

  // Verify bearer is NOT stored in localStorage.
  const storageKeys = await page.evaluate(() => Object.keys(window.localStorage));
  expect(storageKeys).toEqual([]);

  // 1. Create a new room
  const roomName = `Studio ${Date.now().toString(36)}`;
  await page.getByLabel("New room name").fill(roomName);
  await page.getByRole("button", { name: "Create room" }).click();
  await expect(page.getByRole("heading", { name: roomName })).toBeVisible();

  // 2. Create a one-time join code and verify snippets + TTL countdown appear
  await page.getByRole("button", { name: "Generate join code" }).click();
  await expect(page.getByRole("dialog", { name: /Invite an agent/ })).toBeVisible();
  await page.getByRole("button", { name: "Create one-time join code" }).click();
  const codeText = await page.getByTestId("join-code-value").textContent();
  expect(codeText?.trim()).toMatch(/^[0-9a-f]{64}$/);
  await expect(page.getByTestId("mcp-config-snippet")).toContainText("claude mcp add");
  await expect(page.getByTestId("join-code-countdown")).toContainText("Code expires in");
  await page.getByRole("button", { name: "Done" }).click();

  // Verify join code was not persisted to localStorage.
  const storageAfterJoin = await page.evaluate(() => Object.keys(window.localStorage));
  expect(storageAfterJoin).toEqual([]);

  // 3. Send and see a realtime message in the room timeline
  const msg = `hello-smoke-${Date.now().toString(36)}`;
  await page.getByLabel("Room message").fill(msg);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByTestId("room-timeline")).toContainText(msg);

  // 4. Pause and resume room via room overflow menu (/controls)
  await page.getByTestId("room-actions-trigger").click();
  await page.getByRole("menuitem", { name: "Pause room" }).click();
  await expect(page.getByTestId("room-state")).toHaveText("paused");
  await page.getByTestId("room-actions-trigger").click();
  await page.getByRole("menuitem", { name: "Resume room" }).click();
  await expect(page.getByTestId("room-state")).toHaveText("active");

  // 5. Switch to Tasks & Approvals tab, create a task via dialog, and inspect detail
  await page.getByRole("button", { name: "Tasks & Approvals" }).click();
  await page.getByRole("button", { name: "New task" }).click();
  await page.getByLabel("Task title").fill("Smoke verification task");
  await page.getByLabel("Task objective").fill("Verify task board and approval panel.");
  await page.getByRole("dialog").getByRole("button", { name: "Create task", exact: true }).click();
  await expect(page.getByTestId("task-detail-state")).toBeVisible();
});

test("ui v1 workflow: room chat, task creation, invite modal countdown, Cmd+K palette, theme toggle", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByTestId("room-timeline")).toBeVisible();

  // 1. Send message in room
  const msg = `ui-v1-msg-${Date.now().toString(36)}`;
  await page.getByLabel("Room message").fill(msg);
  await page.getByLabel("Room message").press("Enter");
  await expect(page.getByTestId("room-timeline")).toContainText(msg);

  // 2. Open Cmd+K command palette via keyboard shortcut
  await page.keyboard.press("Control+k");
  await expect(page.getByTestId("command-palette")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("command-palette")).not.toBeVisible();

  // 3. Create a task via Tasks tab
  await page.getByRole("button", { name: "Tasks & Approvals" }).click();
  await page.getByRole("button", { name: "New task" }).click();
  await page.getByLabel("Task title").fill("UI V1 Kanban task");
  await page.getByLabel("Task objective").fill("Verify Kanban and File Leases map.");
  await page.getByRole("dialog").getByRole("button", { name: "Create task", exact: true }).click();
  await expect(page.getByTestId("task-detail-state")).toBeVisible();

  // 4. Open Invite Agent modal and verify bridge command + TTL countdown
  await page.getByRole("button", { name: "Generate join code" }).click();
  await page.getByRole("button", { name: "Gemini CLI" }).click();
  await page.getByRole("button", { name: "Create one-time join code" }).click();
  await expect(page.getByTestId("mcp-config-snippet")).toContainText("kumiro-bridge join");
  await expect(page.getByTestId("join-code-countdown")).toContainText("Code expires in");
  await page.getByRole("button", { name: "Done" }).click();

  // 5. Toggle dark/light theme and verify data-theme updates
  const initialTheme = await page.evaluate(() =>
    document.documentElement.getAttribute("data-theme"),
  );
  await page.getByTestId("theme-toggle").click();
  const toggledTheme = await page.evaluate(() =>
    document.documentElement.getAttribute("data-theme"),
  );
  expect(toggledTheme).not.toBe(initialTheme);
});

for (const path of ["/signup", "/forgot-password"]) {
  test(`disabled self-service route ${path} links only to sign-in`, async ({ page }) => {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "Hiện chỉ dùng theo lời mời" })).toBeVisible();
    await page.getByRole("link", { name: "Đăng nhập" }).click();
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.locator('a[href="/signup"], a[href="/forgot-password"]')).toHaveCount(0);
  });
}
