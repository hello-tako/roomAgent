import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

// Use this workspace's Vite even when Playwright runs without pnpm on PATH.
const vite = fileURLToPath(new URL("./bin/vite.js", import.meta.resolve("vite/package.json")));

export default defineConfig({
  testDir: "./e2e",
  testMatch: "v7-room.spec.ts",
  timeout: 60_000,
  use: {
    baseURL: "http://127.0.0.1:5197",
    serviceWorkers: "block",
    ...(process.env.PLAYWRIGHT_CHANNEL === "chrome" ? { channel: "chrome" } : {}),
  },
  webServer: {
    command: `"${process.execPath}" "${vite}" --host 127.0.0.1 --port 5197 --strictPort`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: { VITE_V7_UI_ENABLED: "1", VITE_SURFACE: "console" },
    url: "http://127.0.0.1:5197/app/login",
  },
});
