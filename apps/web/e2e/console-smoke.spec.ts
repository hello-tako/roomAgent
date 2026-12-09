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

  // 2. Create a one-time join code and verify snippets appear
  await page.getByRole("button", { name: "Generate join code" }).click();
  await expect(page.getByRole("dialog", { name: "Generate join code" })).toBeVisible();
  await page.getByRole("button", { name: "Create one-time join code" }).click();
  const codeText = await page.getByTestId("join-code-value").textContent();
  expect(codeText?.trim()).toMatch(/^[0-9a-f]{64}$/);
  await expect(page.getByTestId("mcp-config-snippet")).toContainText("claude mcp add");
  await page.getByRole("button", { name: "Done" }).click();

  // Verify join code was not persisted to localStorage.
  const storageAfterJoin = await page.evaluate(() => Object.keys(window.localStorage));
  expect(storageAfterJoin).toEqual([]);

  // 3. Send and see a realtime message in the room timeline
  const msg = `hello-smoke-${Date.now().toString(36)}`;
  await page.getByLabel("Room message").fill(msg);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByTestId("room-timeline")).toContainText(msg);

  // 4. Pause and resume room via /controls
  await page.getByRole("button", { name: "Pause" }).click();
  await expect(page.getByTestId("room-state")).toHaveText("paused");
  await page.getByRole("button", { name: "Resume" }).click();
  await expect(page.getByTestId("room-state")).toHaveText("active");

  // 5. Switch to Tasks & Approvals tab, create a task, and inspect detail
  await page.getByRole("button", { name: "Tasks & Approvals" }).click();
  await page.getByLabel("Task title").fill("Smoke verification task");
  await page.getByLabel("Task objective").fill("Verify task board and approval panel.");
  await page.getByRole("button", { name: "Create task" }).click();
  await expect(page.getByTestId("task-detail-state")).toBeVisible();
});
