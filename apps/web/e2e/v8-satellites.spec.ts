import { expect, test } from "@playwright/test";
import { auditPageA11y } from "./a11y-audit";

const VIEWPORTS = [375, 390, 430, 768, 1280] as const;
const SATELLITE_ROUTES = [
  "/support",
  "/pricing",
  "/docs",
  "/security",
  "/changelog",
  "/privacy",
  "/terms",
  "/refund",
  "/legal/commerce",
] as const;

for (const width of VIEWPORTS) {
  test(`satellites support and legal ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    for (const routePath of SATELLITE_ROUTES) {
      await page.goto(routePath);
      await expect(page.locator("h1")).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("translate", "no");
      expect(await page.evaluate(() => document.documentElement.scrollWidth), routePath).toBe(
        width,
      );
      await auditPageA11y(page, `${routePath} @ ${width}px`);
    }
    await page.goto("/support");
    await expect(page.getByRole("link", { name: "Refund policy", exact: true })).toHaveAttribute(
      "href",
      "/refund",
    );
    await expect(page.getByRole("link", { name: /Contact support/ })).toHaveAttribute(
      "href",
      /^mailto:/,
    );
    await page.screenshot({ path: info.outputPath(`support-${width}.png`), fullPage: true });
    await page.getByRole("link", { name: "Frequently asked questions", exact: true }).click();
    await expect(page).toHaveURL(/#faq$/);
    await expect(page.locator("#faq")).toBeVisible();
  });
}
