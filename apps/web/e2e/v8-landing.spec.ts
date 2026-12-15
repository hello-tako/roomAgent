import { expect, test } from "@playwright/test";
test("demo, truthful navigation and pricing keep the signup plan", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const scripts: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "script") scripts.push(request.url());
  });
  await page.goto("/");
  await expect(page.getByRole("link", { name: "Watch demo" })).toHaveCount(0);
  await expect(page.getByText("100% refund within 14 days", { exact: true })).toBeVisible();
  await expect(page.locator("#story")).toContainText("DEMO");
  await expect(page.locator("#story")).toContainText("One order created.");
  expect(scripts.some((url) => /Hero3D|lottie_light/.test(url))).toBe(false);
  await page.getByRole("button", { name: "Monthly", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Pro $8/month, Team $20/seat/month");
  await expect(page.getByRole("button", { name: "Monthly", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.getByRole("button", { name: "Replay demo", exact: true }).click();
  await page.getByRole("button", { name: "Pause demo", exact: true }).click();
  await expect(page.getByRole("button", { name: "Resume demo", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.getByRole("button", { name: "Next step", exact: true }).click();
  await expect(page.locator("#story")).toContainText("Step 2 of 6");
});
