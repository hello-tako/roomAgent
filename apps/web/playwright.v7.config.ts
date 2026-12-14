import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "v7-room.spec.ts",
  use: {
    baseURL: "http://127.0.0.1:5197",
    serviceWorkers: "block",
    ...(process.env.PLAYWRIGHT_CHANNEL === "chrome" ? { channel: "chrome" } : {}),
  },
  webServer: {
    command: "pnpm exec vite --host 127.0.0.1 --port 5197 --strictPort",
    env: { VITE_V7_UI_ENABLED: "1", VITE_SURFACE: "console" },
    url: "http://127.0.0.1:5197/app/login",
  },
});
