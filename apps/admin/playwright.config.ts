import { defineConfig } from "@playwright/test";
import { brandUrls } from "../../packages/domain/src/brand";
const baseURL = brandUrls("local").ADMIN_URL;
export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  timeout: 20000,
  use: {
    baseURL,
    headless: true,
    viewport: { width: 1280, height: 800 },
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? {
          executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
          args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
        }
      : {},
  },
  webServer: {
    command: "pnpm run dev --strictPort",
    url: baseURL,
    reuseExistingServer: true,
    env: { VITE_BRAND_ENV: "local" },
  },
});
