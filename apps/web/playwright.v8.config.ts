import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./e2e",
  testMatch: "v8*.spec.ts",
  testIgnore: "v8-classic.spec.ts",
  timeout: 60000,
  outputDir: process.env.V8_EVIDENCE_DIR ?? "test-results/v8",
  use: {
    baseURL: "http://127.0.0.1:5188",
    serviceWorkers: "block",
    video: "on",
    channel: process.env.CI ? undefined : "chrome",
  },
  webServer: {
    command: "pnpm exec vite --host 127.0.0.1 --port 5188 --strictPort",
    url: "http://127.0.0.1:5188",
    reuseExistingServer: !process.env.CI,
    env: { VITE_SURFACE: "landing" },
  },
});
