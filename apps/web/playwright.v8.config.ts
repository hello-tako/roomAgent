import { defineConfig } from "@playwright/test";

const HOST = "127.0.0.1";
const LANDING_URL = `http://${HOST}:5188`;
const CONSOLE_URL = `http://${HOST}:5189`;

export default defineConfig({
  testDir: "./e2e",
  timeout: 60000,
  outputDir: process.env.V8_EVIDENCE_DIR ?? "test-results/v8",
  use: {
    serviceWorkers: "block",
    video: "on",
    channel: process.env.CI ? undefined : "chrome",
  },
  projects: [
    {
      name: "landing",
      testMatch: [
        "v8-landing.spec.ts",
        "v8-motion.spec.ts",
        "v8-satellites.spec.ts",
        "w6-personas-landing.spec.ts",
        "w8-docs-status-seo.spec.ts",
      ],
      use: {
        baseURL: LANDING_URL,
      },
    },
    {
      name: "console",
      testMatch: [
        "v8-console-evidence.spec.ts",
        "v8-gate5-ux-journey.spec.ts",
        "w1-governance-privacy.spec.ts",
        "w2-agent-runtime.spec.ts",
        "w3-collab-artifacts.spec.ts",
        "w4-packs-gallery.spec.ts",
        "w5-integrations-marketplace.spec.ts",
        "w6-ux-console-pwa.spec.ts",
        "w7-commercial.spec.ts",
      ],
      use: {
        baseURL: CONSOLE_URL,
      },
    },
  ],
  webServer: [
    {
      command: `pnpm exec vite --host ${HOST} --port 5188 --strictPort`,
      url: LANDING_URL,
      reuseExistingServer: !process.env.CI,
      env: {
        VITE_SURFACE: "landing",
        VITE_W6_PERSONA_LANDING_ENABLED: "1",
        VITE_W8_DOCS_V2_ENABLED: "1",
        VITE_W8_PUBLIC_STATUS_ENABLED: "1",
      },
    },
    {
      command: `pnpm exec vite --host ${HOST} --port 5189 --strictPort`,
      url: CONSOLE_URL,
      reuseExistingServer: !process.env.CI,
      env: {
        VITE_SURFACE: "console",
        VITE_V7_UI_ENABLED: "1",
        VITE_W6_CONSOLE_V2_ENABLED: "1",
        VITE_W6_PACK_ONBOARDING_ENABLED: "1",
        VITE_W6_PWA_PUSH_ENABLED: "1",
        VITE_W4_PACKS_ENGINE_ENABLED: "1",
        VITE_W4_GALLERY_ENABLED: "1",
        VITE_W5_INTEGRATIONS_ENABLED: "1",
        VITE_W5_MARKETPLACE_ENABLED: "1",
        VITE_W7_BILLING_V2_ENABLED: "1",
        VITE_W7_TEAM_RBAC_V2_ENABLED: "1",
        VITE_W7_ENTERPRISE_ENABLED: "1",
        VITE_W7_REFERRALS_ENABLED: "1",
      },
    },
  ],
});
