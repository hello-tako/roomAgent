import { expect, test } from "@playwright/test";
for (const width of [375, 390, 430, 1280])
  test(`Classic translation auth and real board ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const orgId = "org_" + "1".repeat(32),
      roomId = "room_" + "2".repeat(32),
      userId = "usr_" + "3".repeat(32);
    const workspace = {
      id: orgId,
      name: "Demo workspace",
      slug: "placeholder",
      role: "owner",
      status: "active",
    };
    let state = "WORKING";
    await page.route("**/orgs/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/commands")) {
        state = "REVIEW";
        return route.fulfill({ json: { state, task_id: "placeholder-task" } });
      }
      if (path.endsWith("/tasks"))
        return route.fulfill({
          json: {
            items: [
              {
                id: "placeholder-task",
                title: "Guard checkout",
                state,
                room_id: roomId,
                assignee_id: null,
                handoff_count: 0,
              },
            ],
          },
        });
      if (path.endsWith("/rooms"))
        return route.fulfill({
          json: { items: [{ id: roomId, name: "Checkout", status: "active" }] },
        });
      return route.fulfill({ json: { items: [] } });
    });
    await page.goto("/app/login");
    await expect(page.locator("html")).toHaveAttribute("translate", "no");
    await expect(page.getByRole("button", { name: /Google/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /GitHub/ })).toBeVisible();
    await page.evaluate(
      (session) => sessionStorage.setItem("kumiro.session.v1", JSON.stringify(session)),
      {
        orgId,
        token: "placeholder-session",
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        user: { id: userId, display_name: "Demo", email: "placeholder", provider: "github" },
        workspaces: [workspace],
      },
    );
    await page.goto("/app/tasks");
    await expect(page.getByRole("combobox", { name: "Move Guard checkout" })).toBeVisible();
    await expect(page.locator(".notranslate.v8-console")).toHaveAttribute("translate", "no");
    await page.getByRole("combobox", { name: "Move Guard checkout" }).selectOption("REVIEW");
    await expect(page.getByRole("combobox", { name: "Move Guard checkout" })).toHaveValue("REVIEW");
    const create = page.getByRole("button", { name: /New task/i });
    await create.click();
    await expect(page.getByRole("dialog", { name: "Create task", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Create task", exact: true })).toHaveCount(0);
    await expect(create).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.screenshot({ path: info.outputPath(`classic-${width}.png`), fullPage: true });
  });
