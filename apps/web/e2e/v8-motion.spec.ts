import { expect, test } from "@playwright/test";
import { auditPageA11y } from "./a11y-audit";

const VIEWPORTS = [375, 390, 430, 768, 1280] as const;

for (const width of VIEWPORTS) {
  test(`landing translation and reduced motion ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("translate", "no");
    await expect(page.locator("html")).toHaveClass(/notranslate/);
    await expect(page.locator('meta[name="google"]')).toHaveAttribute("content", "notranslate");
    await expect(page.locator("h1")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await auditPageA11y(page, `landing @ ${width}px`);
    await page.screenshot({ path: info.outputPath(`landing-${width}.png`), fullPage: true });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect(page.locator("h1")).toBeVisible();
    expect(errors).toEqual([]);
  });
}
